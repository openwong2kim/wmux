// ─── The files a bot made, in its 1:1's side panel ───────────────────────
//
// The Files half of the panel that Work opens: one list, newest first, of the
// files on the bot's messages, those it made in its work folder and what its
// routines reported (shared/botFilesList.ts; main reads it from records that
// exist). A row opens the file in the panel's place (BotsFiles.tsx), whose
// Back returns here with the filter as it was. Read on open and on this
// bot's events: one read at a time, a pause, one more queued.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ElectronAPI } from '../../../preload/preload';
import type { BotEventPayload } from '../../../shared/bot';
import type { BotFileRow, BotFilesList } from '../../../shared/botFilesList';
import { formatPreviewBytes } from '../../../shared/filePreview';
import { getLocale } from '../../i18n';
import { FOCUS_RING } from '../focusRing';
import { IconFile, IconImage, IconX } from '../icons';
import SegmentedControl from '../ui/SegmentedControl';
import { GENERAL_THREAD, groupThreadGroup } from '../../../shared/room';
import type { OpenRoomFile } from './BotsFiles';
import { fileGlyph, fileViewKind } from './botsFileView';

type T = (key: string, vars?: Record<string, string | number>) => string;

type Bridge = { workFolder?: Partial<Pick<ElectronAPI['factory']['workFolder'], 'files'>>; onBotEvent?: ElectronAPI['factory']['onBotEvent'] };
const bridge = (): Bridge | undefined => (globalThis as { electronAPI?: { factory?: Bridge } }).electronAPI?.factory;

/** `worker`: its terminal and what it does, or the tasks with none. */
export type SideView = 'worker' | 'items' | 'files' | 'activity';

/** The worker (named by `worker`, while there is one to show), Items, Files or
 *  Activity, at the head of the panel. `focus`: it was used to get
 *  here, so the keys go on in it. */
export function SideTabs({ value, focus, worker, t, onChange }: { value: SideView; focus: boolean; worker?: string; t: T; onChange: (v: SideView) => void }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (focus) ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, []);
  return (
    <span ref={ref} className="wmux-bots-side-tabs flex min-w-0 flex-1">
      <SegmentedControl<SideView>
        value={value}
        onValueChange={onChange}
        ariaLabel={t('botsPage.side.view')}
        data-testid="bots-side-view"
        options={[...(worker ? [{ value: 'worker' as const, label: worker }] : []), { value: 'items', label: t('botsPage.items.title') }, { value: 'files', label: t('botsPage.files.open') }, { value: 'activity', label: t('botsPage.activity.open') }]}
      />
    </span>
  );
}

/** The heading a time falls under: today, yesterday, the last seven days, or
 *  its month. Pure. */
