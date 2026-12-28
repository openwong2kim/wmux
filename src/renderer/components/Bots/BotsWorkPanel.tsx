// ─── A bot's work items, in its 1:1's side panel ─────────────────────────
//
// What the bot took on (shared/botWorkItem.ts), grouped by botWorkModel.ts:
// Needs you, In progress, Waiting, Planned, then the folded Snoozed, Stale
// and Closed. A row opens its detail in the panel's place (Back returns to
// the list): its status, links, what done means, the note, its history, a
// comment box (the owner's words reach the bot in its 1:1), and Cancel and
// Snooze. Every move names the revision shown; one refused as changed
// meanwhile reads the list again and says so.
//
// Snooze is the inbox's own mark (shared/inbox.ts), with the Worktrees
// grammar (1 hour, 1 day, 1 week, until it changes). Only an item the inbox
// lists (waiting or stale) can be snoozed, so the inbox's rows say which.
// Read on open and again on every bot event.
import { SavedFromLine } from './SavedFromLine';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ElectronAPI } from '../../../preload/preload';
import { WORK_ITEM_LIMITS, type OwnerWorkItemFailure, type OwnerWorkItemsResult, type WorkItemEvent, type WorkItemLinkView, type WorkItemStatus, type WorkItemView } from '../../../shared/botWorkItem';
import { inboxKey, type InboxRow } from '../../../shared/inbox';
import type { BotTaskView } from '../../../shared/botTask';
import { formatResetClock } from '../../../shared/usageLimit';
import { getLocale } from '../../i18n';
import { useStore } from '../../stores';
import { collectWorkspaceTerminalSurfaces } from '../../utils/paneTraversal';
import { FOCUS_RING } from '../focusRing';
import { IconChevron, IconChevronDir, IconX } from '../icons';
import Button from '../ui/Button';
import { SNOOZE_CHOICES, snoozeUntil, type SnoozeChoice } from '../Git/worktreeRows';
import { InlineConfirm } from './InlineConfirm';
import { TaskConnectorCalls } from './BotsWorkerTree';
import {
  FOLDED_WORK_GROUPS, NO_SNOOZE_STATE, groupWorkItems, itemConnectorCalls, itemPaneWaits, shownWorkRows, staleCancelBatch, workSnoozeState, workIdleDays,
  type PaneWait,
  type WorkGroupKey, type WorkSnoozeState,
} from './botWorkModel';

type T = (key: string, vars?: Record<string, string | number>) => string;

type Bridge = Partial<Pick<ElectronAPI['factory'], 'workItemsList' | 'workItemsStatus' | 'workItemsComment' | 'inboxList' | 'inboxMark' | 'onBotEvent'>>;
// Read at each call: the preload bridge, or a test's stub.
const bridge = (): Bridge | undefined => (globalThis as { electronAPI?: { factory?: Bridge } }).electronAPI?.factory;

const UNAVAILABLE: OwnerWorkItemFailure = { ok: false, code: 'unavailable' };

const STATUS_KEY: Record<WorkItemStatus, string> = {
  planned: 'planned', working: 'working', waiting: 'waiting', needs_you: 'needsYou', done: 'done', cancelled: 'cancelled',
};
const GROUP_KEY: Record<WorkGroupKey, string> = {
  needs_you: 'needsYou', working: 'working', waiting: 'waiting', planned: 'planned', snoozed: 'snoozed', stale: 'stale', closed: 'closed',
};

/** Colour on the status word only: needs-you, and done's success. */
function statusTone(status: WorkItemStatus): string {
  if (status === 'needs_you') return 'text-[var(--attention-text)]';
  if (status === 'done') return 'text-[var(--accent-green)]';
  return 'text-[var(--text-muted)]';
}

function StatusWord({ status, t }: { status: WorkItemStatus; t: T }) {
  return <span data-bots-work-status={status} className={statusTone(status)}>{t(`botsPage.items.status.${STATUS_KEY[status]}`)}</span>;
}

/** The items whose worker's pane waits on a usage limit or its provider,
 *  from the panes' state the renderer already holds (no read of its own). */
