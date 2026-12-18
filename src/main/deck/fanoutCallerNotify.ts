// ─── Fan-out worker event → the pane that started the fan-out ───────────────
//
// With no brain on the owner workspace (mode 'off', the default), a pane agent
// that ran fanout_start was never told its workers finished. This tells it:
// it hands the renderer a pointer — owner workspace, task, kind, seq, and the
// requester's stable pane/surface ids from the lineage stamp — and the
// renderer has one fixed line written into that pane if it can prove the pane
// is still there and idle (src/renderer/hooks/fanoutCallerNudge.ts).
//
// Two sources: a worker's agent turn end (stop / stop_failure, beside the
// park), and a worker moving its own ledger row to review_requested or failed
// — a worker that records `failed` in its last turn closes the row, so the
// Stop that follows is no longer routed or parked at all.
//
// No ack and no retry from here: the park stays the record. A pointer sent
// before the renderer subscribed (startup, reload) is lost by design; the park
// still holds the event. Fail-closed — any doubt about who asked means nothing
// is sent:
//   - the lineage stamp must name the same owner as the ledger,
//   - a task whose owner is itself a fan-out task (nested, #3021) is told to
//     its nearest live ancestor: the owner while its workspace is open, else
//     the next one up, to the root; each hop's pane comes from the stamp of
//     the workspace below it. Unknown open workspaces, a loop or another PC
//     on the way mean nothing is sent,
//   - only a 'pane' origin with at least one id (never gui / orchestrator),
//   - never a PTY id: the renderer re-resolves the ids against the owner's
//     live layout right before it writes,
//   - no window (headless) → nothing.

import type { FanoutOrigin } from '../../shared/fanoutOrigin';
import { isFanoutCallerKind, type FanoutCallerKind } from '../../shared/fanoutCallerNudge';
import type { TaskLedger } from '../../daemon/ledger/TaskLedger';
import { REMOTE_TASK_WORKSPACE_PREFIX, isRemoteTask, type LedgerEntry } from '../../shared/ledger';
import { taskThreadOf, type ThreadId } from '../../shared/room';
import { getFanOutGuards, nestingInEffect } from '../worktask/fanoutGuards';
import { getWorkspaceMirror } from '../workspace/WorkspaceMirror';
import { MAX_FANOUT_DEPTH } from '../../shared/fanoutTaskCaps';
import { REMOTE_SPAWN_LINEAGE_PREFIX } from '../../shared/a2aSpawn';
import { isTaskGateReport } from '../factory/taskGate';
import { STOPPED_BY_OWNER } from '../factory/factoryStop';
import { WakeQueue, getWakeQueue } from '../factory/wakeQueue';
import { WORKER_ENDED } from '../factory/workerRunEnds';
import { WORKER_IDLE_SUMMARY } from './fanoutWorkerWatch';
import { getTaskLedger } from './taskLedgerHost';
import { onRemoteWaitInPlace, remoteReplyWaitText } from '../worktask/remoteFanout';
import { gradedPrUrls, trustedPrHost } from '../metadata/prGradeHost';
import { reviewNudgeHolds, type ReviewNudgeHolds } from './reviewNudgeHold';

export interface FanoutCallerEvent {
  ownerWorkspaceId: string;
  taskWorkspaceId: string;
  taskId: string;
  kind: FanoutCallerKind;
  /** Event seq for agent.* kinds, the ledger rev for ledger.* kinds. */
  seq: number;
  origin: { paneId?: string; surfaceId?: string };
}

