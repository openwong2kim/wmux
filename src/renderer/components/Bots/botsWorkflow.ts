// ─── A bot's saved workflow, as one card in its conversation (pure) ──────
//
// A workflow (shared/botWorkflow.ts) is a bot's plan of up to eight code
// steps, one worker each; a step's verified result (a passing system gate
// on a commit, or a merged pull request) lets the next one start. The owner
// reads it as one card in the conversation it was saved from, at the time
// it was saved: its state, the step it is on, why it stopped in plain
// words, and the last verified result (which step, what was verified, and
// when). Cancel (the owner IPC) stops the steps not yet started; a step
// already running keeps its worker. This module derives the card's view and
// places it; BotsWorkflowCard.tsx draws it.
import { WORKFLOW_BLOCK, workflowTaskBlocked, type WorkflowView } from '../../../shared/botWorkflow';
import type { ThreadId } from '../../../shared/room';
import { threadKey } from '../../../shared/botsWork';
import { dayKey, type TimelineItem } from './botsTimeline';

export type WorkflowState = 'running' | 'blocked' | 'cancelled' | 'done';

/** Why a workflow stopped. `step` is 1-based. */
export type WorkflowReason =
  /** The owner's Cancel. `started`: the step was handed to fan-out (a
   *  worker may have started); `running`: its task existed, so its worker
   *  had started. The cancel stops neither; the card says so, not that the
   *  worker still runs (a blocked workflow no longer follows its task). */
  | { kind: 'cancelled'; step: number; started: boolean; running: boolean }
  /** The owner stopped the bot (its workers with it). */
  | { kind: 'stopped' }
  | { kind: 'taskFailed' | 'taskCancelled' | 'taskUnverified' | 'unknownDispatch' | 'multipleTasks' | 'bindingChanged'; step: number }
  /** A reason main words itself (a worker that could not start). */
  | { kind: 'other'; step: number; text: string };

export interface WorkflowLastVerified {
  step: number;
  title: string;
  headSha?: string;
  mergedPr?: number;
  summary: string;
  /** Absent on a result recorded before the time was kept. */
  at?: number;
}

export interface WorkflowCardView {
  state: WorkflowState;
  /** The step it is on (1-based); the last one when done. */
  step: number;
  total: number;
  reason: WorkflowReason | null;
  /** Cancelled by the owner while already blocked: `reason` is that block. */
  cancelledWhileBlocked: boolean;
  last: WorkflowLastVerified | null;
  /** Running or blocked, and not stopped by the owner. */
  canCancel: boolean;
}

const TASK_BLOCKS = [['failed', 'taskFailed'], ['cancelled', 'taskCancelled'], ['completed', 'taskUnverified']] as const;

function reasonOf(w: WorkflowView): WorkflowReason | null {
  const index = w.steps.findIndex((s) => s.state === 'blocked');
  if (index < 0) return null;
  const s = w.steps[index];
  const step = index + 1;
  const text = s.error ?? w.blockedReason ?? '';
  if (text === WORKFLOW_BLOCK.cancelled) return { kind: 'cancelled', step, started: s.dispatchKey !== undefined, running: s.taskId !== undefined };
  if (text === WORKFLOW_BLOCK.stopped) return { kind: 'stopped' };
  if (text === WORKFLOW_BLOCK.unknownDispatch) return { kind: 'unknownDispatch', step };
  if (text === WORKFLOW_BLOCK.multipleTasks) return { kind: 'multipleTasks', step };
  if (text === WORKFLOW_BLOCK.bindingChanged) return { kind: 'bindingChanged', step };
  if (s.taskId) {
    for (const [status, kind] of TASK_BLOCKS) if (text === workflowTaskBlocked(s.taskId, status)) return { kind, step };
  }
  return { kind: 'other', step, text };
}

function lastVerifiedOf(w: WorkflowView): WorkflowLastVerified | null {
  for (let i = w.steps.length - 1; i >= 0; i--) {
    const r = w.steps[i].result;
    if (!r) continue;
    return {
      step: i + 1, title: w.steps[i].title, summary: r.summary,
      ...(r.headSha ? { headSha: r.headSha } : {}),
      ...(r.mergedPr !== undefined ? { mergedPr: r.mergedPr } : {}),
      ...(r.at !== undefined ? { at: r.at } : {}),
    };
  }
  return null;
}