export function fileGroup(at: number, now: number): 'today' | 'yesterday' | 'week' | string {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const day = (back: number): number => new Date(start.getFullYear(), start.getMonth(), start.getDate() - back).getTime();
  if (at >= day(0)) return 'today';
  if (at >= day(1)) return 'yesterday';
  if (at >= day(6)) return 'week';
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function groupLabel(key: string, at: number, t: T): string {
  return key === 'today' || key === 'yesterday' || key === 'week' ? t(`botsPage.files.${key}`) : new Date(at).toLocaleDateString(getLocale(), { year: 'numeric', month: 'long' });
}

/** Where a row's file is, in words. */
function placeOf(row: BotFileRow, t: T): string {
  if (row.ref.kind === 'report') return t('botsPage.files.report');
  if (row.ref.kind === 'folder') {
    const dir = row.ref.path.split('/').slice(0, -1).join('/');
    return dir ? t('botsPage.files.inNamed', { folder: dir }) : t('botsPage.files.inFolder');
  }
  // A workspace's General thread is a group chat too (shared/botGroup.ts).
  return t(groupThreadGroup(row.threadId) || row.threadId === GENERAL_THREAD ? 'botsPage.files.inGroup' : 'botsPage.files.inChat');
}

/** A room file's own id, which a chip of it has too. */
const keyOf = ({ ref }: BotFileRow): string => (ref.kind === 'card' ? ref.fileId : ref.kind === 'folder' ? `f:${ref.path}` : `r:${ref.cardId}`);

/** Whether an event may be of this bot's files or work. One that names no bot
 *  may be. Pure. */
export function ofThisBot(e: BotEventPayload | undefined, botId: string, workspaceId: string): boolean {
  switch (e?.type) {
    case undefined: return true;
    case 'bot.status': return e.status.botId === botId;
    case 'approvals-changed': return !e.workspaceId || e.workspaceId === workspaceId;
    case 'bots-changed':
    case 'routines-changed':
    case 'commands-changed':
    case 'hands-changed': return !e.botId || e.botId === botId;
    default: return false;
  }
}

/** Between the end of one read and the next. */
export const READ_AGAIN_MS = 2_000;

/** A list of the panel, read on open and on this bot's events, with a pause
 *  between two reads; one that fails leaves the last good one. */
export function useBotRead<L extends { ok: true } | { ok: false; error: string }>(ask: () => Promise<L> | undefined, botId: string, workspaceId: string): L | { ok: false; error: string } | null {
  const [list, setList] = useState<L | { ok: false; error: string } | null>(null);
  const asking = useRef(ask);
  asking.current = ask;
  useEffect(() => {
    let live = true;
    let running = false;
    let again = false;
    let pause: ReturnType<typeof setTimeout> | null = null;
    const read = async () => {
      if (running || pause) { again = true; return; }
      running = true;
      const r = await Promise.resolve(asking.current()).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
      running = false;
      if (!live) return;
      setList((cur) => (r?.ok || !cur?.ok ? r ?? { ok: false, error: '' } : cur));
      pause = setTimeout(() => {
        pause = null;
        if (again) { again = false; void read(); }
      }, READ_AGAIN_MS);
    };
    void read();
    const off = bridge()?.onBotEvent?.((e) => { if (ofThisBot(e, botId, workspaceId)) void read(); });
    return () => { live = false; if (pause) clearTimeout(pause); off?.(); };
  }, [botId, workspaceId]);
  return list;
}

export default function BotsFilesPanel({ botId, workspaceId, name, t, tabs, filter, onFilter, onOpen, onClose, returnTo, now = Date.now(), style }: {
  botId: string;
  workspaceId: string;
  /** The bot's name. */
  name: string;
  t: T;
  /** Items | Files | Activity; absent for a removed bot, which has no items. */
  tabs?: React.ReactNode;
  filter: string;
  onFilter: (text: string) => void;
  onOpen: (open: OpenRoomFile) => void;
  onClose: () => void;
  /** The file Back came from: its row takes the focus. */
  returnTo?: string | null;
  now?: number;
  style?: React.CSSProperties;
}): React.ReactElement {
  const list = useBotRead<BotFilesList>(() => bridge()?.workFolder?.files?.({ botId, workspaceId }), botId, workspaceId);
  const loaded = list !== null;
  const rowsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (loaded && returnTo) [...(rowsRef.current?.querySelectorAll<HTMLElement>('[data-bots-files-id]') ?? [])].find((el) => el.dataset.botsFilesId === returnTo)?.focus();
  }, [loaded]);
  const asked = filter.trim().toLocaleLowerCase();
  const groups = useMemo(() => {
    const out: Array<{ key: string; at: number; rows: BotFileRow[] }> = [];
    for (const row of list?.ok ? list.rows : []) {
      if (asked && !`${row.file.name}\n${row.ref.kind === 'folder' ? row.ref.path : ''}`.toLocaleLowerCase().includes(asked)) continue;
      const key = fileGroup(row.at, now);
      if (out[out.length - 1]?.key !== key) out.push({ key, at: row.at, rows: [] });
      out[out.length - 1].rows.push(row);
    }
    return out;
  }, [list, asked, now]);
  const open = (row: BotFileRow, opener: HTMLElement) => {
    const file = { ...row.file, id: keyOf(row) };
    onOpen({ workspaceId, file, opener, listed: true, ...(row.ref.kind !== 'card' && { made: { botId, ref: row.ref } }) });
  };
  const muted = (id: string, text: string) => <p className="wmux-bots-work-muted" data-bots-files-note={id} role="status">{text}</p>;
  return (
    <aside className="wmux-bots-side" data-bots-files-panel={botId} aria-label={t('botsPage.files.panel', { name })} style={style}>
      <div className="wmux-bots-worker-head">
        {tabs ?? <span className="min-w-0 flex-1 truncate text-[13px] font-[var(--title-weight,500)] text-[var(--text-main)]">{t('botsPage.files.open')}</span>}
        <button type="button" data-bots-files-close onClick={onClose} aria-label={t('botsPage.files.close')} title={t('botsPage.files.close')} className={`wmux-bots-icon-button ${FOCUS_RING}`}>
          <IconX size={14} />
        </button>
      </div>
      <div ref={rowsRef} className="wmux-bots-side-scroll wmux-bots-work-scroll">
        {list === null ? muted('loading', t('botsPage.items.loading')) : !list.ok ? muted('failed', t('botsPage.files.failed', { error: list.error }).trim()) : (
          <>
            {list.partial && muted('partial', t('botsPage.files.partial'))}
            {list.rows.length === 0 ? !list.partial && muted('empty', t('botsPage.files.empty', { name })) : (
              <input
                type="search"
                value={filter}
                data-bots-files-filter
                aria-label={t('botsPage.files.filter')}
                placeholder={t('botsPage.files.filter')}
                onChange={(e) => onFilter(e.target.value)}
                className={`wmux-bots-files-filter ${FOCUS_RING}`}
              />
            )}
            {list.rows.length > 0 && groups.length === 0 && muted('none', t('botsPage.files.noneFiltered'))}
            {groups.map((g) => {
              const label = groupLabel(g.key, g.at, t);
              return (
                <section key={g.key} className="wmux-bots-work-group" aria-label={label} data-bots-files-group={g.key}>
                  <div className="wmux-bots-work-group-head"><h3 className="wmux-bots-work-label">{label}</h3></div>
                  <ul className="wmux-bots-work-rows">
                    {g.rows.map((row) => {
                      const place = placeOf(row, t);
                      const at = new Date(row.at).toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
                      return (
                        <li key={keyOf(row)}>
                          <button type="button" data-bots-files-row={row.ref.kind} data-bots-files-id={keyOf(row)} title={row.ref.kind === 'folder' ? row.ref.path : row.file.name} onClick={(e) => open(row, e.currentTarget)} className={`wmux-bots-work-row ${FOCUS_RING}`}>
                            <span className="flex min-w-0 items-center gap-2 text-[13px] text-[var(--text-main)]">
                              <span className="wmux-bots-file-glyph" aria-hidden="true">{fileGlyph(fileViewKind(row.file)) === 'image' ? <IconImage size={13} /> : <IconFile size={13} />}</span>
                              <span className="min-w-0 flex-1 truncate">{row.file.name}</span>
                              {row.ref.kind !== 'report' && <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-muted)]">{formatPreviewBytes(row.file.bytes)}</span>}
                            </span>
                            <span className="block truncate pl-[21px] text-[11px] text-[var(--text-muted)]">{`${place} · ${at}`}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
            {list.rows.length > 0 && <p className="wmux-bots-work-muted" data-bots-files-end>{t(list.more ? 'botsPage.files.more' : 'botsPage.files.end')}</p>}
          </>
        )}
      </div>
    </aside>
  );
}