export interface FanoutCallerPorts {
  /** The lineage stamp for a workspace, or undefined. Must not throw. */
  lineageOf?: (workspaceId: string) => { owner: string; origin?: FanoutOrigin } | undefined;
  /** Hand the event to the renderer; false when there is none (headless). */
  send: (ev: FanoutCallerEvent) => boolean;
  /** A task another PC runs: its owner and the pane that asked for it (its
   *  ledger row; it has no lineage stamp). Must not throw. */
  remoteOriginOf?: (taskId: string) => { owner: string; paneId: string } | undefined;
  /** Whether a workspace is open now, or null when that is not known yet.
   *  Read only for a nested owner. Must not throw. */
  isWorkspaceOpen?: (workspaceId: string) => boolean | null;
  /** Whether a nested task's events are routed up its tree. Default: while
   *  tasks may nest or a nested task is still recorded (nestingInEffect), so
   *  lowering the setting does not drop a running tree's events. */
  nestedRouting?: () => boolean;
}

function defaultIsWorkspaceOpen(workspaceId: string): boolean | null {
  const entries = getWorkspaceMirror().getEntries();
  return entries ? entries.some((e) => e.id === workspaceId) : null;
}

/** A stamp's origin as the event's pane ids, or null when it is not a pane. */
function paneOrigin(origin: FanoutOrigin | undefined): FanoutCallerEvent['origin'] | null {
  if (!origin || origin.kind !== 'pane' || (!origin.paneId && !origin.surfaceId)) return null;
  return {
    ...(origin.paneId ? { paneId: origin.paneId } : {}),
    ...(origin.surfaceId ? { surfaceId: origin.surfaceId } : {}),
  };
}

function defaultRemoteOriginOf(taskId: string): { owner: string; paneId: string } | undefined {
  const row = getTaskLedger().get(taskId);
  const paneId = row?.remote?.from?.paneId;
  return row && paneId ? { owner: row.ownerWorkspaceId, paneId } : undefined;
}

function defaultLineageOf(workspaceId: string): { owner: string; origin?: FanoutOrigin } | undefined {
  return getFanOutGuards().lineageFor([workspaceId])[workspaceId];
}

/**
 * Whether a worker lifecycle event is a real, first-of-kind agent turn end. An
 * osc133 stop is a shell command ending, often under a worker still running;
 * a 'dedup' event is a second report of a turn end already announced. Both
 * are still parked — they only do not nudge.
 */
export function shouldNotifyCaller(ev: { source: string; decision?: string }): boolean {
  return ev.source !== 'osc133' && ev.decision !== 'dedup' && ev.decision !== 'internal';
}

/** Returns true when an event was handed to the renderer. Never throws. */
export function notifyFanoutCaller(
  ownerWorkspaceId: string,
  taskWorkspaceId: string,
  taskId: string,
  kind: string,
  seq: number,
  ports: FanoutCallerPorts,
): boolean {
  try {
    if (!ownerWorkspaceId || !taskWorkspaceId || !taskId || !isFanoutCallerKind(kind)) return false;
    const lineageOf = ports.lineageOf ?? defaultLineageOf;
    // A nested owner (itself a fan-out task): told to the nearest live ancestor.
    if (lineageOf(ownerWorkspaceId)) {
      if (!(ports.nestedRouting ?? (() => nestingInEffect()))()) return false;
      if (taskWorkspaceId.startsWith(REMOTE_TASK_WORKSPACE_PREFIX)) return false;
      const target = nearestLiveAncestor(ownerWorkspaceId, taskWorkspaceId, lineageOf, ports.isWorkspaceOpen ?? defaultIsWorkspaceOpen);
      return target ? ports.send({ ownerWorkspaceId: target.workspaceId, taskWorkspaceId, taskId, kind, seq, origin: target.origin }) : false;
    }
    // A task another PC runs: addressed to the pane that asked for it, by its row.
    if (taskWorkspaceId.startsWith(REMOTE_TASK_WORKSPACE_PREFIX)) {
      const asked = (ports.remoteOriginOf ?? defaultRemoteOriginOf)(taskId);
      if (!asked || asked.owner !== ownerWorkspaceId) return false;
      return ports.send({ ownerWorkspaceId, taskWorkspaceId, taskId, kind, seq, origin: { paneId: asked.paneId } });
    }
    const stamp = lineageOf(taskWorkspaceId);
    if (!stamp || stamp.owner !== ownerWorkspaceId) return false;
    const origin = stamp.origin;
    if (!origin || origin.kind !== 'pane' || (!origin.paneId && !origin.surfaceId)) return false;
    return ports.send({
      ownerWorkspaceId,
      taskWorkspaceId,
      taskId,
      kind,
      seq,
      origin: {
        ...(origin.paneId ? { paneId: origin.paneId } : {}),
        ...(origin.surfaceId ? { surfaceId: origin.surfaceId } : {}),
      },
    });
  } catch (err) {
    console.warn(`[deck] fan-out caller notify failed: ${String(err)}`);
    return false;
  }
}

