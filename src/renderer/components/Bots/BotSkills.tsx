// ─── A bot's profile: its skills ────────────────────────────────────────────
//
// The skills the bot wrote for itself (shared/botSkill.ts), through the
// preload bridge `electronAPI.factory.skills` (main-window IPC). Each row says
// where the skill stands — approved (its version), waiting for the owner's
// approval card, approved with an update waiting, changed on disk since
// approval (so not loaded), archived — and every one
// not archived has Archive. Approving and denying happen on the card, where
// the change is shown (one too long for a card, in SkillWindow.tsx, which also
// gives a skill to other bots and goes one version back); the profile lists, shows a skill's text (its name
// opens it) and archives. Teach a skill opens the bot's chat with a starting
// sentence in the composer, for the owner to finish and send. Ready-made
// skills lists the ones that come with wmux (shared/botEverydaySkills.ts):
// Offer puts one on an approval card in the bot's chat. My skills lists the
// owner's own, read from a file or folder (SkillLibrary.tsx). An approved
// skill also says when the bot last read it; a stale one (unused for 30
// days) carries a Stale tag and sorts first, so the owner can archive it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { FOCUS_RING } from '../focusRing';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import { useStore } from '../../stores';
import { getLocale } from '../../i18n';
import { isOwnHermesEngine } from '../../../shared/bot';
import type { FactoryBotRow } from '../Room/factoryPorts';
import { getFactoryBotPort } from '../Room/factoryPorts';
import { SkillLibraryDialog, skillLibraryPort, type SkillLibraryPort } from './SkillLibrary';
import { SkillWindow, skillWindowPort, type SkillWindowPort } from './SkillWindow';
import { timeAgo } from '../../utils/timeAgo';
import { SettingRow } from './BotSettingsRow';
import { BOT_EVERYDAY_SKILL_NAMES, type BotEverydaySkillName } from '../../../shared/botEverydaySkills';
import type { BotSkillView, SkillArchiveRequest, SkillArchiveResult, SkillListResult, SkillOfferRequest, SkillOfferResult, SkillReviewView, SkillText, SkillWindowOpenRequest, SkillViewRequest, SkillViewResult } from '../../../shared/botSkill';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotSkillPort {
  readonly available: boolean;
  list(botId: string): Promise<SkillListResult>;
  view(req: SkillViewRequest): Promise<SkillViewResult>;
  archive(req: SkillArchiveRequest): Promise<SkillArchiveResult>;
  offer?(req: SkillOfferRequest): Promise<SkillOfferResult>;
  window?: SkillWindowPort;
  library?: SkillLibraryPort;
}

const UNAVAILABLE = { ok: false as const, error: 'Skills are not available in this build.' };

function bridgePort(): BotSkillPort {
  const api = (globalThis as { electronAPI?: { factory?: { skills?: Partial<BotSkillPort> } } }).electronAPI;
  const b = api?.factory?.skills;
  const win = skillWindowPort();
  const lib = skillLibraryPort();
  return {
    available: !!b?.list && !!b.archive,
    list: (botId) => b?.list?.(botId) ?? Promise.resolve(UNAVAILABLE),
    view: (req) => b?.view?.(req) ?? Promise.resolve(UNAVAILABLE),
    archive: (req) => b?.archive?.(req) ?? Promise.resolve(UNAVAILABLE),
    ...(b?.offer ? { offer: (req: SkillOfferRequest) => b.offer?.(req) ?? Promise.resolve(UNAVAILABLE) } : {}),
    ...(win ? { window: win } : {}),
    ...(lib ? { library: lib } : {}),
  };
}

let port: BotSkillPort | null = null;

export function getBotSkillPort(): BotSkillPort {
  port ??= bridgePort();
  return port;
}

/** Tests, or a host that wires it another way. */
export function setBotSkillPort(next: BotSkillPort | null): void {
  port = next;
}

/** One bot's skills and its proposals to read, re-read on every bot event (main pushes
 *  `skills-changed` there). */
