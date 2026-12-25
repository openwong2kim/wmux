// ─── What a bot did, in its 1:1's side panel ─────────────────────────────
//
// The Activity part of the panel (shared/botActivity.ts; main gathers it from
// records that exist): one list, newest first, in plain words. A row leads to
// the page on GitHub, the task's thread, the file or the routines' settings;
// one with nowhere to go is plain text. Several of a kind in a row fold into
// one. Went out keeps what left this computer; the line above it gives at
// most one reason why wmux cannot tell more. Read on open and on this bot's
// events.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ElectronAPI } from '../../../preload/preload';
import { OUT_RECORDS, wentOut, type BotActivityList, type BotActivityNotes, type BotActivityRow } from '../../../shared/botActivity';
import { dmThreadBot, GENERAL_THREAD, groupThreadGroup, type ThreadId } from '../../../shared/room';
import { getLocale } from '../../i18n';
import { FOCUS_RING } from '../focusRing';
import { IconChevronDir, IconX } from '../icons';
import Switch from '../ui/Switch';
import type { OpenRoomFile } from './BotsFiles';
import { fileGroup, groupLabel, useBotRead } from './BotsFilesList';

type T = (key: string, vars?: Record<string, string | number>) => string;
type Ok = Extract<BotActivityList, { ok: true }>;

const bridge = (): Partial<Pick<ElectronAPI['factory'], 'activity'>> | undefined => (globalThis as { electronAPI?: { factory?: Partial<Pick<ElectronAPI['factory'], 'activity'>> } }).electronAPI?.factory;
const listed = (words: string[]): string => new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(words);
const time = (at: number): string => new Date(at).toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const day = (at: number): string => new Date(at).toLocaleDateString(getLocale(), { month: 'long', day: 'numeric' });

const countOf = (key: 'searched' | 'pages', count: number, t: T): string => t(`botsPage.activity.${key}${count === 1 ? 'One' : ''}`, { count });

/** A row in words. Pure. */
export function activityWords(r: BotActivityRow, t: T): string {
  switch (r.kind) {
    case 'task': return t(`botsPage.activity.task.${r.ended}`, { title: r.title });
    case 'routine': return t('botsPage.activity.routine', { title: r.title });
    case 'file': return t('botsPage.activity.file', { name: r.name });
    case 'keys': return t('botsPage.activity.keys', { names: listed([...r.keys, ...r.signIns]) });
    case 'web': return r.searches > 0 ? countOf('searched', r.searches, t) : countOf('pages', r.pages, t);
    case 'commands': return t('botsPage.activity.commands');
    case 'guest': return t('botsPage.activity.guest', { name: r.name });
    case 'act': {
      const did = t(`botsPage.activity.act.${r.by === 'lane' ? 'lane' : r.act}`, { subject: r.tag ?? (r.number ? `#${r.number}` : r.repo ?? '') });
      return r.unconfirmed ? t('botsPage.activity.unconfirmed', { did }) : did;
    }
  }
}