/** The renderer pointer the deck host installed (deck.handler.ts), for
 *  notices raised outside it: a task closed with tasks of its own open. */
let hostedSend: FanoutCallerPorts['send'] | null = null;

export function setFanoutCallerSend(send: FanoutCallerPorts['send'] | null): void {
  hostedSend = send;
}

/**
 * The tasks a closed task started that are still open (#3021): each is told,
 * up its lineage, to the nearest open workspace that can act on it. Only the
 * closed task's own tasks: the ones below them still have an open parent.
 */
export function notifyOrphanedTasks(
  closedTaskWorkspaceId: string,
  left: readonly { task: { id: string }; ownerWorkspaceId: string; taskWorkspaceId?: string }[],
  ports: Partial<FanoutCallerPorts> = {},
): number {
  const send = ports.send ?? hostedSend;
  if (!send) return 0;
  // The closed task's workspace may still be open while it goes: never told there.
  const isOpen = ports.isWorkspaceOpen ?? defaultIsWorkspaceOpen;
  const isWorkspaceOpen = (ws: string) => (ws === closedTaskWorkspaceId ? false : isOpen(ws));
  let told = 0;
  for (const child of left) {
    if (child.ownerWorkspaceId !== closedTaskWorkspaceId || !child.taskWorkspaceId) continue;
    if (notifyFanoutCaller(closedTaskWorkspaceId, child.taskWorkspaceId, child.task.id, 'tree.orphaned', Date.now(), { ...ports, send, isWorkspaceOpen })) told += 1;
  }
  return told;
}

/**
 * Whether a caller nudge for `taskId` addressed to `owner` is for a task that
 * is gone: no row, a final status, or an owner that is neither the row's own
 * nor (for a task two or more levels down) one of its recorded ancestors, the
 * workspace a nested task's event can be routed up to. Pure.
 */
export function fanoutCallerTaskClosed(row: Pick<LedgerEntry, 'ownerWorkspaceId' | 'status' | 'dispatch'> | null | undefined, owner: string): boolean {
  if (!row || row.status === 'cancelled' || row.status === 'completed') return true;
  if (row.ownerWorkspaceId === owner) return false;
  return !(row.dispatch?.ancestors ?? []).includes(owner);
}

/**
 * Where a nested task's event goes: up from its owner to the first workspace
 * that is open, or to the root (whose pane the renderer still checks, as for
 * a depth-1 task). The pane is the one the stamp below that workspace names:
 * the pane that started the branch the task is in. null when the open
 * workspaces are unknown, a hop's origin is not a pane, the stamp names
 * another owner, the walk loops or reaches another PC.
 */
function nearestLiveAncestor(
  ownerWorkspaceId: string,
  taskWorkspaceId: string,
  lineageOf: NonNullable<FanoutCallerPorts['lineageOf']>,
  isOpen: NonNullable<FanoutCallerPorts['isWorkspaceOpen']>,
): { workspaceId: string; origin: FanoutCallerEvent['origin'] } | null {
  let stamp = lineageOf(taskWorkspaceId);
  if (!stamp || stamp.owner !== ownerWorkspaceId) return null;
  const seen = new Set([taskWorkspaceId]);
  for (let hop = 0; hop <= MAX_FANOUT_DEPTH; hop++) {
    const ancestor: string = stamp.owner;
    if (ancestor.startsWith(REMOTE_SPAWN_LINEAGE_PREFIX) || seen.has(ancestor)) return null;
    seen.add(ancestor);
    const above = lineageOf(ancestor);
    if (!above) return withPane(ancestor, stamp.origin);
    const open = isOpen(ancestor);
    if (open === null) return null;
    if (open) return withPane(ancestor, stamp.origin);
    stamp = above;
  }
  return null;
}

