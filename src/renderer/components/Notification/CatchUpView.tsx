// ─── The Inbox's Catch up view: what each agent said since you last looked ──
//
// One row per pane whose agent finished a turn since the owner last opened
// Catch up (shared/inboxCatchUp.ts): where it ran, its outcome, when, and the
// agent's own last message, quoted, never summarised. Enter or a click goes
// to the pane; a closed pane's row says so and goes nowhere. Opening the view
// moves the "seen up to" marker; the rows stay for the visit.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { timeAgo } from '../../utils/timeAgo';
import { ptyLocationName } from '../../utils/paneNaming';
import { focusNotificationTarget } from '../../hooks/useNotificationListener';
import type { CatchUpListResult, CatchUpTurn } from '../../../shared/inboxCatchUp';
import Button from '../ui/Button';
import { StatusMarkView } from '../Sidebar/AgentMarks';
import { CATCH_UP_CLAMP_CHARS, catchUpRows, catchUpTitle, type CatchUpRow, type CatchUpState } from './catchUpModel';

type CatchUpBridge = { catchUpList?: () => Promise<CatchUpListResult>; catchUpMarkSeen?: (seen: { id: string; at: number }) => Promise<unknown> };
// Read at each call: the preload bridge, or a test's stub.
const bridge = (): CatchUpBridge => (globalThis as { electronAPI?: { factory?: CatchUpBridge } }).electronAPI?.factory ?? {};

export type CatchUpLoad =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'ready'; turns: CatchUpTurn[]; more: number; seenAt: number | null };

/**
 * The visit's catch-up: read once when `active` turns on, then the marker
 * moves to the newest entry so the next visit shows only what is newer. The
 * rows stay as read until `active` turns off.
 */
export function useCatchUp(active: boolean): CatchUpLoad {
  const [load, setLoad] = useState<CatchUpLoad>({ kind: 'loading' });
  useEffect(() => {
    if (!active) { setLoad({ kind: 'loading' }); return undefined; }
    let live = true;
    const { catchUpList, catchUpMarkSeen } = bridge();
    if (!catchUpList) { setLoad({ kind: 'unavailable' }); return undefined; }
    void catchUpList().catch(() => null).then((r) => {
      if (!live) return;
      if (!r?.ok) { setLoad({ kind: 'unavailable' }); return; }
      setLoad({ kind: 'ready', turns: r.turns, more: r.more, seenAt: r.seen?.at ?? null });
      if (r.newest && r.newest.id !== r.seen?.id) void catchUpMarkSeen?.(r.newest).catch(() => undefined);
    });
    return () => { live = false; };
  }, [active]);
  return load;
}

export interface CatchUpLabels {
  empty: string;
  unavailable: string;
  loading: string;
  /** "{count} more panes not shown", filled in; '' when none. */
  more: string;
  showAll: string;
  showLess: string;
  noMessage: string;
  closed: string;
  closedNote: string;
  states: Readonly<Record<CatchUpState, string>>;
  /** "+{count} earlier turns", for a count. */
  earlier: (count: number) => string;
}

export interface CatchUpListProps {
  load: CatchUpLoad;
  rows: readonly CatchUpRow[];
  labels: CatchUpLabels;
  onOpen: (row: CatchUpRow) => void;
  onClose: () => void;
  now?: number;
}

const MARK_STATUS = { done: 'complete', failed: 'error', ended: 'idle', needsYou: 'awaiting_input' } as const;

/** A row's quoted words, else the fixed line it shows in their place. */
function rowWords(row: CatchUpRow): { text: string; quoted: boolean } | null {
  const { turn } = row;
  if (turn.text) return { text: turn.text, quoted: true };
  if (turn.failureMessage) return { text: turn.failureMessage, quoted: true };
  return null;
}