export function useHeldItems(items: readonly WorkItemView[] | null, tasks: readonly BotTaskView[] | undefined): ReadonlyMap<number, PaneWait> {
  const workspaces = useStore((s) => s.workspaces);
  const allLimits = useStore((s) => s.usageLimits);
  const allWaits = useStore((s) => s.providerWaits);
  // Only holds still in force (the timed maps the pane chips use): a limit
  // whose hold ended stays on record for its reset time, not as a hold.
  const holding = useStore((s) => s.usageLimitWaiting);
  const waiting = useStore((s) => s.providerWaiting);
  return useMemo(() => {
    if (!items || !tasks?.length) return new Map<number, PaneWait>();
    const limits = Object.fromEntries(Object.entries(allLimits).filter(([id]) => holding[id] === true));
    const waits = Object.fromEntries(Object.entries(allWaits).filter(([id]) => waiting?.[id] === true));
    const panesOf = (id: string): string[] => {
      const ws = workspaces.find((w) => w.id === id);
      return ws ? collectWorkspaceTerminalSurfaces(ws).map((sf) => sf.ptyId).filter(Boolean) : [];
    };
    return itemPaneWaits(items, tasks, panesOf, limits, waits);
  }, [items, tasks, workspaces, allLimits, allWaits, holding, waiting]);
}

/** A held worker's reason: "usage limit until 14:00", "usage limit" (no
 *  reset known yet) or "provider". */
export function paneWaitText(wait: PaneWait, t: T): string {
  if (wait.kind === 'provider') return t('botsPage.items.waitProvider');
  return wait.resetsAt !== undefined
    ? t('botsPage.items.waitLimitUntil', { clock: formatResetClock(wait.resetsAt, Date.now(), getLocale()) })
    : t('botsPage.items.waitLimit');
}

/** The status line's head: a held worker's item reads Waiting, with why. */
function StatusHead({ item, held, t }: { item: WorkItemView; held: PaneWait | undefined; t: T }) {
  if (!held) return <StatusWord status={item.status} t={t} />;
  return <><span data-bots-work-status="waiting" data-bots-work-held={held.kind}>{t('botsPage.items.status.waiting')}</span><span className="truncate">{`· ${paneWaitText(held, t)}`}</span></>;
}

const shortTime = (at: number): string =>
  new Date(at).toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** A bot's items and the inbox's word on which can be snoozed, read on
 *  open and on every bot event: one read at a time, one more queued. */
function useWorkItems(botId: string, workspaceId: string) {
  const [items, setItems] = useState<WorkItemView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [snooze, setSnooze] = useState<WorkSnoozeState>(NO_SNOOZE_STATE);
  const live = useRef(true);
  const running = useRef(false);
  const again = useRef(false);
  const readInbox = useCallback(async () => {
    const r = await bridge()?.inboxList?.().catch(() => null);
    if (live.current && r?.ok) setSnooze(workSnoozeState(r.items as InboxRow[], botId));
  }, [botId]);
  const read = useCallback(async () => {
    if (running.current) { again.current = true; return; }
    running.current = true;
    try {
      do {
        again.current = false;
        const list = bridge()?.workItemsList;
        const r = list ? await list({ botId, workspaceId }).catch(() => UNAVAILABLE) : UNAVAILABLE;
        if (!live.current) return;
        if (r.ok) { setItems(r.items); setFailed(false); } else setFailed(true);
        await readInbox();
      } while (again.current && live.current);
    } finally {
      running.current = false;
    }
  }, [botId, workspaceId, readInbox]);
  useEffect(() => {
    live.current = true;
    void read();
    const off = bridge()?.onBotEvent?.(() => void read());
    return () => { live.current = false; off?.(); };
  }, [read]);
  /** A call's answer: the list it carries, or why not (a changed item reads
   *  the list again). */
  const settle = useCallback((r: OwnerWorkItemsResult): OwnerWorkItemFailure['code'] | null => {
    if (r.ok) { if (live.current) setItems(r.items); return null; }
    if (r.code === 'revision_conflict' || r.code === 'not_found') void read();
    return r.code;
  }, [read]);
  return { items, failed, snooze, read, readInbox, settle };
}

