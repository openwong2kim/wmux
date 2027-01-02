// ─── A routine that a changed web page starts ──────────────────────────────
//
// The owner's form for a routine that runs when something is new on one web
// page (main/factory/pageWatch.ts), and what the routine's page says of it:
// what is remembered, why the page cannot be read, what waits, and what such a
// run may do. The same form as the one for new files (FilesRoutine.tsx).
import { useEffect, useRef, useState } from 'react';
import type { BotEngine } from '../../../shared/bot';
import type { BotRoutine, RoutineOwnerSetParams, RoutineSchedule } from '../../../shared/botRoutine';
import { ROUTINE_LIMITS } from '../../../shared/botRoutine';
import { useT } from '../../hooks/useT';
import { useStore } from '../../stores';
import type { PageRoutineDraft } from '../../stores/slices/schedulesSlice';
import Button from '../ui/Button';
import Field from '../ui/Field';
import Input from '../ui/Input';
import Select from '../ui/Select';
import TextArea from '../ui/TextArea';
import { formatWhen } from './format';
import { useReadOnBotEvents } from './FilesRoutine';
import { deriveName } from './scheduleModel';

interface PageBridge {
  listBots?: () => Promise<{ bots: Array<{ bot: { id: string; name: string; web?: boolean; engine?: BotEngine } }> }>;
  onBotEvent?: (cb: () => void) => () => void;
  routineSet?: (params: RoutineOwnerSetParams) => Promise<{ ok: true; id: string } | { ok: false; message: string }>;
}

const bridge = (): PageBridge | null => (globalThis as { electronAPI?: { factory?: PageBridge } }).electronAPI?.factory ?? null;

/** `web`: its "Search the web" is on, which such a routine needs. */
export interface PageBot { id: string; name: string; web: boolean }

/** The bots that can have such a routine: those on Claude (routine.rpc.ts
 *  mayWatchPages). Empty while unread, or without the bridge. */
export function usePageBots(): PageBot[] | null {
  return useReadOnBotEvents<PageBot[]>(() => {
    const b = bridge();
    return !!b?.listBots && !!b.routineSet;
  }, async () => ((await bridge()?.listBots?.())?.bots ?? []).flatMap(({ bot }) => (bot.engine?.kind === 'claude-sdk' ? [{ id: bot.id, name: bot.name, web: bot.web === true }] : [])));
}

type PageSchedule = Extract<RoutineSchedule, { kind: 'page' }>;
type Counts = 'new' | 'part' | 'comes' | 'gone';
const COUNTS: readonly Counts[] = ['new', 'part', 'comes', 'gone'];
const countsOf = (s: PageSchedule | null): Counts => (!s || (s.part === undefined && s.word === undefined) ? 'new' : s.part !== undefined ? 'part' : s.gone ? 'gone' : 'comes');
const MIN = 60_000;
const EVERY: readonly number[] = [15 * MIN, 30 * MIN, 60 * MIN, 180 * MIN, 360 * MIN, 720 * MIN, 1440 * MIN];

/** An address as typed, with https:// where none was; null: it is none of a
 *  public page. Main decides (webPage.ts webAddress). */
export function typedAddress(text: string): string | null {
  const raw = text.trim();
  if (!raw || /\s/.test(raw)) return null;
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.port && !u.username && !u.password && /\.[a-z][a-z0-9-]*$/i.test(u.hostname) ? url : null;
  } catch {
    return null;
  }
}

/** Make one, or change `original` (one the owner wrote; `botName`: whose).
 *  `draft`: what was typed before its owner went to a bot's settings. */
