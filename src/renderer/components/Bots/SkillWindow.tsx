// ─── One skill, read whole and decided by the owner ─────────────────────────
//
// A Dialog over main's window for one skill (main/factory/skillWindow.ts): a
// proposal too long for an approval card, a skill a bot has for other bots,
// or a bot's version before. What main read is what is shown, one file at a
// time with its size, as plain text; the button works once every file was
// opened (a text from outside: read to its end) and a bot is ticked. The press names the text and the bots, and
// main checks both again.
import { useEffect, useRef, useState } from 'react';
import type { SkillWindowDecideRequest, SkillWindowDecideResult, SkillWindowOpenRequest, SkillWindowOpenResult, SkillWindowResult, SkillWindowView } from '../../../shared/botSkill';
import { FOCUS_RING } from '../focusRing';
import Button from '../ui/Button';
import Checkbox from '../ui/Checkbox';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface SkillWindowPort {
  windowOpen(req: SkillWindowOpenRequest): Promise<SkillWindowOpenResult>;
  windowDecide(req: SkillWindowDecideRequest): Promise<SkillWindowDecideResult>;
}

/** The main window's bridge, or null where there is none. */
export function skillWindowPort(): SkillWindowPort | null {
  const s = (globalThis as { electronAPI?: { factory?: { skills?: Partial<SkillWindowPort> } } }).electronAPI?.factory?.skills;
  return s?.windowOpen && s.windowDecide ? { windowOpen: s.windowOpen, windowDecide: s.windowDecide } : null;
}

/** The pick for what changed, beside the files. */
const CHANGES = '';

function size(bytes: number, t: T): string {
  return bytes < 1024 ? t('bots.skillWindow.bytes', { n: bytes }) : t('bots.skillWindow.kilobytes', { n: Math.round(bytes / 1024) });
}

/** A skill's files, one at a time as plain text, each with its size and
 *  whether it was opened; `diff` first when there is one. `onLeft`: how many
 *  are not opened yet. `lines` (a text from outside): shown first, each leads
 *  to its place, and a file counts once it was scrolled from its start to its
 *  end: a jump to a line is not reading. */
export function SkillFileReader({ files, diff, lines, moreLines, t, onLeft }: { files: SkillWindowView['files']; diff?: string; lines?: SkillWindowView['lines']; moreLines?: number; t: T; onLeft?: (n: number) => void }): React.ReactElement {
  const textRef = useRef<HTMLPreElement>(null);
  const first = diff !== undefined ? CHANGES : files[0].name;
  const [shown, setShown] = useState<string>(first);
  const toEnd = lines !== undefined;
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set(toEnd ? [] : [first]));
  const [at, setAt] = useState<{ line: number } | null>(null);
  const jumped = useRef(false);
  const left = files.filter((f) => !opened.has(f.name)).length;
  useEffect(() => { onLeft?.(left); }, [left]);
  const seen = (name: string) => setOpened((had) => (had.has(name) ? had : new Set([...had, name])));
  const show = (name: string) => {
    setShown(name);
    setAt(null);
    if (!toEnd) seen(name);
    if (textRef.current) textRef.current.scrollTop = 0;
    if (name === shown) atEnd();
  };
  const atEnd = () => {
    const el = textRef.current;
    if (!toEnd || !el) return;
    const whole = el.clientHeight >= el.scrollHeight - 4;
    if (el.scrollTop <= 4) jumped.current = false;
    if (whole || (!jumped.current && el.scrollTop + el.clientHeight >= el.scrollHeight - 4)) seen(shown);
  };
  // A file that fits is at its end as it opens.
  useEffect(() => {
    if (at) {
      jumped.current = true;
      textRef.current?.querySelector<HTMLElement>('[data-line-shown]')?.scrollIntoView({ block: 'center' });
      // The keyboard goes on in the text, not through the rest of the list.
      textRef.current?.focus({ preventScroll: true });
    }
    atEnd();
    // Also when the text starts to fit as the window grows.
    const el = textRef.current;
    if (!toEnd || !el || typeof ResizeObserver === 'undefined') return;
    const grown = new ResizeObserver(atEnd);
    grown.observe(el);
    return () => grown.disconnect();
  }, [shown, at]);
  const file = files.find((f) => f.name === shown);
  const tab = (name: string, label: string, more: string) => (
    <button
      key={name || 'changes'}
      type="button"
      data-skill-window-file={name || 'changes'}
      aria-pressed={shown === name}
      onClick={() => show(name)}
      className={`rounded-[var(--chip-radius)] px-2 py-1 text-[12px] ${shown === name ? 'bg-[var(--selection)] text-[var(--text-main)]' : 'text-[var(--text-sub)] hover:text-[var(--text-main)]'} ${FOCUS_RING}`}
    >
      {label}{more && <span className="text-[var(--text-muted)]">{` · ${more}`}</span>}
    </button>
  );
  const rows = file && at ? file.content.split('\n') : null;
  return (
    <>
      {lines && lines.length > 0 && (
        <section data-testid="skill-window-lines" className="flex flex-col gap-1">
          <h3 className="m-0 text-[13px] font-[var(--title-weight,500)] text-[var(--text-main)]">{t('bots.skillWindow.lines')}</h3>
          <ul className="m-0 flex max-h-[16vh] list-none flex-col gap-0.5 overflow-y-auto p-0.5 text-[12px]">
            {lines.map((l) => (
              <li key={`${l.file}:${l.line}:${l.kind}`}>
                <button type="button" data-skill-window-line={`${l.file}:${l.line}`} onClick={() => { setShown(l.file); setAt({ line: l.line }); }} className={`rounded-[4px] text-left text-[var(--text-sub)] underline-offset-2 hover:text-[var(--text-main)] hover:underline ${FOCUS_RING}`}>
                  {t(`bots.skillWindow.line.${l.kind}`, { file: l.file, line: l.line })}
                </button>
              </li>
            ))}
            {moreLines !== undefined && <li data-testid="skill-window-more-lines" className="text-[var(--text-muted)]">{t('bots.skillWindow.moreLines', { n: moreLines })}</li>}
          </ul>
        </section>
      )}
      <div role="group" aria-label={t('bots.skillWindow.files')} className="flex flex-wrap gap-1">
        {diff !== undefined && tab(CHANGES, t('bots.skillWindow.changes'), '')}
        {files.map((f) => tab(f.name, f.name, !onLeft || opened.has(f.name) ? size(f.bytes, t) : `${size(f.bytes, t)} · ${t(toEnd ? 'bots.skillWindow.notRead' : 'bots.skillWindow.notOpened')}`))}
      </div>
      <pre ref={textRef} tabIndex={0} onScroll={atEnd} aria-label={file?.name ?? t('bots.skillWindow.changes')} data-testid="skill-window-text" className={`m-0 max-h-[38vh] select-text overflow-y-auto whitespace-pre-wrap break-words rounded-[8px] bg-[var(--selection-subtle)] px-3 py-2 font-mono text-[12px] leading-normal text-[var(--text-main)] ${FOCUS_RING}`}>{rows ? rows.map((text, i) => <span key={i} {...(i + 1 === at?.line ? { 'data-line-shown': i + 1, className: 'bg-[var(--selection)]' } : {})}>{`${text}\n`}</span>) : file ? file.content : diff}</pre>
    </>
  );
}

