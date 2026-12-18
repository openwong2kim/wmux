// ─── Sidebar fan-out nesting (#1481) ─────────────────────────────────────────
//
// Pure: turns the (already ordered) workspace list into top-level rows with
// their fan-out tasks attached, plus the tasks whose owner no longer exists.
//
//   - A task whose owner is open renders indented under that owner.
//   - A detached task is an ordinary workspace again: top-level.
//   - A task whose owner is gone (or cannot be named) goes to the
//     "From closed workspace" group.
//   - Everything else is top-level, in the order it came in.
//
// Children keep the input order, so whatever sort the list is in applies
// inside a group too. A task that a task started nests under that task's row,
// at any depth (#3021); `taskChildren` holds those, while `top[].taskIds`
// stays the first level. A record that names its owners in a loop breaks the
// loop at the first task met, which stands alone. Inside an owner,
// `splitTasksByPane` then files each task under the pane that requested it
// (2026-09-27).

import type { AgentStatus } from '../../../shared/types';
import type { TaskLink } from '../../utils/fanoutProvenance';
import type { FanoutOrigin } from '../../../shared/fanoutOrigin';
import type { WorkTask } from '../../../shared/workTask';
import type { TranslationKey } from '../../i18n/locales/en';
import { ORPHAN_GROUP_KEY, closedPaneFoldKey, paneTaskFoldKey } from '../../utils/sidebarLayout';
import { getLeafPanes, getWorkspaceLeafPanes, getWorkspacePtyIds, type WorkspacePaneOwner } from '../../../shared/paneUtils';

export interface SidebarTreeNode {
  id: string;
  /** Task workspace ids nested under this row, in list order. */
  taskIds: string[];
}

export interface SidebarTree {
  top: SidebarTreeNode[];
  /** Tasks whose owner workspace no longer exists. */
  orphanTaskIds: string[];
  /** Every workspace id that is a (non-detached) fan-out task. */
  taskIds: ReadonlySet<string>;
  /** A task row's own tasks (#3021), in list order; only tasks that have
   *  some. Empty while every task's owner is a plain workspace. */
  taskChildren: ReadonlyMap<string, readonly string[]>;
}

export function buildSidebarTree(
  ordered: readonly { id: string }[],
  linkOf: (id: string) => TaskLink | null,
  /** Every open workspace id — NOT just the rows in view: a search filter
   *  that hides an owner must not make its tasks look orphaned. */
  liveIds: ReadonlySet<string> = new Set(ordered.map((w) => w.id)),
): SidebarTree {
  const live = liveIds;
  const links = new Map<string, TaskLink>();
  for (const w of ordered) {
    const link = linkOf(w.id);
    if (link && !link.detached) links.set(w.id, link);
  }
  const top: SidebarTreeNode[] = [];
  const byId = new Map<string, SidebarTreeNode>();
  const orphanTaskIds: string[] = [];
  const pending: { id: string; ownerId: string }[] = [];
  const orphanNodes = new Map<string, SidebarTreeNode>();

  for (const w of ordered) {
    const link = links.get(w.id);
    if (!link) {
      const node = { id: w.id, taskIds: [] };
      top.push(node);
      byId.set(w.id, node);
      continue;
    }
    if (!link.ownerId || !live.has(link.ownerId) || link.ownerId === w.id) {
      orphanTaskIds.push(w.id);
      // Its own tasks still hang under it, in the orphan group.
      orphanNodes.set(w.id, { id: w.id, taskIds: [] });
      continue;
    }
    pending.push({ id: w.id, ownerId: link.ownerId });
  }

  // Every task gets a node first, so a task can adopt its own tasks whatever
  // order the list is in.
  const ownerOfPending = new Map(pending.map((p) => [p.id, p.ownerId]));
  const taskNodes = new Map<string, SidebarTreeNode>();
  for (const { id } of pending) taskNodes.set(id, { id, taskIds: [] });
  const standAlone = new Set<string>();
  /** The row a task hangs under: where it was placed, or, not placed yet,
   *  its owner. Undefined above a stand-alone or top-level row. */
  const upFrom = (at: string): string | undefined => (standAlone.has(at) ? undefined : ownerOfPending.get(at));
  /** Whether hanging `id` under `ownerId` would close a loop of owners. */
  const loops = (id: string, ownerId: string): boolean => {
    const seen = new Set<string>([id]);
    let at: string | undefined = ownerId;
    while (at !== undefined) {
      if (seen.has(at)) return true;
      seen.add(at);
      at = upFrom(at);
    }
    return false;
  };
  for (const { id, ownerId } of pending) {
    const node = taskNodes.get(id) as SidebarTreeNode;
    const owner = byId.get(ownerId) ?? taskNodes.get(ownerId) ?? orphanNodes.get(ownerId);
    if (owner && !loops(id, ownerId)) {
      owner.taskIds.push(id);
    } else {
      // Owner filtered out of this view, or a loop of owners: stand alone.
      standAlone.add(id);
      top.push(node);
      byId.set(id, node);
    }
  }

  // Keep a stand-alone fallback row in list order rather than at the end.
  const position = new Map(ordered.map((w, i) => [w.id, i]));
  top.sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  const taskChildren = new Map<string, readonly string[]>();
  for (const nodes of [taskNodes, orphanNodes]) for (const [id, node] of nodes) if (node.taskIds.length > 0) taskChildren.set(id, node.taskIds);

  return { top, orphanTaskIds, taskIds: new Set(links.keys()), taskChildren };
}