export function workflowCardView(w: WorkflowView): WorkflowCardView {
  const state: WorkflowState = w.state === 'completed' ? 'done' : w.stoppedByOwner ? 'cancelled' : w.state === 'blocked' ? 'blocked' : 'running';
  const open = w.steps.findIndex((s) => s.state !== 'completed');
  const reason = reasonOf(w);
  return {
    state,
    step: open < 0 ? w.steps.length : open + 1,
    total: w.steps.length,
    reason,
    cancelledWhileBlocked: state === 'cancelled' && reason !== null && reason.kind !== 'cancelled' && reason.kind !== 'stopped',
    last: lastVerifiedOf(w),
    canCancel: state === 'running' || state === 'blocked',
  };
}

/** The workflows a conversation shows, oldest first (each was read for its
 *  own bot and workspace): a group's, saved in its thread or a thread whose
 *  cards it shows (`shown`: threadKey); a 1:1's, saved anywhere but a
 *  group's own thread — its 1:1, General, or a work or task thread. */
export function conversationWorkflows(workflows: readonly WorkflowView[], conversation: { kind: 'bot' } | { kind: 'room'; threadId: ThreadId }, shown: ReadonlySet<string> = new Set()): WorkflowView[] {
  return workflows
    .filter((w) => (conversation.kind === 'bot'
      ? !w.threadId.startsWith('group:')
      : w.threadId === conversation.threadId || shown.has(threadKey(w.workspaceId, w.threadId))))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** How many of these workflows were saved after the chat opened and are not
 *  counted yet; it counts them (`counted` keeps their ids). The "N new" pill
 *  adds them as it adds new cards; those read in when the chat opens are
 *  not new. */
export function countNewWorkflows(workflows: readonly WorkflowView[], counted: Set<string>, openedAt: number): number {
  let added = 0;
  for (const w of workflows) {
    if (counted.has(w.id)) continue;
    counted.add(w.id);
    if (w.createdAt > openedAt) added++;
  }
  return added;
}

export type WorkflowTimelineItem = TimelineItem | { kind: 'workflow'; key: string; workflow: WorkflowView; at: number };

/** A card the chat places by its own time, outside the room's cards (a
 *  workflow's, a work item's). */
export interface TimedCard { kind: string; key: string; at: number }

function itemAt(item: TimelineItem | TimedCard): number | null {
  switch (item.kind) {
    case 'new': return null;
    case 'system': return (item as Extract<TimelineItem, { kind: 'system' }>).cards[0]?.at ?? null;
    case 'message': return (item as Extract<TimelineItem, { kind: 'message' }>).card.at;
    default: return (item as { at: number }).at;
  }
}

function continuesRun(item: TimelineItem | TimedCard): boolean {
  return (item.kind === 'message' || item.kind === 'work') && (item as { continuation?: boolean }).continuation === true;
}

/** The timeline with each card at its time: after the last item at or
 *  before then, and never inside a run of bubbles. A card on another day
 *  than the item before it brings its own date separator (and takes the
 *  place of a same-day one right after it). Pure. */
export function placeByTime<C extends TimedCard>(items: readonly (TimelineItem | C)[], cards: readonly C[]): Array<TimelineItem | C> {
  const out: Array<TimelineItem | C> = [...items];
  for (const card of [...cards].sort((a, b) => a.at - b.at)) {
    let at = 0;
    for (let i = 0; i < out.length; i++) {
      const time = itemAt(out[i]);
      if (time !== null && time <= card.at) at = i + 1;
    }
    while (at < out.length && continuesRun(out[at])) at++;
    let before: number | null = null;
    for (let i = at - 1; i >= 0 && before === null; i--) before = itemAt(out[i]);
    const day = dayKey(card.at);
    if (before !== null && dayKey(before) === day) {
      out.splice(at, 0, card);
      continue;
    }
    const next = out[at];
    const sameDayNext = next?.kind === 'day' && dayKey((next as { at: number }).at) === day;
    out.splice(at, sameDayNext ? 1 : 0, { kind: 'day', key: `day:${card.key}`, at: card.at }, card);
  }
  return out;
}

/** The timeline with each workflow's card at the time it was saved
 *  (placeByTime). */
export function withWorkflows(items: readonly TimelineItem[], workflows: readonly WorkflowView[]): WorkflowTimelineItem[] {
  return placeByTime(items, workflows.map((workflow) => ({ kind: 'workflow' as const, key: `workflow:${workflow.id}`, workflow, at: workflow.createdAt })));
}