export function useBotSkills(botId: string, p: BotSkillPort = getBotSkillPort()): { skills: BotSkillView[]; reviews: SkillReviewView[] } {
  const [got, setGot] = useState<{ skills: BotSkillView[]; reviews: SkillReviewView[] }>({ skills: [], reviews: [] });
  const reload = useCallback(() => {
    if (!p.available) return;
    p.list(botId).then((r) => {
      if (r?.ok) setGot({ skills: r.skills, reviews: r.reviews ?? [] });
    }, () => undefined);
  }, [p, botId]);
  useEffect(() => {
    reload();
    return getFactoryBotPort().subscribe(reload);
  }, [reload]);
  return got;
}

/** Where a skill stands, in the owner's words. Pure. */
export function skillStateText(s: BotSkillView, t: T): string {
  if (s.state === 'archived') return t('botsPage.profile.skillArchived');
  if (s.state === 'proposed') return t('botsPage.profile.skillProposed', { version: s.proposed?.version ?? '' });
  const parts = [t('botsPage.profile.skillApproved', { version: s.version ?? '' })];
  if (s.changed) parts.push(t('botsPage.profile.skillChanged'));
  if (s.proposed) parts.push(t('botsPage.profile.skillUpdateProposed', { version: s.proposed.version }));
  return parts.join(' · ');
}

/** When the bot last read an approved skill; null for any other. Pure but
 *  for timeAgo's words. */
export function skillUsageText(s: BotSkillView, t: T, now: number = Date.now()): string | null {
  if (s.state !== 'approved') return null;
  return s.lastUsedAt === undefined ? t('bots.skills.neverUsed') : t('bots.skills.lastUsed', { time: timeAgo(s.lastUsedAt, now) });
}

/** Stale skills first, longest unused first; the rest keep their order. Pure. */
export function sortSkillsForProfile(skills: readonly BotSkillView[]): BotSkillView[] {
  const idle = (s: BotSkillView): number => Math.max(s.approvedAt ?? 0, s.lastUsedAt ?? 0);
  const stale = skills.filter((s) => s.stale).sort((a, b) => idle(a) - idle(b));
  return [...stale, ...skills.filter((s) => !s.stale)];
}

/** One version's files as plain text, exactly as written. */
function SkillFilesText({ title, text, testId }: { title: string; text: SkillText; testId: string }): React.ReactElement {
  return (
    <section data-testid={testId} className="flex flex-col gap-2">
      <h3 className="m-0 text-[13px] font-[var(--title-weight,500)] text-[var(--text-main)]">{title}</h3>
      {[{ name: 'SKILL.md', content: text.content }, ...text.references].map((f) => (
        <div key={f.name} className="flex flex-col gap-1">
          <span className="text-[11px] text-[var(--text-muted)]">{f.name}</span>
          <pre data-skill-file={f.name} className="m-0 select-text whitespace-pre-wrap break-words rounded-[8px] bg-[var(--selection-subtle)] px-3 py-2 font-mono text-[12px] leading-normal text-[var(--text-main)]">{f.content}</pre>
        </div>
      ))}
    </section>
  );
}

/** What one skill says: the approved text and, when an update waits, the
 *  proposed one. Read when it opens and again on every bot event. */