/** Stateless: the rows, the empty and unreadable lines, and the list keys. */
export function CatchUpList({ load, rows, labels, onOpen, onClose, now = Date.now() }: CatchUpListProps): ReactElement {
  const listRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  }), []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process' || e.ctrlKey || e.metaKey || e.altKey) return;
    const rowEls = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-catchup-row]') ?? [])];
    const at = rowEls.indexOf(document.activeElement as HTMLElement);
    let next: number | null = null;
    if (e.code === 'KeyJ' || e.key === 'ArrowDown') next = Math.min(at + 1, rowEls.length - 1);
    else if (e.code === 'KeyK' || e.key === 'ArrowUp') next = Math.max(at - 1, 0);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = rowEls.length - 1;
    else if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (next === null || rowEls.length === 0) return;
    e.preventDefault();
    rowEls[next]?.focus();
  };

  if (load.kind !== 'ready') {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-[13px] text-[var(--text-sub)]" data-catchup-state={load.kind}>
        {load.kind === 'loading' ? labels.loading : labels.unavailable}
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-[13px] text-[var(--text-sub)]" data-catchup-state="empty">
        {labels.empty}
      </div>
    );
  }
  return (
    <div ref={listRef} onKeyDown={onKeyDown} data-catchup-list>
      {rows.map((row, i) => {
        const words = rowWords(row);
        const long = !!words && words.text.length > CATCH_UP_CLAMP_CHARS;
        const open = expanded.has(row.key);
        const title = catchUpTitle(row);
        const stateWord = labels.states[row.state];
        const meta = [
          row.closed ? labels.closed : null,
          row.turn.earlier > 0 ? labels.earlier(row.turn.earlier) : null,
        ].filter(Boolean).join(' · ');
        return (
          <div key={row.key} data-catchup-key={row.key} style={{ borderBottom: '1px solid var(--surface-hairline)' }}>
            <div
              role="button"
              tabIndex={0}
              autoFocus={i === 0}
              aria-disabled={row.closed || undefined}
              aria-label={[title, stateWord, timeAgo(row.turn.at, now), words?.text ?? labels.noMessage, meta].filter(Boolean).join(', ')}
              data-catchup-row
              data-catchup-state={row.state}
              {...(row.closed ? { 'data-catchup-closed': '' } : {})}
              className={`wmux-notification-row px-4 pt-3 ${long ? 'pb-1' : 'pb-3'} ${row.closed ? 'cursor-default' : 'cursor-pointer hover:bg-[var(--surface-fill)]'} transition-colors`}
              onClick={() => onOpen(row)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.key === 'Process') return;
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(row); }
              }}
            >
              <div className="flex items-start gap-2.5">
                <span className="mt-[5px] shrink-0"><StatusMarkView status={MARK_STATUS[row.state]} quiet label={stateWord} /></span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between">
                    <span className={`truncate text-[13px] font-medium leading-5 ${row.closed ? 'text-[var(--text-sub)]' : 'text-[var(--text-main)]'}`} title={title}>{title}</span>
                    <span className="ml-2 flex-shrink-0 text-[11px] text-[var(--text-sub)]">{timeAgo(row.turn.at, now)}</span>
                  </div>
                  {/* The agent's own words: plain text, never a link or markup. */}
                  {words ? (
                    <p
                      data-catchup-words
                      className="m-0 mt-0.5 whitespace-pre-wrap text-[13px] leading-5 text-[var(--text-main)]"
                      style={{ overflowWrap: 'anywhere', ...(long && !open ? { display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' } : {}) }}
                    >
                      {words.text}
                    </p>
                  ) : (
                    <p data-catchup-no-message className="m-0 mt-0.5 text-[11px] leading-4 text-[var(--text-muted)]">{labels.noMessage}</p>
                  )}
                  <p className="m-0 mt-1 text-[11px] leading-4 text-[var(--text-muted)]">
                    <span data-catchup-state-word className={row.state === 'needsYou' ? 'text-[var(--attention-text)]' : undefined}>{stateWord}</span>
                    {meta && <span> · {meta}</span>}
                  </p>
                </div>
              </div>
            </div>
            {long && (
              <div className="px-4 pb-2 pl-[38px]">
                <Button variant="ghost" size="sm" data-catchup-expand aria-expanded={open} onClick={() => toggle(row.key)}>
                  {open ? labels.showLess : labels.showAll}
                </Button>
              </div>
            )}
          </div>
        );
      })}
      {labels.more && <div className="ui-note px-4 py-2.5" data-catchup-more>{labels.more}</div>}
    </div>
  );
}

/** The store-wired view: reads on `active`, names the panes, jumps on open. */
export function CatchUpPane({ active, onClose, say }: { active: boolean; onClose: () => void; say: (text: string) => void }): ReactElement {
  const t = useT();
  const load = useCatchUp(active);
  const workspaces = useStore((s) => s.workspaces);
  const paneLabel = useStore((s) => s.paneLabel);
  const surfaceAgent = useStore((s) => s.surfaceAgent);
  const surfaceAgentStatus = useStore((s) => s.surfaceAgentStatus);
  const surfacePendingQuestion = useStore((s) => s.surfacePendingQuestion);
  const rows = useMemo(() => (load.kind === 'ready' ? catchUpRows(load.turns, {
    locate: (ptyId) => ptyLocationName(workspaces, paneLabel, ptyId),
    waiting: (ptyId) => surfaceAgent[ptyId]?.status === 'awaiting_input'
      || surfaceAgentStatus[ptyId] === 'awaiting_input'
      || !!surfacePendingQuestion[ptyId]?.trim(),
  }) : []), [load, workspaces, paneLabel, surfaceAgent, surfaceAgentStatus, surfacePendingQuestion]);
  const onOpen = useCallback((row: CatchUpRow) => {
    if (row.closed) { say(t('inbox.catchUp.closedNote')); return; }
    focusNotificationTarget(() => useStore.getState(), { ptyId: row.turn.sessionId });
    useStore.getState().setNotificationPanelVisible(false);
  }, [say, t]);
  const seenAt = load.kind === 'ready' ? load.seenAt : null;
  const labels: CatchUpLabels = {
    empty: seenAt !== null ? t('inbox.catchUp.emptySince', { time: timeAgo(seenAt) }) : t('inbox.catchUp.emptyNever'),
    unavailable: t('inbox.catchUp.unavailable'),
    loading: t('inbox.catchUp.loading'),
    more: load.kind === 'ready' && load.more > 0 ? t('inbox.catchUp.more', { count: load.more }) : '',
    showAll: t('inbox.catchUp.showAll'),
    showLess: t('inbox.catchUp.showLess'),
    noMessage: t('inbox.catchUp.noMessage'),
    closed: t('inbox.catchUp.closed'),
    closedNote: t('inbox.catchUp.closedNote'),
    states: {
      done: t('inbox.catchUp.state.done'),
      failed: t('inbox.catchUp.state.failed'),
      ended: t('inbox.catchUp.state.ended'),
      needsYou: t('inbox.group.needsYou'),
    },
    earlier: (count) => t('inbox.catchUp.earlier', { count }),
  };
  return <CatchUpList load={load} rows={rows} labels={labels} onOpen={onOpen} onClose={onClose} />;
}