function withPane(workspaceId: string, origin: FanoutOrigin | undefined): { workspaceId: string; origin: FanoutCallerEvent['origin'] } | null {
  const pane = paneOrigin(origin);
  return pane ? { workspaceId, origin: pane } : null;
}

/**
 * Tell the caller when a WORKER moves its own row to review_requested or
 * failed, or wmux moves it to input_required, while the owner has no brain.
 * A review_requested naming a PR whose checks are still running waits for
 * them (reviewNudgeHold.ts); holds of reports still waiting are rebuilt here
 * at start. Returns the unsubscribe.
 */
export function installFanoutCallerLedgerNotify(
  hasBrain: (ownerWorkspaceId: string) => boolean,
  notify: (ownerWorkspaceId: string, taskWorkspaceId: string, taskId: string, kind: string, seq: number) => void,
  instance?: TaskLedger,
  holds: ReviewNudgeHolds = reviewNudgeHolds,
): () => void {
  const ledger = instance ?? getTaskLedger();
  // The held review line, sent only while the row is still that report.
  const reviewLine = (entry: LedgerEntry) => (): void => {
    const row = ledger.get(entry.id);
    if (!row || row.status !== 'review_requested' || row.rev !== entry.rev || hasBrain(row.ownerWorkspaceId)) return;
    notify(entry.ownerWorkspaceId, entry.taskWorkspaceId, entry.id, 'ledger.review_requested', entry.rev);
  };
  // A report still waiting on its checks when wmux last stopped: its grade
  // is pending, so its line was never sent. Held again for the rest of the
  // wait, counted from when the grade was first seen pending.
  try {
    for (const row of ledger.list({ openOnly: true })) {
      if (row.status !== 'review_requested' || row.updatedBy.kind !== 'worker' || hasBrain(row.ownerWorkspaceId)) continue;
      const pending = Object.entries(row.prGrades ?? {}).filter(([url, g]) => g.grade === 'pending' && trustedPrHost(url, row));
      if (pending.length === 0) continue;
      holds.hold(row.id, row.rev, pending.map(([url]) => url), reviewLine(row), Math.min(...pending.map(([, g]) => g.at)));
    }
  } catch {
    // best effort: a hold not rebuilt only means its line is not sent
  }
  // A row of another PC's task that already waited and now waits on
  // something someone must act on: it stays input_required, so no transition
  // below sees it.
  const offQuestion = onRemoteWaitInPlace((entry) => {
    try {
      if (hasBrain(entry.ownerWorkspaceId)) return;
      notify(entry.ownerWorkspaceId, entry.taskWorkspaceId, entry.id, 'ledger.input_required', entry.rev);
    } catch {
      // best effort
    }
  });
  const offTransition = ledger.onTransition((t) => {
    // A worker's own failed / review_requested, or wmux itself moving the row
    // to input_required: the worker's agent never started (#1919) or sits on a
    // first-run screen. Either way nobody is working the task until someone
    // looks, and a worker that never started will never send a Stop.
    const byWorker = t.by.kind === 'worker' && (t.to === 'failed' || t.to === 'review_requested');
    // Only when someone has to act. A task on another PC moves here at every
    // turn end of its agent, and that turn's reply already reached the
    // caller's pane: that one is not told (a question on that PC's screen,
    // or an agent that stopped with no reply, is). The idle flag repeats the
    // "updated" the caller got at the worker's last stop.
    const r = t.entry.remote;
    const bySystem = t.by.kind === 'system' && t.to === 'input_required'
      && (isRemoteTask(t.entry)
        ? r?.waiting?.on === 'question' || !r?.a2aTaskId || t.entry.summary !== remoteReplyWaitText(r)
        : t.entry.summary !== WORKER_IDLE_SUMMARY);
    // A task another PC runs has no worker here: wmux moves its row as that
    // PC reports. Its failure is told; its report is not (it already reached
    // the caller's pane as the A2A reply), and neither is a request refused
    // while fanout_start ran (still `sent`: that call's reply said so).
    const remoteFailed = t.by.kind === 'system' && t.to === 'failed' && isRemoteTask(t.entry) && t.entry.remote?.state !== 'sent';
    if (!byWorker && !bySystem && !remoteFailed) return;
    try {
      if (hasBrain(t.entry.ownerWorkspaceId)) return;
      if (byWorker && t.to === 'review_requested'
        && holds.hold(t.entry.id, t.entry.rev, gradedPrUrls(t.entry, t.report), reviewLine(t.entry))) return;
      notify(t.entry.ownerWorkspaceId, t.entry.taskWorkspaceId, t.entry.id, `ledger.${t.to}`, t.entry.rev);
    } catch {
      // best effort
    }
  });
  return () => {
    offQuestion();
    offTransition();
  };
}