function BotSkillDialog({ botId, name, back, port: p, t, onClose, onWindow }: { botId: string; name: string; back?: { version: string }; port: BotSkillPort; t: T; onClose: () => void; onWindow?: (kind: 'give' | 'back') => void }): React.ReactElement {
  const doneRef = useRef<HTMLButtonElement>(null);
  const [res, setRes] = useState<SkillViewResult | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      p.view({ botId, name }).then((r) => { if (live) setRes(r); }, () => { if (live) setRes({ ok: false, error: t('bots.skills.viewFailed') }); });
    };
    read();
    const off = getFactoryBotPort().subscribe(read);
    return () => {
      live = false;
      off();
    };
    // `t` changes identity each render of the page; only the skill matters.
  }, [p, botId, name]);
  const s = res?.ok ? res.skill : null;
  const note = 'm-0 text-[12px] text-[var(--text-sub)]';
  return (
    <Dialog width={640} onClose={onClose} initialFocusRef={doneRef} data-testid="bot-skill-dialog">
      <DialogHeader title={name} description={s ? s.description ?? s.proposed?.description : undefined} />
      <DialogBody>
        {res && !res.ok && <p role="alert" className="m-0 text-[12px] text-[var(--accent-red)]">{res.error}</p>}
        {res?.ok && s && (
          <>
            {s.state === 'archived' && <p className={note}>{t('bots.skills.viewArchived')}</p>}
            {s.version !== undefined && (res.approved
              ? <SkillFilesText testId="bot-skill-approved" title={t('bots.skills.viewApproved', { version: s.version })} text={res.approved} />
              : <p data-testid="bot-skill-changed" className={note}>{t('bots.skills.viewChanged')}</p>)}
            {s.proposed && (res.proposed
              ? <SkillFilesText testId="bot-skill-proposed" title={t('bots.skills.viewProposed', { version: s.proposed.version })} text={res.proposed} />
              : <p data-testid="bot-skill-proposed-changed" className={note}>{t('bots.skills.viewProposedChanged')}</p>)}
          </>
        )}
      </DialogBody>
      <DialogFooter>
        {onWindow && back && <Button size="md" variant="ghost" data-testid="bot-skill-back" onClick={() => onWindow('back')}>{t('bots.skillWindow.back', { version: back.version })}</Button>}
        {onWindow && s?.state === 'approved' && res?.ok && res.approved && <Button size="md" variant="secondary" data-testid="bot-skill-give" onClick={() => onWindow('give')}>{t('bots.skillWindow.give')}</Button>}
        <Button ref={doneRef} size="md" variant="primary" data-testid="bot-skill-done" onClick={onClose}>{t('bots.memoryHistory.done')}</Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The skills that come with wmux: what each does, what it works best with,
 *  and Offer, which puts it on an approval card in the bot's chat. One the
 *  bot has offers its example sentence for the chat box instead. */
function EverydaySkillsDialog({ row, skills, port: p, t, onClose }: { row: FactoryBotRow; skills: readonly BotSkillView[]; port: BotSkillPort; t: T; onClose: () => void }): React.ReactElement {
  const doneRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState<BotEverydaySkillName | null>(null);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const botId = row.bot.id;
  const offer = (name: BotEverydaySkillName) => {
    if (inFlight.current || !p.offer) return;
    inFlight.current = true;
    setError(null);
    setBusy(name);
    p.offer({ botId, name, locale: getLocale() }).then((r) => {
      if (!r.ok) setError(r.error);
    }, () => setError(t('bots.skills.offerFailed'))).finally(() => {
      inFlight.current = false;
      setBusy(null);
    });
  };
  const openChat = (draft?: string) => {
    onClose();
    useStore.getState().openBotFromInbox({ botId, ...(draft !== undefined ? { draft } : {}) });
  };
  const waiting = BOT_EVERYDAY_SKILL_NAMES.some((name) => skills.some((s) => s.name === name && s.proposed));
  return (
    <Dialog width={640} onClose={onClose} initialFocusRef={doneRef} data-testid="bot-everyday-skills">
      <DialogHeader title={t('bots.skills.readyMade')} description={t('bots.skills.readyMadeHint', { name: row.bot.name })} />
      <DialogBody>
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {BOT_EVERYDAY_SKILL_NAMES.map((name) => {
            const s = skills.find((x) => x.name === name);
            // One whose files changed on disk does not load: it is offered again.
            const approved = s?.state === 'approved' && !s.changed;
            return (
              <li key={name} data-everyday-skill={name} className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="m-0 text-[13px] text-[var(--text-main)]">{t(`bots.everyday.${name}.title`)}</p>
                  <p className="m-0 text-[12px] text-[var(--text-sub)]">{t(`bots.everyday.${name}.line`)}</p>
                </div>
                {s?.proposed && <span className="shrink-0 py-1 text-[12px] text-[var(--text-muted)]">{t('bots.skills.offered')}</span>}
                {!s?.proposed && approved && <Button size="sm" variant="ghost" data-testid={`everyday-try-${name}`} title={t('bots.skills.tryHint')} onClick={() => openChat(t(`bots.everyday.${name}.try`))}>{t('bots.skills.try')}</Button>}
                {!s?.proposed && !approved && <Button size="sm" variant="secondary" data-testid={`everyday-offer-${name}`} disabled={busy !== null} aria-label={t('bots.skills.offerNamed', { skill: t(`bots.everyday.${name}.title`) })} onClick={() => offer(name)}>{t('bots.skills.offer')}</Button>}
              </li>
            );
          })}
        </ul>
        {error && <p role="alert" className="m-0 mt-3 text-[12px] text-[var(--accent-red)]">{error}</p>}
      </DialogBody>
      <DialogFooter>
        {waiting && <Button size="md" variant="secondary" data-testid="everyday-open-chat" onClick={() => openChat()}>{t('bots.skills.openChat')}</Button>}
        <Button ref={doneRef} size="md" variant="primary" data-testid="everyday-done" onClick={onClose}>{t('bots.memoryHistory.done')}</Button>
      </DialogFooter>
    </Dialog>
  );
}

export function BotSkills({ row, t, port: p = getBotSkillPort() }: { row: FactoryBotRow; t: T; port?: BotSkillPort }): React.ReactElement | null {
  const botId = row.bot.id;
  const { skills, reviews } = useBotSkills(botId, p);
  const [error, setError] = useState<string | null>(null);
  // The skill whose Archive is in flight: the buttons wait for its answer
  // (the ref holds it between a click and the next render).
  const [busy, setBusy] = useState<string | null>(null);
  const inFlight = useRef(false);
  const [open, setOpen] = useState<string | null>(null);
  const [readyMade, setReadyMade] = useState(false);
  const [mine, setMine] = useState(false);
  const [win, setWin] = useState<SkillWindowOpenRequest | null>(null);
  if (!p.available) return null;
  const archive = (name: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    setBusy(name);
    p.archive({ botId, name }).then((r) => {
      if (!r.ok) setError(r.error);
    }, () => setError(t('botsPage.profile.skillArchiveFailed'))).finally(() => {
      inFlight.current = false;
      setBusy(null);
    });
  };
  const waiting = reviews.length + skills.filter((s) => s.proposed).length;
  const kept = skills.filter((s) => s.state === 'approved').length;
  return (
    <SettingRow
      id="skills"
      name={t('botsPage.profile.skills')}
      value={kept > 0 ? t('botsPage.settings.count', { count: kept }) : t('botsPage.settings.none')}
      line={waiting > 0 ? t('botsPage.settings.skillsWait', { count: waiting }) : undefined}
    >
      <div className="text-[12px]" data-bots-profile-skills>
        {p.window && reviews.length > 0 && (
          <ul className="space-y-0.5">
            {reviews.map((r) => (
              <li key={r.id} data-skill-to-read={r.name} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate py-0.5 text-[var(--text-muted)]" title={r.description}>{`${r.name} · ${t('bots.skillWindow.waits', { version: r.version })}`}</span>
                <Button size="sm" variant="secondary" data-testid={`bot-skill-read-${r.name}`} aria-haspopup="dialog" onClick={() => setWin({ kind: 'review', id: r.id })}>{t('bots.skillWindow.openToRead')}</Button>
              </li>
            ))}
          </ul>
        )}
        {skills.length === 0 && reviews.length === 0 && <p className="text-[var(--text-muted)]">{t('botsPage.profile.skillsEmpty')}</p>}
        <ul className="space-y-0.5">
          {sortSkillsForProfile(skills).map((s) => {
            const usage = skillUsageText(s, t);
            return (
              <li key={s.name} data-bot-skill={s.name} data-skill-state={s.state} data-skill-stale={s.stale ? '' : undefined} className="flex items-center gap-2">
                <span className={`min-w-0 flex-1 truncate py-0.5 ${s.state === 'approved' && !s.changed ? 'text-[var(--text-main)]' : 'text-[var(--text-muted)]'}`} title={s.description ?? s.proposed?.description}>
                  {/* A new skill the owner denied has no text left to show. */}
                  {s.version !== undefined || s.proposed
                    ? <button type="button" data-testid={`bot-skill-open-${s.name}`} aria-haspopup="dialog" onClick={() => setOpen(s.name)} className={`rounded-[4px] hover:underline ${FOCUS_RING}`}>{s.name}</button>
                    : s.name}
                  <span className="text-[var(--text-muted)]">{` · ${skillStateText(s, t)}${usage ? ` · ${usage}` : ''}`}</span>
                </span>
                {s.holdsKey && (
                  <span data-testid={`bot-skill-holds-key-${s.name}`} className="shrink-0 rounded-[var(--chip-radius)] bg-[var(--selection)] px-1.5 text-[11px] text-[var(--text-sub)]" title={t('bots.skills.holdsKeyHint')}>
                    {t('bots.skills.holdsKey')}
                  </span>
                )}
                {s.notForWorkers && (
                  <span data-testid={`bot-skill-not-for-workers-${s.name}`} className="shrink-0 rounded-[var(--chip-radius)] bg-[var(--selection)] px-1.5 text-[11px] text-[var(--text-sub)]" title={t('bots.skills.notForWorkersHint')}>
                    {t('bots.skills.notForWorkers')}
                  </span>
                )}
                {s.stale && (
                  <span className="shrink-0 rounded-[var(--chip-radius)] bg-[var(--selection)] px-1.5 text-[11px] text-[var(--text-sub)]" title={t('bots.skills.staleHint')}>
                    {t('bots.skills.stale')}
                  </span>
                )}
                {s.state !== 'archived' && (
                  <button type="button" data-testid={`bot-skill-archive-${s.name}`} disabled={busy !== null} onClick={() => archive(s.name)} className={`text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`}>
                    {t('botsPage.profile.skillArchive')}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {error && <p className="mt-1 text-[var(--accent-red)]">{error}</p>}
        {/* A bot on the owner's own Hermes has no wmux skills to propose. */}
        {!isOwnHermesEngine(row.bot.engine) && (
          <div className="mt-1 flex flex-wrap gap-3">
          <button
            type="button"
            data-testid="bot-skill-teach"
            title={t('bots.skills.teachHint')}
            onClick={() => useStore.getState().openBotFromInbox({ botId, draft: t('bots.skills.teachStart') })}
            className={`text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] ${FOCUS_RING}`}
          >
            {t('bots.skills.teach')}
          </button>
          {p.offer && (
            <button type="button" data-testid="bot-skill-ready-made" aria-haspopup="dialog" onClick={() => setReadyMade(true)} className={`text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] ${FOCUS_RING}`}>
              {t('bots.skills.readyMade')}
            </button>
          )}
          {p.library && p.window && (
            <button type="button" data-testid="bot-skill-mine" aria-haspopup="dialog" onClick={() => setMine(true)} className={`text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] ${FOCUS_RING}`}>
              {t('bots.skillLibrary.title')}
            </button>
          )}
          </div>
        )}
        {mine && p.library && p.window && <SkillLibraryDialog port={p.library} window={p.window} t={t} onClose={() => setMine(false)} />}
        {readyMade && <EverydaySkillsDialog row={row} skills={skills} port={p} t={t} onClose={() => setReadyMade(false)} />}
        {open && <BotSkillDialog key={open} botId={botId} name={open} back={skills.find((s) => s.name === open)?.earlier} port={p} t={t} onClose={() => setOpen(null)} {...(p.window ? { onWindow: (kind: 'give' | 'back') => { setOpen(null); setWin({ kind, botId, name: open }); } } : {})} />}
        {win && p.window && <SkillWindow req={win} port={p.window} t={t} onClose={() => setWin(null)} />}
      </div>
    </SettingRow>
  );
}