function failureText(code: OwnerWorkItemFailure['code'], t: T): string {
  if (code === 'revision_conflict' || code === 'not_found') return t('botsPage.items.conflict');
  if (code === 'full') return t('botsPage.items.full');
  if (code === 'post_failed') return t('botsPage.items.postFailed');
  return t('botsPage.items.failed');
}

export default function BotsWorkPanel({ botId, workspaceId, name, t, tabs, readOnly, onClose, onOpenAsk, itemAsk, style, tasks }: {
  botId: string;
  /** The bot's tasks: an item's task names the worker whose pane may hold it. */
  tasks?: readonly BotTaskView[];
  workspaceId: string;
  /** The bot's name. */
  name: string;
  t: T;
  /** Items | Files, in the head's place while the list shows. */
  tabs?: React.ReactNode;
  /** The bots are off: read only. */
  readOnly: boolean;
  onClose: () => void;
  /** A raised question's card, from an item's link. */
  onOpenAsk: (cardId: string) => void;
  /** An item to open (the Inbox's Enter); a new nonce asks again. */
  itemAsk?: { n: number; nonce: number };
  /** The panel's width beside the chat (the splitter's). */
  style?: React.CSSProperties;
}): React.ReactElement {
  const work = useWorkItems(botId, workspaceId);
  const held = useHeldItems(work.items, tasks);
  const [openN, setOpenN] = useState<number | null>(itemAsk?.n ?? null);
  // An asked item is held until a list read after the ask answers: the
  // list shown may predate it.
  const asked = useRef<{ n: number; items: WorkItemView[] | null } | null>(itemAsk ? { n: itemAsk.n, items: null } : null);
  const itemNonce = itemAsk?.nonce;
  useEffect(() => {
    if (!itemAsk || itemNonce === undefined) return;
    setOpenN(itemAsk.n);
    if (work.items) {
      asked.current = { n: itemAsk.n, items: work.items };
      void work.read();
    }
  }, [itemNonce]);
  const [note, setNote] = useState<string | null>(null);
  // The folded groups opened and the groups showing every row: kept while
  // an item's detail is shown.
  const [unfolded, setUnfolded] = useState<ReadonlySet<WorkGroupKey>>(() => new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<WorkGroupKey>>(() => new Set());
  const open = openN !== null ? work.items?.find((i) => i.n === openN) ?? null : null;
  // An item that left (expired) returns to the list.
  useEffect(() => {
    const ask = asked.current;
    if (ask && ask.n === openN && work.items === ask.items) return;
    if (ask && work.items !== ask.items) asked.current = null;
    if (openN !== null && work.items && !open) setOpenN(null);
  }, [openN, work.items, open]);
  const backRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastOpened = useRef<number | null>(null);
  // Its detail may show only once the list has loaded.
  const shown = open !== null;
  useEffect(() => {
    if (openN !== null) { backRef.current?.focus(); return; }
    const n = lastOpened.current;
    if (n !== null) listRef.current?.querySelector<HTMLElement>(`[data-bots-work-item="${n}"]`)?.focus();
  }, [openN, shown]);
  const show = (n: number | null) => {
    if (n !== null) lastOpened.current = n;
    setNote(null);
    setOpenN(n);
  };
  const label = t('botsPage.items.panel', { name });
  return (
    <aside className="wmux-bots-side" data-bots-work-panel={botId} aria-label={label} style={style}>
      <div className="wmux-bots-worker-head">
        {open && (
          <button ref={backRef} type="button" data-bots-work-back onClick={() => show(null)} aria-label={t('botsPage.items.back')} title={t('botsPage.items.back')} className={`wmux-bots-icon-button ${FOCUS_RING}`}>
            <IconChevronDir dir="left" size={14} />
          </button>
        )}
        {!open && tabs ? tabs : (
          <span className="min-w-0 flex-1 truncate text-[13px] font-[var(--title-weight,500)] text-[var(--text-main)]">
            {open ? `#${open.n}` : t('botsPage.items.title')}
          </span>
        )}
        <button type="button" data-bots-work-close onClick={onClose} aria-label={t('botsPage.items.close')} title={t('botsPage.items.close')} className={`wmux-bots-icon-button ${FOCUS_RING}`}>
          <IconX size={14} />
        </button>
      </div>
      <div ref={listRef} className="wmux-bots-side-scroll wmux-bots-work-scroll">
        {note && <p role="status" data-bots-work-note className="wmux-bots-work-muted">{note}</p>}
        {work.failed && work.items && <p role="status" data-bots-work-refresh-failed className="wmux-bots-work-muted">{t('botsPage.items.refreshFailed')}</p>}
        {open ? (
          <WorkItemDetail
            key={open.n}
            item={open}
            {...(held.has(open.n) ? { held: held.get(open.n) } : {})}
            botId={botId}
            workspaceId={workspaceId}
            name={name}
            t={t}
            readOnly={readOnly}
            snooze={work.snooze}
            work={work}
            onNote={setNote}
            onOpenAsk={onOpenAsk}
          />
        ) : (
          <WorkList items={work.items} held={held} tasks={tasks} failed={work.failed} snoozed={work.snooze.snoozed} name={name} t={t} readOnly={readOnly} botId={botId} workspaceId={workspaceId} work={work} onNote={setNote} onOpen={show} unfolded={unfolded} setUnfolded={setUnfolded} expanded={expanded} setExpanded={setExpanded} />
        )}
      </div>
    </aside>
  );
}

type Work = ReturnType<typeof useWorkItems>;

type GroupSet = ReadonlySet<WorkGroupKey>;

function WorkList({ items, held, tasks, failed, snoozed, name, t, readOnly, botId, workspaceId, work, onNote, onOpen, unfolded, setUnfolded, expanded, setExpanded }: {
  items: WorkItemView[] | null;
  held: ReadonlyMap<number, PaneWait>;
  /** The bot's tasks: an item's tasks' capped connection calls. */
  tasks?: readonly BotTaskView[];
  failed: boolean;
  snoozed: ReadonlySet<number>;
  name: string;
  t: T;
  readOnly: boolean;
  botId: string;
  workspaceId: string;
  work: Work;
  onNote: (text: string | null) => void;
  onOpen: (n: number) => void;
  unfolded: GroupSet;
  setUnfolded: (update: (cur: GroupSet) => GroupSet) => void;
  expanded: GroupSet;
  setExpanded: (update: (cur: GroupSet) => GroupSet) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const groups = useMemo(() => (items ? groupWorkItems(items, snoozed, held) : []), [items, snoozed, held]);
  if (!items) {
    return <p data-bots-work-empty className="wmux-bots-work-muted">{failed ? t('botsPage.items.loadFailed') : t('botsPage.items.loading')}</p>;
  }
  if (items.length === 0) return <p data-bots-work-empty className="wmux-bots-work-muted">{t('botsPage.items.empty', { name })}</p>;
  const toggle = (set: GroupSet, key: WorkGroupKey): GroupSet => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };
  const cancelStale = async (stale: WorkItemView[]) => {
    const call = bridge()?.workItemsStatus;
    setBusy(true);
    const r = call ? await call({ botId, workspaceId, items: staleCancelBatch(stale), status: 'cancelled' }).catch(() => UNAVAILABLE) : UNAVAILABLE;
    setBusy(false);
    setConfirming(false);
    const code = work.settle(r);
    onNote(code ? failureText(code, t) : null);
  };
  return (
    <>
      {groups.map(({ key, items: list }) => {
        const folds = FOLDED_WORK_GROUPS.has(key);
        const isOpen = !folds || unfolded.has(key);
        // The folded groups mix states, so their rows say each one's status;
        // a status group's rows would only repeat its name.
        const mixed = folds;
        const { rows, more } = shownWorkRows(list, expanded.has(key));
        const groupLabel = t(`botsPage.items.group.${GROUP_KEY[key]}`);
        return (
          <section key={key} data-bots-work-group={key} className="wmux-bots-work-group" aria-label={groupLabel}>
            <div className="wmux-bots-work-group-head">
              {folds ? (
                <button
                  type="button"
                  data-bots-work-fold={key}
                  aria-expanded={isOpen}
                  onClick={() => setUnfolded((s) => toggle(s, key))}
                  className={`wmux-bots-work-fold ${FOCUS_RING}`}
                >
                  <span aria-hidden="true" className="wmux-bots-items-chevron" data-open={isOpen ? 'true' : undefined}><IconChevron size={12} /></span>
                  {groupLabel}
                  <span className="tabular-nums text-[var(--text-muted)]">{list.length}</span>
                </button>
              ) : (
                <h3 className="wmux-bots-work-label">
                  {groupLabel}
                  <span className="tabular-nums text-[var(--text-muted)]">{list.length}</span>
                </h3>
              )}
              {key === 'stale' && !readOnly && !confirming && (
                <button type="button" data-bots-work-cancel-stale onClick={() => setConfirming(true)} className={`wmux-bots-work-action ${FOCUS_RING}`}>
                  {t('botsPage.items.cancelAllStale')}
                </button>
              )}
            </div>
            {key === 'stale' && confirming && !readOnly && (
              <div className="wmux-bots-work-confirm">
                <InlineConfirm
                  text={list.length === 1 ? t('botsPage.items.cancelAllStaleConfirmOne') : t('botsPage.items.cancelAllStaleConfirm', { count: staleCancelBatch(list).length })}
                  confirmLabel={t('botsPage.items.cancelAllStaleGo')}
                  cancelLabel={t('botsPage.items.keep')}
                  busy={busy}
                  onConfirm={() => void cancelStale(list)}
                  onCancel={() => setConfirming(false)}
                  testId="bots-work-cancel-stale"
                />
              </div>
            )}
            {isOpen && (
              <ul className="wmux-bots-work-rows">
                {rows.map((item) => (
                  <li key={item.n}>
                    <button type="button" data-bots-work-item={item.n} onClick={() => onOpen(item.n)} className={`wmux-bots-work-row ${FOCUS_RING}`}>
                      <span className="block truncate text-[13px] text-[var(--text-main)]">{item.title}</span>
                      {key === 'waiting' && held.has(item.n) ? (
                        // Held by its worker's pane: in Waiting, the reason alone.
                        <span className="wmux-bots-items-meta"><span className="truncate" data-bots-work-held={held.get(item.n)!.kind}>{paneWaitText(held.get(item.n)!, t)}</span></span>
                      ) : mixed ? (
                        <span className="wmux-bots-items-meta">
                          <StatusWord status={item.status} t={t} />
                          {item.status === 'waiting' && item.waitingOn && <span className="truncate">{`· ${item.waitingOn}`}</span>}
                          {item.stale && <span data-bots-work-stale className="shrink-0">{`· ${t('botsPage.items.staleFor', { count: workIdleDays(item, Date.now()) })}`}</span>}
                        </span>
                      ) : item.status === 'waiting' && item.waitingOn && (
                        <span className="wmux-bots-items-meta"><span className="truncate">{item.waitingOn}</span></span>
                      )}
                      {tasks && itemConnectorCalls(item, tasks) && (
                        // Its task's capped connections: a neutral record line.
                        <span className="wmux-bots-items-meta"><TaskConnectorCalls calls={itemConnectorCalls(item, tasks)} t={t} className="truncate" /></span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {isOpen && more > 0 && (
              <button type="button" data-bots-work-more={key} onClick={() => setExpanded((s) => toggle(s, key))} className={`wmux-bots-work-action wmux-bots-work-more ${FOCUS_RING}`}>
                {t('botsPage.items.showMore', { count: more })}
              </button>
            )}
          </section>
        );
      })}
    </>
  );
}

function linkText(link: WorkItemLinkView, t: T): string {
  if (link.kind === 'task' && link.pr) return t('botsPage.items.link.pr', { number: link.pr.number, state: t(`botsPage.items.pr.${link.pr.state}`) });
  const what = t(`botsPage.items.link.${link.kind}`);
  return link.gone ? t('botsPage.items.link.gone', { what }) : what;
}

function eventText(e: WorkItemEvent, t: T): string {
  switch (e.kind) {
    case 'made': return t('botsPage.items.event.made');
    case 'edited': return t('botsPage.items.event.edited');
    case 'status': return e.status ? t('botsPage.items.event.status', { status: t(`botsPage.items.status.${STATUS_KEY[e.status]}`) }) : t('botsPage.items.event.edited');
    case 'linked': return t('botsPage.items.event.linked');
    case 'comment': return t('botsPage.items.event.comment');
    case 'cancelled_by_owner': return t('botsPage.items.event.cancelled');
    case 'ask_closed': return t('botsPage.items.event.askClosed');
    // System-only (main leaves it out of the owner's view): never shown.
    case 'checked_back': return '';
  }
}

function WorkItemDetail({ item, held, botId, workspaceId, name, t, readOnly, snooze, work, onNote, onOpenAsk }: {
  item: WorkItemView;
  held?: PaneWait;
  botId: string;
  workspaceId: string;
  name: string;
  t: T;
  readOnly: boolean;
  snooze: WorkSnoozeState;
  work: Work;
  onNote: (text: string | null) => void;
  onOpenAsk: (cardId: string) => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  // The id of a comment that did not go through, with its words: a retry of
  // the same words resends it under the same id (main records it once).
  const pending = useRef<{ text: string; id: string } | null>(null);
  const open = item.status !== 'done' && item.status !== 'cancelled';
  const snoozed = snooze.snoozed.has(item.n);
  const snoozable = open && snooze.listed.has(item.n) && !snoozed;
  const events = useMemo(() => item.events.filter((e) => e.kind !== 'checked_back').sort((a, b) => b.at - a.at), [item.events]);
  const run = async (call: () => Promise<OwnerWorkItemsResult>): Promise<boolean> => {
    setBusy(true);
    const r = await call().catch(() => UNAVAILABLE);
    setBusy(false);
    const code = work.settle(r);
    onNote(code ? failureText(code, t) : null);
    return code === null;
  };
  const send = async () => {
    const words = text.trim();
    const call = bridge()?.workItemsComment;
    if (!words || !call) return;
    const id = pending.current?.text === words ? pending.current.id : crypto.randomUUID();
    pending.current = { text: words, id };
    if (await run(() => call({ botId, workspaceId, n: item.n, expectedRevision: item.revision, text: words, clientPostId: id }))) {
      pending.current = null;
      // Only what was sent: a draft typed meanwhile stays.
      setText((cur) => (cur.trim() === words ? '' : cur));
    }
  };
  const cancel = () => {
    const call = bridge()?.workItemsStatus;
    if (call) void run(() => call({ botId, workspaceId, items: [{ n: item.n, expectedRevision: item.revision }], status: 'cancelled' }));
  };
  const mark = async (op: 'snooze' | 'unsnooze', choice?: SnoozeChoice) => {
    const call = bridge()?.inboxMark;
    if (!call) return;
    const until = choice ? snoozeUntil(choice, Date.now()) : null;
    setBusy(true);
    const r = await call([{ key: inboxKey.item(botId, item.n), op, ...(until !== null ? { until } : {}) }]).catch(() => null);
    setBusy(false);
    setPicking(false);
    const ok = !!r?.ok && r.results.every((x) => x.ok);
    onNote(ok ? null : t('botsPage.items.failed'));
    await work.readInbox();
  };
  return (
    <div data-bots-work-detail={item.n} className="wmux-bots-work-detail">
      <h3 className="text-[14px] font-[var(--title-weight,500)] text-[var(--text-main)]">{item.title}</h3>
      <p className="wmux-bots-items-meta is-detail">
        <StatusHead item={item} held={held} t={t} />
        {item.status === 'waiting' && item.waitingOn && <span>{`· ${item.waitingOn}`}</span>}
        {snoozed && <span>{`· ${t('botsPage.items.group.snoozed')}`}</span>}
        {item.stale && <span>{`· ${t('botsPage.items.staleFor', { count: workIdleDays(item, Date.now()) })}`}</span>}
      </p>
      {item.links.length > 0 && (
        <p className="wmux-bots-work-links" data-bots-work-links>
          {item.links.map((link) => (link.kind === 'ask' && link.cardId && !link.gone ? (
            <button key={`${link.kind}:${link.id}`} type="button" data-bots-work-link="ask" onClick={() => onOpenAsk(link.cardId!)} className={`wmux-bots-items-link ${FOCUS_RING}`}>
              {linkText(link, t)}
            </button>
          ) : (
            <span key={`${link.kind}:${link.id}`} data-bots-work-link={link.kind} data-gone={link.gone ? 'true' : undefined} className="wmux-bots-work-link-text" title={link.id}>
              {linkText(link, t)}
            </span>
          )))}
        </p>
      )}
      {item.doneMeans && (
        <div className="wmux-bots-work-field">
          <span className="wmux-bots-work-field-label">{t('botsPage.items.doneMeans')}</span>
          <p className="whitespace-pre-wrap">{item.doneMeans}</p>
        </div>
      )}
      {item.note && (
        <div className="wmux-bots-work-field">
          <span className="wmux-bots-work-field-label">{t('botsPage.items.note')}</span>
          <p className="whitespace-pre-wrap">{item.note}</p>
        </div>
      )}
      <SavedFromLine botId={botId} texts={[item.title, item.doneMeans, item.note, item.waitingOn]} unseen={item.status === 'waiting' ? [] : [item.waitingOn]} t={t} disabled={readOnly} />
      {!readOnly && (
        picking ? (
          <div role="group" aria-label={t('botsPage.items.snoozeFor')} data-bots-work-snooze-choices className="wmux-bots-work-actions" onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setPicking(false); } }}>
            {SNOOZE_CHOICES.map((choice) => (
              <button key={choice} type="button" disabled={busy} data-bots-work-snooze-choice={choice} onClick={() => void mark('snooze', choice)} className={`wmux-bots-work-action ${FOCUS_RING}`}>
                {t(`botsPage.items.snoozeChoice.${choice}`)}
              </button>
            ))}
            <button type="button" onClick={() => setPicking(false)} className={`wmux-bots-work-action ${FOCUS_RING}`}>{t('botsPage.items.snoozeCancel')}</button>
          </div>
        ) : (open || snoozed) && (
          <div className="wmux-bots-work-actions">
            {open && (
              <button type="button" disabled={busy} data-bots-work-cancel onClick={cancel} className={`wmux-bots-work-action ${FOCUS_RING}`}>{t('botsPage.items.cancel')}</button>
            )}
            {snoozable && (
              <button type="button" disabled={busy} data-bots-work-snooze onClick={() => setPicking(true)} title={t('botsPage.items.snoozeDesc')} className={`wmux-bots-work-action ${FOCUS_RING}`}>{t('botsPage.items.snooze')}</button>
            )}
            {snoozed && (
              <button type="button" disabled={busy} data-bots-work-unsnooze onClick={() => void mark('unsnooze')} className={`wmux-bots-work-action ${FOCUS_RING}`}>{t('botsPage.items.unsnooze')}</button>
            )}
          </div>
        )
      )}
      {events.length > 0 && (
        <div className="wmux-bots-work-field">
          <span className="wmux-bots-work-field-label">{t('botsPage.items.history')}</span>
          <ol className="wmux-bots-work-events" data-bots-work-events>
            {events.map((e, i) => (
              <li key={`${e.at}:${i}`}>
                <span className="shrink-0 tabular-nums text-[var(--text-muted)]">{shortTime(e.at)}</span>
                <span className="min-w-0">
                  {e.by === 'owner' ? `${t('botsPage.items.byYou')} · ` : e.by === 'bot' ? `${name} · ` : ''}
                  {eventText(e, t)}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {!readOnly && (
        <form
          className="wmux-bots-work-comment"
          onSubmit={(e) => { e.preventDefault(); void send(); }}
        >
          <textarea
            data-bots-work-comment
            aria-label={t('botsPage.items.commentLabel')}
            placeholder={t('botsPage.items.commentPlaceholder', { name })}
            value={text}
            rows={3}
            maxLength={WORK_ITEM_LIMITS.commentChars}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
            className="ui-input resize-y"
          />
          <div className="flex justify-end">
            <Button type="submit" size="sm" variant="primary" data-bots-work-send disabled={busy || !text.trim()}>{t('botsPage.items.send')}</Button>
          </div>
        </form>
      )}
    </div>
  );
}