/** Every task under `ids` at any depth (#3021), depth first, without `ids`
 *  themselves. Empty while no task has tasks of its own. */
export function descendantTaskIds(children: ReadonlyMap<string, readonly string[]>, ids: readonly string[]): string[] {
  if (children.size === 0) return [];
  const out: string[] = [];
  const seen = new Set(ids);
  const stack = [...ids].reverse();
  while (stack.length > 0) {
    const at = stack.pop() as string;
    const kids = children.get(at) ?? [];
    for (let i = kids.length - 1; i >= 0; i--) {
      const kid = kids[i];
      if (seen.has(kid)) continue;
      seen.add(kid);
      stack.push(kid);
    }
    if (!ids.includes(at)) out.push(at);
  }
  return out;
}

/** One pane of the owner workspace — visible or stashed — and every surface
 *  it holds. Tasks are matched on these stable ids, never the ptyId. */
export interface OwnerPane {
  paneId: string;
  surfaceIds: readonly string[];
}

export interface PaneTaskSplit {
  /** Pane id → the tasks that pane requested, in input order. */
  byPane: Map<string, string[]>;
  /** Tasks with no requesting pane left in the owner: the requesting surface
   *  closed, the GUI or the orchestrator asked, or the stamp predates
   *  origins. They render in one trailing group. */
  closedPane: string[];
}

/**
 * File an owner's tasks under the panes that requested them. An origin with a
 * surfaceId files under whichever of the owner's panes holds that surface now
 * (a stashed pane included); if none does, the requester is gone — even when
 * its old pane still shows other tabs (the rule `resolveTaskRequester` uses).
 * An origin recorded without a surfaceId files under its pane, if the owner
 * still holds it.
 */