export function PageRoutineEditor({ bots: read, original, botName, draft, onClose, onSaved }: {
  /** Null: not read yet. */
  bots: PageBot[] | null;
  original: BotRoutine | null;
  botName?: string;
  draft?: PageRoutineDraft;
  onClose: () => void;
  onSaved: (id: string) => void;
}): React.ReactElement {
  const t = useT();
  const had = original?.schedule.kind === 'page' ? original.schedule : null;
  const bots = read ?? [];
  const [picked, setBotId] = useState(draft?.botId ?? original?.botId ?? (bots.length === 1 ? bots[0].id : ''));
  const [address, setAddress] = useState(draft?.address ?? had?.url ?? '');
  const [counts, setCounts] = useState<Counts>(draft?.counts ?? countsOf(had));
  const [words, setWords] = useState(draft?.words ?? had?.part ?? had?.word ?? '');
  const [everyMs, setEveryMs] = useState(draft?.everyMs ?? had?.everyMs ?? 60 * MIN);
  const [prompt, setPrompt] = useState(draft?.prompt ?? original?.prompt ?? '');
  const [name, setName] = useState<string | null>(draft ? draft.name : original?.title ?? null);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const bot = bots.find((b) => b.id === picked);
  // One that is gone since is chosen anew.
  const botId = original || !read || bot ? picked : '';
  // Its bot is on another engine since, so it is not among them.
  const left = original !== null && read !== null && !bot;
  const settings = (id: string) => {
    useStore.getState().keepPageDraft({ original, botId, address, counts, words, everyMs, prompt, name });
    useStore.getState().openBotSettings(id);
  };
  const url = typedAddress(address);
  const title = (name ?? deriveName(prompt)).trim();
  const wanted = words.trim();
  const missing = (!bot && !left) || !address.trim() || (counts !== 'new' && !wanted) || !prompt.trim() || !title;
  const every = EVERY.includes(everyMs) ? EVERY : [...EVERY, everyMs].sort((a, b) => a - b);

  const save = async () => {
    setTried(true);
    const b = bridge();
    if (missing || !url || !bot?.web || saving || !b?.routineSet) return;
    setSaving(true);
    setError(null);
    try {
      const r = await b.routineSet({
        botId, title, prompt: prompt.trim(),
        schedule: { kind: 'page', url, everyMs, ...(counts === 'new' ? {} : counts === 'part' ? { part: wanted } : { word: wanted, ...(counts === 'gone' ? { gone: true as const } : {}) }) },
        ...(original ? { routineId: original.id, ...(original.quietHours ? { quietHours: original.quietHours } : {}) } : {}),
      });
      // Another pane was opened meanwhile: it stays, with what is in it.
      if (!open.current) return;
      if (r.ok) onSaved(r.id);
      else setError(r.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      className="wmux-schedule-composer"
      aria-label={t('schedules.newPage.title')}
      data-page-routine-editor
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        if (!saving) onClose();
      }}
    >
      <h2 className="wmux-schedule-pane-title">{t('schedules.newPage.title')}</h2>
      <Field label={t('schedules.newFiles.bot')} layout="stacked">
        <Select value={botId} disabled={original !== null} onChange={(e) => setBotId(e.target.value)} data-page-routine-bot>
          {!botId && <option value="">{t('schedules.newFiles.pick')}</option>}
          {left && <option value={botId}>{botName ?? botId}</option>}
          {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </Select>
      </Field>
      {left && (
        <div className="flex flex-wrap items-center gap-2" data-page-routine-not-claude>
          <p className="ui-note">{t('schedules.newPage.notClaude', { bot: botName ?? botId })}</p>
          <Button variant="secondary" size="sm" onClick={() => settings(botId)}>{t('schedules.newPage.openSettings')}</Button>
        </div>
      )}
      {bot && !bot.web && (
        <div className="flex flex-wrap items-center gap-2" data-page-routine-web-off>
          <p className="ui-note">{t('schedules.newPage.webOff', { bot: bot.name })}</p>
          <Button variant="secondary" size="sm" onClick={() => settings(bot.id)}>{t('schedules.newPage.openSettings')}</Button>
        </div>
      )}
      <Field label={t('schedules.newPage.address')} description={t('schedules.newPage.addressHint')} layout="stacked">
        <Input value={address} spellCheck={false} inputMode="url" placeholder="https://example.com/notices" aria-invalid={tried && address.trim() !== '' && !url} onChange={(e) => setAddress(e.target.value)} data-page-routine-address />
      </Field>
      {tried && address.trim() !== '' && !url && <p className="ui-row-error" role="alert" data-page-routine-address-bad>{t('schedules.newPage.addressBad')}</p>}
      <Field label={t('schedules.newPage.counts')} description={counts === 'new' ? t('schedules.newPage.countsHint') : undefined} layout="stacked">
        <Select value={counts} onChange={(e) => setCounts(e.target.value as Counts)} data-page-routine-counts>
          {COUNTS.map((c) => <option key={c} value={c}>{t(`schedules.newPage.counts.${c}`)}</option>)}
        </Select>
      </Field>
      {counts !== 'new' && (
        <Field label={t(counts === 'part' ? 'schedules.newPage.part' : 'schedules.newPage.words')} description={t(counts === 'part' ? 'schedules.newPage.partHint' : 'schedules.newPage.wordsHint')} layout="stacked">
          <Input value={words} maxLength={ROUTINE_LIMITS.PAGE_WORDS_MAX} onChange={(e) => setWords(e.target.value)} data-page-routine-words />
        </Field>
      )}
      <Field label={t('schedules.newPage.every')} layout="stacked">
        <Select value={String(everyMs)} onChange={(e) => setEveryMs(Number(e.target.value))} data-page-routine-every>
          {every.map((ms) => <option key={ms} value={ms}>{everyText(ms, t)}</option>)}
        </Select>
      </Field>
      <Field label={t('schedules.newFiles.prompt')} layout="stacked">
        <TextArea rows={5} value={prompt} maxLength={ROUTINE_LIMITS.PROMPT_MAX} placeholder={t('schedules.newPage.promptPlaceholder')} onChange={(e) => setPrompt(e.target.value)} data-page-routine-prompt />
      </Field>
      <Field label={t('schedules.name')} layout="stacked">
        <Input value={name ?? deriveName(prompt)} maxLength={ROUTINE_LIMITS.TITLE_MAX} onChange={(e) => setName(e.target.value)} data-page-routine-name />
      </Field>
      <p className="ui-note" data-page-routine-may>{t('schedules.routines.pageMay')}</p>
      {tried && missing && <p className="ui-row-error" role="alert" data-page-routine-missing>{t('schedules.newPage.needed')}</p>}
      {error && <p className="ui-row-error" role="alert" data-page-routine-error>{t('schedules.routines.error', { error })}</p>}
      <div className="wmux-schedule-actions">
        <Button variant="ghost" onClick={onClose} disabled={saving}>{t('schedules.cancel')}</Button>
        <Button variant="primary" onClick={() => void save()} disabled={saving || left || bot?.web === false} data-page-routine-save>
          {t(original ? 'schedules.save' : 'schedules.create')}
        </Button>
      </div>
    </section>
  );
}

function everyText(ms: number, t: (key: string, vars?: Record<string, string | number>) => string): string {
  const min = Math.round(ms / MIN);
  return min >= 60 && min % 60 === 0 ? t('schedules.routines.everyHours', { count: min / 60 }) : t('schedules.routines.everyMinutes', { count: min });
}

/** On the routine's page: the address, why it cannot be read or is not watched,
 *  what waits, what is remembered of it, and what a run may do. */
export function PageRoutineNotes({ routine: r }: { routine: BotRoutine }): React.ReactElement | null {
  const t = useT();
  if (r.schedule.kind !== 'page') return null;
  const s = r.schedule;
  const p = r.page;
  const now = Date.now();
  const watched = r.state === 'active';
  const known = p !== undefined && (p.lines !== undefined || p.part !== undefined || p.word !== undefined);
  const looked = p?.lookedAt !== undefined ? t('schedules.newPage.lookedAt', { when: formatWhen(p.lookedAt, now) }) : '';
  const next = watched && p && p.next > now ? t('schedules.newPage.next', { when: formatWhen(p.next, now) }) : '';
  return (
    <section className="wmux-schedule-history" data-page-routine-notes>
      <h3 className="wmux-schedule-section-title">{t('schedules.newPage.page')}</h3>
      <p className="ui-note break-all" data-page-routine-url>{s.url}</p>
      {watched && p?.stuck && <p className="ui-row-error" data-page-routine-stuck={p.stuck}>{t(`room.notice.page.stuck.${p.stuck}`)}</p>}
      {watched && p?.trouble && <p className="ui-row-error" data-page-routine-trouble={p.trouble}>{t(`room.notice.page.why.${p.trouble}`)}</p>}
      {watched && p?.held && <p className="ui-note" data-page-routine-held={p.held}>{t(p.held === 'page' ? 'room.notice.page.busy.body' : 'room.notice.page.busyAll.body')}</p>}
      {watched && p?.waiting && !p.held && <p className="ui-note" data-page-routine-waiting>{t('schedules.newPage.waiting')}</p>}
      {known ? (
        <div className="flex flex-col gap-1" data-page-routine-remembered>
          <p className="ui-note">
            {p.part !== undefined ? t('schedules.newPage.remembered.part')
              : p.word !== undefined ? t(p.word ? 'schedules.newPage.remembered.there' : 'schedules.newPage.remembered.notThere', { words: s.word ?? '' })
                : t(p.lines === 1 ? 'schedules.newPage.remembered.line' : 'schedules.newPage.remembered.lines', { count: p.lines ?? 0 })}
          </p>
          {/* The page's own words: as text, never as markup. */}
          {p.part !== undefined && p.part.length > 0 && (
            <pre
              className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words rounded-[8px] p-3 text-[11px] leading-4 text-[var(--text-sub)]"
              style={{ fontFamily: 'var(--font-mono)', background: 'var(--surface-fill)' }}
              aria-label={t('schedules.newPage.remembered.part')}
              data-page-routine-part
            >
              {p.part.join('\n')}
            </pre>
          )}
        </div>
      ) : <p className="ui-note" data-page-routine-unknown>{t('schedules.newPage.notYet')}</p>}
      {p?.cut && <p className="ui-note" data-page-routine-cut>{t('room.notice.page.first.cut')}</p>}
      {(looked || next) && <p className="ui-note" data-page-routine-looks>{[looked, next].filter(Boolean).join(' · ')}</p>}
      {p?.nothing && p.nothing.length > 0 && (
        <div data-page-routine-nothing>
          <p className="ui-note">{t('schedules.newPage.nothing')}</p>
          {/* The bot's own words, after it read the page: as text. */}
          <ul className="m-0 list-none p-0">
            {p.nothing.map((n) => <li key={n.at} className="ui-note break-words">{`${formatWhen(n.at, now)} · ${n.line}`}</li>)}
          </ul>
        </div>
      )}
      {r.quietHours && <p className="ui-note" data-page-routine-quiet>{t('room.approval.routine.quietPage', { from: r.quietHours.start, to: r.quietHours.end })}</p>}
      <p className="ui-note">{t('schedules.routines.pageMay')}</p>
    </section>
  );
}