/** What a bot-origin task transition wakes, by the status it moved to. */
const BOT_TASK_WAKE: Readonly<Partial<Record<string, 'task.done' | 'task.failed' | 'task.input_required'>>> = {
  review_requested: 'task.done',
  failed: 'task.failed',
  cancelled: 'task.failed',
  input_required: 'task.input_required',
};

/** Tasks the owner stopped (factory/factoryStop.ts), newest last, bounded. */
const STOPPED_BY_OWNER_MAX = 1000;
const stoppedByOwner = new Set<string>();

/** Mark a task the owner is stopping, before its row moves to `cancelled`:
 *  that move wakes nobody (the owner asked for the stop; a bot woken by it
 *  would only start the work again). */
export function markStoppedByOwner(taskId: string): void {
  stoppedByOwner.delete(taskId);
  stoppedByOwner.add(taskId);
  while (stoppedByOwner.size > STOPPED_BY_OWNER_MAX) {
    const oldest = stoppedByOwner.values().next().value as string | undefined;
    if (oldest === undefined) break;
    stoppedByOwner.delete(oldest);
  }
}

/** Undo markStoppedByOwner for a task whose stop did not move its row. */
export function unmarkStoppedByOwner(taskId: string): void {
  stoppedByOwner.delete(taskId);
}

export interface BotFanoutWakePorts {
  /** The bot runtime's wake queue (wakeQueue.ts WakeSinkApi.enqueue). */
  enqueue: (input: {
    botId: string;
    workspaceId: string;
    reason: { kind: 'facts'; factIds: string[]; trigger: { kind: 'task.done' | 'task.failed' | 'task.input_required' } };
    priority: 1;
    /** The task's room thread (shared/room.ts taskThreadOf): the thread of
     *  the wake that started it, else `task:<taskId>`. */
    threadId: ThreadId;
  }) => unknown;
  /** The task's worker stopped working (for the bot's worker-hours). */
  onWorkerEnded?: (botId: string, taskId: string) => void;
  /** A transition whose wake another path sends (a bot verify task's report:
   *  the verify gate wakes the bot once the gate it runs is recorded). */
  wokenElsewhere?: (t: { entry: LedgerEntry; to: string }) => boolean;
  /** Whether the bot's wake queue already holds a wake for this fact id
   *  (any state but dropped). Default: the factory's wake queue. */
  wakeKnown?: (botId: string, factId: string) => boolean;
  now?: () => number;
}