export function SkillWindow({ req, port, t, onClose }: { req: SkillWindowOpenRequest; port: SkillWindowPort; t: T; onClose: () => void }): React.ReactElement {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [win, setWin] = useState<SkillWindowView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Files not opened yet, as the reader counts them.
  const [left, setLeft] = useState(1);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<SkillWindowResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  // Opened once: main holds what this window shows until it is decided.
  useEffect(() => {
    let live = true;
    port.windowOpen(req).then((r) => {
      if (!live) return;
      if (!r.ok) { setError(r.error); return; }
      setWin(r.window);
      // Only the bot it is about starts ticked.
      setTicked(new Set(r.window.bots.filter((b) => b.botId === r.window.botId && !b.same).map((b) => b.botId)));
    }, () => { if (live) setError(t('bots.skills.viewFailed')); });
    return () => { live = false; };
  }, []);
  const decide = (botIds: string[], deny?: true) => {
    if (!win || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    port.windowDecide({ token: win.token, hash: win.hash, botIds, ...(deny ? { deny } : {}) }).then((r) => {
      if (!r.ok) { setWin(null); setError(r.error); return; }
      if (r.results.every((x) => x.ok)) { onClose(); return; }
      setResults(r.results);
    }, () => { setWin(null); setError(t('bots.skillWindow.failed')); }).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  const nameOf = (botId: string) => win?.bots.find((b) => b.botId === botId)?.name ?? botId;
  const note = 'm-0 text-[12px] text-[var(--text-sub)]';
  const head = 'm-0 text-[13px] font-[var(--title-weight,500)] text-[var(--text-main)]';
  return (
    <Dialog width={640} onClose={onClose} closeOnEscape={!busy} initialFocusRef={cancelRef} data-testid="skill-window">
      <DialogHeader
        title={win ? t(`bots.skillWindow.title.${win.kind}`, { skill: win.ready ? t(`bots.everyday.${win.name}.title`) : win.name, version: win.version }) : t('bots.skillWindow.title')}
        description={win?.reason ? t('bots.skillWindow.reason', { name: nameOf(win.botId), reason: win.reason }) : win?.description ? t('bots.skillWindow.says', { text: win.description }) : undefined}
      />
      <DialogBody>
        {error && <p role="alert" className="m-0 text-[12px] text-[var(--accent-red)]">{error}</p>}
        {results && (
          <ul data-testid="skill-window-results" className="m-0 flex list-none flex-col gap-1 p-0 text-[12px]">
            {results.map((r) => (
              <li key={r.botId} className={r.ok ? 'text-[var(--text-sub)]' : 'text-[var(--accent-red)]'}>
                {r.ok ? t('bots.skillWindow.gotIt', { name: nameOf(r.botId) }) : t('bots.skillWindow.notGiven', { name: nameOf(r.botId), reason: r.error ?? '' })}
              </li>
            ))}
          </ul>
        )}
        {win && !results && (
          <div className="flex flex-col gap-3">
            {win.origin && <p data-testid="skill-window-origin" className={note}>{win.source ? t('bots.skillWindow.source', { source: win.source }) : win.maybeSignedIn ? t('bots.skillWindow.origin.signedIn') : t(`bots.skillWindow.origin.${win.origin}`)}</p>}
            {win.asked !== undefined && <p data-testid="skill-window-asked" className={note}><span className="text-[var(--text-main)]">{t('bots.skillWindow.asked')}</span>{` ${t('bots.skillWindow.askedText', { text: win.asked })}`}</p>}
            {win.partly && (
              <div data-testid="skill-window-partly" className={note}>
                <p className="m-0">{t('bots.skillWindow.partly')}</p>
                <ul className="m-0 mt-1 max-h-[12vh] list-none overflow-y-auto p-0">
                  {win.partly.map((url) => <li key={url} title={url} className="break-all">{url.length > 120 ? `${url.slice(0, 120)}…` : url}</li>)}
                </ul>
              </div>
            )}
            <p className={note}>{t('bots.skillWindow.readFirst')}</p>
            {win.stillHave && <p data-testid="skill-window-still" className={note}>{t('bots.skillWindow.stillHave', { names: win.stillHave.join(', ') })}</p>}
            <SkillFileReader files={win.files} {...(win.diff !== undefined ? { diff: win.diff } : {})} {...(win.lines ? { lines: win.lines } : {})} {...(win.moreLines ? { moreLines: win.moreLines } : {})} t={t} onLeft={setLeft} />
            {win.kind === 'back' && win.bots[0]?.waits && <p data-testid="skill-window-waits" className={note}>{t('bots.skillWindow.dropsWaitingBack', { version: win.bots[0].waits })}</p>}
            {win.kind !== 'back' && (
              <section className="flex flex-col gap-1.5">
                <h3 className={head}>{t('bots.skillWindow.bots')}</h3>
                <ul className="m-0 flex max-h-[20vh] list-none flex-col gap-1.5 overflow-y-auto p-0.5 text-[12px]">
                  {win.bots.map((b) => {
                    const on = ticked.has(b.botId);
                    const waits = b.waits ? t('bots.skillWindow.dropsWaiting', { version: b.waits }) : '';
                    const has = b.same ? t('bots.skillWindow.same') : b.changed ? t('bots.skillWindow.changedHere') : b.has ? t('bots.skillWindow.has', { version: b.has }) : '';
                    return (
                      <li key={b.botId} className="flex items-center gap-2">
                        <Checkbox
                          checked={on}
                          disabled={b.same || busy}
                          aria-label={b.name}
                          data-testid={`skill-window-bot-${b.botId}`}
                          onCheckedChange={(v) => setTicked((had) => new Set(v ? [...had, b.botId] : [...had].filter((x) => x !== b.botId)))}
                        />
                        <span className={`min-w-0 ${on ? 'text-[var(--text-main)]' : 'text-[var(--text-sub)]'}`}>
                          {b.name}{(has || waits) && <span className="text-[var(--text-muted)]">{` · ${[has, waits].filter(Boolean).join(' · ')}`}</span>}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        {win && !results && left > 0 && <span data-testid="skill-window-left" className="mr-auto self-center text-[12px] text-[var(--text-muted)]">{t(win.lines ? 'bots.skillWindow.leftToRead' : left === 1 ? 'bots.skillWindow.leftOne' : 'bots.skillWindow.left', { n: left })}</span>}
        <Button ref={cancelRef} size="md" variant="ghost" data-testid="skill-window-close" disabled={busy} onClick={onClose}>{win && !results ? t('bots.skillWindow.later') : t('bots.memoryHistory.done')}</Button>
        {win && !results && win.kind === 'proposal' && <Button size="md" variant="secondary" data-testid="skill-window-deny" disabled={busy} onClick={() => decide([], true)}>{t('room.approval.deny')}</Button>}
        {win && !results && (
          <Button size="md" variant="primary" data-testid="skill-window-approve" disabled={busy || left > 0 || ticked.size === 0} onClick={() => decide([...ticked])}>
            {t(`bots.skillWindow.press.${win.kind}`, { version: win.version })}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