function under(r: BotActivityRow, t: T): string {
  const more = r.kind === 'task' && r.pr ? t('botsPage.activity.opened', { subject: `#${r.pr}` })
    : r.kind === 'task' && r.pushed ? t('botsPage.activity.pushed')
    : r.kind === 'web' && r.searches > 0 && r.pages > 0 ? countOf('pages', r.pages, t)
    : r.kind === 'keys' && r.title ? t('botsPage.activity.for', { title: r.title })
    : r.kind === 'act' ? (r.repo ?? '').replace(/^github\.com\//, '')
    : r.kind === 'file' && !r.file ? t('botsPage.activity.gone') : '';
  return [more, time(r.at)].filter(Boolean).join(' · ');
}

/** Rows that fold when several stand together; null: never. */
const foldKey = (r: BotActivityRow): string | null => (r.kind === 'file' || r.kind === 'keys' ? r.kind : r.kind === 'routine' ? `r:${r.routineId}` : null);
const FOLD_FROM = 3;

/** Neighbours of one kind together. Pure. */
export function foldRows(rows: readonly BotActivityRow[]): BotActivityRow[][] {
  const runs: BotActivityRow[][] = [];
  for (const r of rows) {
    const last = runs.at(-1);
    const key = foldKey(r);
    if (last && key && foldKey(last[0]) === key) last.push(r);
    else runs.push([r]);
  }
  return runs.flatMap((run) => (run.length >= FOLD_FROM ? [run] : run.map((r) => [r])));
}

/** The records that are not whole, in one sentence for those that could not
 *  be read and one for those that begin later. */
function cutLine(cut: NonNullable<BotActivityNotes['cut']>, t: T): string {
  const what = (of: typeof cut): string => listed(of.map((c) => t(`botsPage.activity.record.${c.what}`)));
  const unread = cut.filter((c) => c.since === undefined);
  const late = cut.filter((c) => c.since !== undefined);
  return [
    ...(unread.length > 0 ? [t('botsPage.activity.unread', { what: what(unread) })] : []),
    ...(late.length > 0 ? [t('botsPage.activity.since', { what: what(late), date: day(Math.max(...late.map((c) => c.since ?? 0))) })] : []),
  ].join(' ');
}

/** The strongest reason why wmux cannot tell what else went out, or ''. */
function reason(notes: BotActivityNotes, t: T): string {
  if (notes.ownTools) return t('botsPage.activity.ownTools');
  // A sentence of its own for each combination: no language joins them alike.
  if (notes.tasks) return t(`botsPage.activity.mayTasks.${notes.tasks.join('_') || 'any'}`);
  if (notes.unknownBefore) return t('botsPage.activity.unknownBefore', { date: day(notes.unknownBefore) });
  if (notes.panes) return t('botsPage.activity.panes');
  return notes.searchBefore ? t('botsPage.activity.search', { date: day(notes.searchBefore) }) : '';
}

/** The line over Went out: what is known, and at most one reason. */
export function wentOutLine(list: Ok, t: T): string {
  const state = wentOut(list);
  // With a gap in its own records wmux cannot say that it sent nothing.
  const cut = (list.notes.cut ?? []).filter((c) => OUT_RECORDS.has(c.what));
  if (cut.length > 0) return cutLine(cut, t);
  return [state === 'some' ? '' : t('botsPage.activity.nothing'), reason(list.notes, t)].filter(Boolean).join(' ');
}

export default function BotsActivityPanel({ botId, workspaceId, name, t, tabs, out, onOut, onOpenFile, onOpenThread, onOpenSettings, onClose, returnTo, now = Date.now(), style }: {
  botId: string;
  workspaceId: string;
  /** The bot's name. */
  name: string;
  t: T;
  tabs: React.ReactNode;
  /** Went out: only what left this computer. */
  out: boolean;
  onOut: (on: boolean) => void;
  onOpenFile: (open: OpenRoomFile) => void;
  onOpenThread: (workspaceId: string, threadId: ThreadId) => void;
  onOpenSettings?: () => void;
  onClose: () => void;
  /** The file Back came from: its row takes the focus. */
  returnTo?: string | null;
  now?: number;
  style?: React.CSSProperties;
}): React.ReactElement {
  const list = useBotRead<BotActivityList>(() => bridge()?.activity?.(botId), botId, workspaceId);
  const loaded = list !== null;
  const rowsRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (loaded && returnTo) [...(rowsRef.current?.querySelectorAll<HTMLElement>('[data-bots-activity-file]') ?? [])].find((el) => el.dataset.botsActivityFile === returnTo)?.focus();
  }, [loaded]);
  const groups = useMemo(() => {
    const found: Array<{ key: string; at: number; rows: BotActivityRow[] }> = [];
    for (const row of list?.ok ? list.rows : []) {
      if (out && !row.out) continue;
      const key = fileGroup(row.at, now);
      if (found.at(-1)?.key !== key) found.push({ key, at: row.at, rows: [] });
      found.at(-1)?.rows.push(row);
    }
    return found;
  }, [list, out, now]);

  const lead = (r: BotActivityRow): ((el: HTMLElement) => void) | null => {
    if ((r.kind === 'act' || r.kind === 'task') && r.url) {
      const { url } = r;
      return () => { void window.electronAPI?.shell?.openExternal?.(url)?.catch?.(() => undefined); };
    }
    if (r.kind === 'task') {
      const thread = r.threadId ?? (`task:${r.taskId}` as ThreadId);
      // Its cards are in the chat itself, or in a group's.
      return thread === GENERAL_THREAD || dmThreadBot(thread) || groupThreadGroup(thread) ? null : () => onOpenThread(workspaceId, thread);
    }
    const found = r.kind === 'file' && r.file;
    if (found) return (opener) => onOpenFile({ workspaceId, file: { id: `f:${r.path}`, name: r.name, ...found }, opener, listed: true, made: { botId, ref: { kind: 'folder', path: r.path } } });
    if (r.kind === 'routine' && onOpenSettings) return onOpenSettings;
    return null;
  };
  const line = (r: BotActivityRow) => {
    const go = lead(r);
    const words = activityWords(r, t);
    const inside = (
      <>
        <span className={`block min-w-0 truncate text-[13px] ${r.kind === 'file' && !r.file ? 'text-[var(--text-muted)]' : 'text-[var(--text-main)]'}`}>{words}</span>
        <span className="block truncate text-[11px] text-[var(--text-muted)]">{under(r, t)}</span>
      </>
    );
    return (
      <li key={r.id}>
        {go ? (
          <button type="button" data-bots-activity-row={r.kind} {...(r.kind === 'file' && { 'data-bots-activity-file': `f:${r.path}` })} title={words} onClick={(e) => go(e.currentTarget)} className={`wmux-bots-work-row ${FOCUS_RING}`}>{inside}</button>
        ) : <div data-bots-activity-row={r.kind} title={words} className="wmux-bots-work-row is-plain">{inside}</div>}
      </li>
    );
  };
  const fold = (run: BotActivityRow[]) => {
    if (run.length === 1) return line(run[0]);
    const [first] = run;
    // By its oldest row: a new one on top leaves it as the owner set it.
    const id = `${first.kind}:${run.at(-1)?.id}`;
    // Open from the start when Back leads to a file in it.
    const isOpen = open.has(id) !== (!!returnTo && run.some((r) => r.kind === 'file' && `f:${r.path}` === returnTo));
    return (
      <li key={id}>
        <button type="button" data-bots-activity-fold={first.kind} aria-expanded={isOpen} onClick={() => setOpen((cur) => { const next = new Set(cur); if (!next.delete(id)) next.add(id); return next; })} className={`wmux-bots-work-row ${FOCUS_RING}`}>
          <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-[var(--text-main)]">
            <span className="min-w-0 truncate">{t(`botsPage.activity.many.${first.kind}`, { count: run.length, title: first.kind === 'routine' ? first.title : '' })}</span>
            <span className="wmux-bots-items-chevron" data-open={isOpen} aria-hidden="true"><IconChevronDir dir="right" size={12} /></span>
          </span>
          <span className="block truncate text-[11px] text-[var(--text-muted)]">{time(first.at)}</span>
        </button>
        {isOpen && <ul className="wmux-bots-work-rows pl-3">{run.map(line)}</ul>}
      </li>
    );
  };
  const muted = (id: string, text: string) => <p className="wmux-bots-work-muted" data-bots-activity-note={id} role="status">{text}</p>;
  const above = list?.ok ? (out ? wentOutLine(list, t) : cutLine(list.notes.cut ?? [], t)) : '';
  return (
    <aside className="wmux-bots-side" data-bots-activity-panel={botId} aria-label={t('botsPage.activity.panel', { name })} style={style}>
      <div className="wmux-bots-worker-head">
        {tabs}
        <button type="button" data-bots-activity-close onClick={onClose} aria-label={t('botsPage.activity.close')} title={t('botsPage.activity.close')} className={`wmux-bots-icon-button ${FOCUS_RING}`}>
          <IconX size={14} />
        </button>
      </div>
      <div ref={rowsRef} className="wmux-bots-side-scroll wmux-bots-work-scroll">
        {list === null ? muted('loading', t('botsPage.items.loading')) : !list.ok ? muted('failed', t('botsPage.activity.failed', { error: list.error }).trim()) : (
          <>
            <div className="wmux-bots-activity-out">
              <span>{t('botsPage.activity.out')}</span>
              <Switch checked={out} onCheckedChange={onOut} aria-label={t('botsPage.activity.out')} data-testid="bots-activity-out" />
            </div>
            {above && muted(out ? 'out' : 'limits', above)}
            {!out && list.rows.length === 0 && !list.notes.cut && muted('empty', t('botsPage.activity.empty', { name }))}
            {groups.map((g) => {
              const label = groupLabel(g.key, g.at, t);
              return (
                <section key={g.key} className="wmux-bots-work-group" aria-label={label} data-bots-activity-group={g.key}>
                  <div className="wmux-bots-work-group-head"><h3 className="wmux-bots-work-label">{label}</h3></div>
                  <ul className="wmux-bots-work-rows">{foldRows(g.rows).map(fold)}</ul>
                </section>
              );
            })}
            {groups.length > 0 && <p className="wmux-bots-work-muted" data-bots-activity-end>{t(list.more ? 'botsPage.activity.more' : 'botsPage.activity.end')}</p>}
          </>
        )}
      </div>
    </aside>
  );
}