function queueKnows(botId: string, factId: string): boolean {
  const q = getWakeQueue();
  if (!(q instanceof WakeQueue)) return false;
  return q.list({ botId }).some((i) => i.state !== 'dropped' && i.reason.kind === 'facts' && i.reason.factIds.includes(factId));
}

/** How far back, at install, a bot task's last move is woken again: a wake
 *  lost to an app exit between the move and the wake queue's write. The
 *  queue drops a wake it already holds (same task, status and rev). */
export const BOT_TASK_WAKE_RECOVER_MS = 3_600_000;

/**
 * A task a factory bot started reports to that bot through its wake queue,
 * never into a pane: the ledger row's `dispatch.origin` (written by main when
 * the task was registered) names the bot, and every move of the row to
 * review_requested, failed, cancelled or input_required queues one wake for
 * it. The wake names the task by a `task.<status>:<taskId>@<rev>` id; the bot reads
 * the row itself. It runs in the thread the task was started from (an issue
 * or PR thread stays one conversation), else the task's own thread.
 * Independent of whether the owner workspace has a brain.
 * Returns the unsubscribe.
 */
export function installBotFanoutWake(ports: BotFanoutWakePorts, instance?: TaskLedger): () => void {
  const ledger = instance ?? getTaskLedger();
  const wake = (t: { entry: LedgerEntry; to: string }, botId: string, recovering = false): void => {
    const trigger = BOT_TASK_WAKE[t.to];
    if (!trigger || ports.wokenElsewhere?.(t) === true) return;
    if (isTaskGateReport(t.entry, t.to)) return;
    if (t.to === 'cancelled' && stoppedByOwner.has(t.entry.id)) return;
    // The rev makes each transition its own wake: a task that asks for
    // input twice wakes its bot twice.
    const factId = `task.${t.to}:${t.entry.id}@${t.entry.rev}`;
    // A recovery never offers a wake the queue holds (not even as a
    // duplicate record, which would push older records out).
    if (recovering && (ports.wakeKnown ?? queueKnows)(botId, factId)) return;
    ports.enqueue({
      botId,
      workspaceId: t.entry.ownerWorkspaceId,
      reason: { kind: 'facts', factIds: [factId], trigger: { kind: trigger } },
      priority: 1,
      threadId: taskThreadOf(t.entry),
    });
  };
  // Recent moves whose wake may not have been written before the app exited.
  const since = (ports.now ?? Date.now)() - BOT_TASK_WAKE_RECOVER_MS;
  let rows: LedgerEntry[] = [];
  try {
    rows = ledger.list({});
  } catch {
    rows = [];
  }
  for (const entry of rows) {
    const origin = entry.dispatch?.origin;
    if (!origin || origin.kind !== 'bot' || !origin.botId || entry.updatedAt < since) continue;
    // The owner's stop wakes nobody (its in-memory mark is gone after a restart).
    if (entry.status === 'cancelled' && entry.summary === STOPPED_BY_OWNER && entry.updatedBy.kind === 'system') continue;
    try {
      wake({ entry, to: entry.status }, origin.botId, true);
    } catch (err) {
      console.warn(`[factory] could not wake bot ${origin.botId} for task ${entry.id}: ${String(err)}`);
    }
  }
  return ledger.onTransition((t) => {
    const origin = t.entry.dispatch?.origin;
    if (!origin || origin.kind !== 'bot' || !origin.botId) return;
    // Worker-hours accounting is best effort; its failure must not strand
    // the terminal task transition before the durable owner wake is queued.
    try {
      if (WORKER_ENDED.has(t.to)) ports.onWorkerEnded?.(origin.botId, t.entry.id);
    } catch (err) {
      console.warn(`[factory] could not account for bot ${origin.botId} worker ${t.entry.id}: ${String(err)}`);
    }
    try {
      wake(t, origin.botId);
    } catch (err) {
      console.warn(`[factory] could not wake bot ${origin.botId} for task ${t.entry.id}: ${String(err)}`);
    }
  });
}