export function splitTasksByPane(
  taskIds: readonly string[],
  originOf: (id: string) => FanoutOrigin | undefined,
  panes: readonly OwnerPane[],
): PaneTaskSplit {
  const paneOfSurface = new Map<string, string>();
  const paneIds = new Set<string>();
  for (const pane of panes) {
    paneIds.add(pane.paneId);
    for (const surfaceId of pane.surfaceIds) if (!paneOfSurface.has(surfaceId)) paneOfSurface.set(surfaceId, pane.paneId);
  }
  const byPane = new Map<string, string[]>();
  const closedPane: string[] = [];
  for (const id of taskIds) {
    const origin = originOf(id);
    let key: string | undefined;
    if (origin?.kind === 'pane') {
      if (origin.surfaceId) key = paneOfSurface.get(origin.surfaceId);
      else if (origin.paneId && paneIds.has(origin.paneId)) key = origin.paneId;
    }
    if (key === undefined) {
      closedPane.push(id);
      continue;
    }
    const list = byPane.get(key);
    if (list) list.push(id);
    else byPane.set(key, [id]);
  }
  return { byPane, closedPane };
}

function sameSplit(a: PaneTaskSplit, b: PaneTaskSplit): boolean {
  if (a.byPane.size !== b.byPane.size || !sameIds(a.closedPane, b.closedPane)) return false;
  for (const [paneId, ids] of a.byPane) {
    const other = b.byPane.get(paneId);
    if (!other || !sameIds(ids, other)) return false;
  }
  return true;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

const EMPTY_SPLIT: PaneTaskSplit = { byPane: new Map(), closedPane: [] };
const splitCache = new Map<string, { ws: unknown; origin: unknown; taskIds: readonly string[]; value: PaneTaskSplit }>();

/**
 * One owner's split, memoized per owner and shared by every consumer (the
 * owner row, its roster, its closed-pane group). It reads the owner's layout
 * and the origin stamps only — no roster projection — and keeps returning the
 * same object while no task changes group, so layout churn (a title, a cwd)
 * re-renders nothing.
 */
export function selectOwnerPaneTaskSplit(
  state: {
    workspaces: readonly { id: string; rootPane: unknown; stashedPanes?: unknown }[];
    fanoutOrigin?: Record<string, FanoutOrigin | undefined>;
  },
  ownerId: string,
  taskIds: readonly string[] | undefined,
): PaneTaskSplit {
  if (!taskIds || taskIds.length === 0) return EMPTY_SPLIT;
  const ws = state.workspaces.find((w) => w.id === ownerId);
  if (!ws) return EMPTY_SPLIT;
  const cached = splitCache.get(ownerId);
  if (cached && cached.ws === ws && cached.origin === state.fanoutOrigin && sameIds(cached.taskIds, taskIds)) return cached.value;
  const panes = getWorkspaceLeafPanes(ws as Parameters<typeof getWorkspaceLeafPanes>[0])
    .map((leaf) => ({ paneId: leaf.id, surfaceIds: leaf.surfaces.map((surface) => surface.id) }));
  const next = splitTasksByPane(taskIds, (id) => state.fanoutOrigin?.[id], panes);
  const value = cached && sameSplit(cached.value, next) ? cached.value : next;
  splitCache.set(ownerId, { ws, origin: state.fanoutOrigin, taskIds: [...taskIds], value });
  return value;
}

/** A task status that asks for the user (the rollup's "need you"). */
export function taskNeedsYou(status: AgentStatus): boolean {
  return status === 'waiting' || status === 'awaiting_input';
}

/**
 * The owner row's rollup: how many tasks, how many need you, how many are
 * ready to review (`readyOf` is the shared review-queue predicate, so this
 * count and Fleet's "Ready to review" section agree). Null at zero tasks —
 * the row shows nothing then (no dead gauges).
 */
export function taskRollup(
  taskIds: readonly string[],
  statusOf: (id: string) => AgentStatus,
  readyOf: (id: string) => boolean = () => false,
): { tasks: number; needYou: number; toReview: number } | null {
  if (taskIds.length === 0) return null;
  let needYou = 0;
  let toReview = 0;
  for (const id of taskIds) {
    if (taskNeedsYou(statusOf(id))) needYou += 1;
    if (readyOf(id)) toReview += 1;
  }
  return { tasks: taskIds.length, needYou, toReview };
}

/**
 * Whether a task group is open. The user's own toggle wins; otherwise a group
 * is open while its owner is the active workspace or one of its tasks needs
 * you, and closed the rest of the time.
 */
export function isTaskGroupExpanded(args: {
  remembered: boolean | undefined;
  ownerActive: boolean;
  anyNeedsYou: boolean;
  /** One of the group's own tasks is the active workspace: always open, or
   *  the row you are working in would vanish from the list. */
  childActive?: boolean;
}): boolean {
  if (args.childActive) return true;
  if (args.remembered !== undefined) return args.remembered;
  return args.ownerActive || args.anyNeedsYou;
}

/**
 * #1481 review — a task is finished only when EVERY agent pane in it reports
 * `complete`, decided per pane (never from the workspace roll-up, where
 * `complete` outranks `running`). `idle` does not count — a booting, never
 * started or hook-less quiet agent looks idle. A task with no agent pane at
 * all is not finished either: there is nothing that said it was done. A
 * closed ledger record does not make a still-running task finished.
 */
export function paneRowsFinished(rows: readonly { status: AgentStatus }[]): boolean {
  return rows.length > 0 && rows.every((row) => row.status === 'complete');
}

/** One agent row as the finished rules read it (a roster row fits). */
export interface TaskPaneRow {
  status: AgentStatus;
  ptyId?: string;
  subagents?: number;
}

/** The store fields the closed-task rule reads. Optional maps read as empty. */
export interface TaskRestState {
  workspaces: readonly ({ id: string } & Partial<WorkspacePaneOwner>)[];
  missionByPaneGroup: Record<string, WorkTask | undefined>;
  /** Task workspaces whose ledger row ended (workTaskSlice taskLedgerEnded). */
  taskLedgerEnded?: Record<string, true | undefined>;
  surfaceTurnEndAt?: Record<string, number>;
  surfaceTurnOpenAt?: Record<string, number>;
  agentAliveByPtyId?: Record<string, boolean>;
  commandRunningByPtyId?: Record<string, boolean>;
  surfaceAgent?: Record<string, { name?: string } | undefined>;
}

/** A row whose agent has positively ended its turn and has not started
 *  another: a turn-end status, a turn-end stamp with no open turn, or an
 *  agent known gone. `idle` alone is not one: a working agent without the
 *  turn-start hook reads idle too. */
function rowAtRest(state: TaskRestState, row: TaskPaneRow): boolean {
  if (row.status === 'running' || row.status === 'awaiting_input') return false;
  if ((row.subagents ?? 0) > 0) return false;
  if (row.status === 'complete' || row.status === 'waiting' || row.status === 'error') return true;
  if (!row.ptyId) return false;
  if (state.agentAliveByPtyId?.[row.ptyId] === false) return true;
  return state.surfaceTurnEndAt?.[row.ptyId] !== undefined && state.surfaceTurnOpenAt?.[row.ptyId] === undefined;
}

/**
 * Nothing in a task's workspace still works: at least one agent row, every row
 * at rest (rowAtRest), no agent in a stashed pane's other tabs (the roster
 * shows a stashed pane by one tab, so their status is unseen), and no other
 * pane running a command (OSC 133). Says nothing about the task record.
 */
export function taskWorkAtRest(state: TaskRestState, taskWorkspaceId: string, rows: readonly TaskPaneRow[]): boolean {
  if (rows.length === 0 || !rows.every((row) => rowAtRest(state, row))) return false;
  const ws = state.workspaces.find((w) => w.id === taskWorkspaceId);
  if (!ws?.rootPane) return true;
  const rowPtys = new Set(rows.map((r) => r.ptyId));
  const unseenAgent = (ws.stashedPanes ?? []).some((entry) => !!entry?.pane && getLeafPanes(entry.pane).some((leaf) => leaf.surfaces.some((s) =>
    !!s.ptyId && !rowPtys.has(s.ptyId) && !!state.surfaceAgent?.[s.ptyId]?.name && state.agentAliveByPtyId?.[s.ptyId] !== false)));
  if (unseenAgent) return false;
  // The task's own agents are the commands their shells run; ending them is
  // what the close is for. Anything else running is work of its own.
  const agents = new Set(rows.filter((r) => r.ptyId && state.agentAliveByPtyId?.[r.ptyId] !== false).map((r) => r.ptyId));
  const ptyIds = getWorkspacePtyIds({ rootPane: ws.rootPane, stashedPanes: ws.stashedPanes });
  return !ptyIds.some((ptyId) => !agents.has(ptyId) && state.commandRunningByPtyId?.[ptyId] === true);
}

/**
 * A task is finished when every agent pane in it is `complete`
 * (paneRowsFinished), or when it ended and its work is at rest
 * (taskWorkAtRest). Ended: its WorkTask was closed (channel_mission_close, a
 * close from anywhere), or its ledger row ended (completed, failed or
 * cancelled — a stop included) while the record stays open. Never a detach:
 * a detached task runs on, though its ledger row reads cancelled. A worker
 * idling at its prompt after its task ended reads `waiting` or `idle`, never
 * `complete`, so the first rule alone never counted it. Still decided per
 * pane, never from the workspace roll-up.
 */
export function taskFinished(state: TaskRestState, taskWorkspaceId: string, rows: readonly TaskPaneRow[]): boolean {
  if (paneRowsFinished(rows)) return true;
  const mission = state.missionByPaneGroup[taskWorkspaceId];
  if (!mission || mission.detachedAt !== undefined) return false;
  if (mission.status !== 'closed' && !state.taskLedgerEnded?.[taskWorkspaceId]) return false;
  return taskWorkAtRest(state, taskWorkspaceId, rows);
}

export type CloseSkipReason = 'gone' | 'no-record' | 'detached' | 'moved' | 'not-finished';

/** Why a task was kept instead of closed — shared by the sidebar's
 *  close-finished action and Fleet's review rows. */
export const CLOSE_SKIP_KEY: Record<CloseSkipReason, TranslationKey> = {
  gone: 'sidebar.tasks.skipGone',
  'no-record': 'sidebar.tasks.noRecord',
  detached: 'sidebar.tasks.skipDetached',
  moved: 'sidebar.tasks.skipMoved',
  'not-finished': 'sidebar.tasks.skipNotFinished',
};

/**
 * Re-check one task right before it is closed, against the CURRENT store:
 * it still exists, still has a task record, is not detached, still belongs
 * to the group it was listed under, and it is finished (taskFinished — a
 * turn started since the list was drawn keeps it).
 */
export function revalidateTaskForClose(
  state: TaskRestState,
  taskWorkspaceId: string,
  groupKey: string,
  paneRows: (workspaceId: string) => readonly TaskPaneRow[],
): { ok: true; mission: WorkTask } | { ok: false; reason: CloseSkipReason } {
  const live = new Set(state.workspaces.map((w) => w.id));
  if (!live.has(taskWorkspaceId)) return { ok: false, reason: 'gone' };
  const mission = state.missionByPaneGroup[taskWorkspaceId];
  if (!mission) return { ok: false, reason: 'no-record' };
  if (mission.detachedAt !== undefined) return { ok: false, reason: 'detached' };
  const owner = mission.owner?.verifiedWorkspaceId ?? '';
  const belongs = groupKey === ORPHAN_GROUP_KEY ? !live.has(owner) : owner === groupKey;
  if (!belongs) return { ok: false, reason: 'moved' };
  if (!taskFinished(state, taskWorkspaceId, paneRows(taskWorkspaceId))) return { ok: false, reason: 'not-finished' };
  return { ok: true, mission };
}

/** Settle within `ms` or reject with a timeout — a hung close must not hold the menu. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)}s`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

export { ORPHAN_GROUP_KEY, closedPaneFoldKey, paneTaskFoldKey };
