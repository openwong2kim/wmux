// ─── The task a nested task's work lands on (#3021) ──────────────────────────
//
// A task that another fan-out task started hands its work to that task: the
// agent's task.adopt merges it onto the parent task's branch, and the diff
// panel applies picked hunks there. Both ask the same question here: which
// worktree and branch is the parent's, may anything land on it right now, and
// what scope and base does the child carry. Nothing here writes.

import * as fs from 'node:fs';
import type { FleetSnapshot } from '../../shared/workspaceMirror';
import type { LedgerEntry } from '../../shared/ledger';
import { REMOTE_SPAWN_LINEAGE_PREFIX } from '../../shared/a2aSpawn';
import { DEFAULT_MAX_SNAPSHOT_AGE_MS, isOutstandingWorkerPane } from '../deck/stopGate';
import { getFanOutGuards } from './fanoutGuards';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { getWorkspaceMirror } from '../workspace/WorkspaceMirror';
import { effectiveFanoutDepth } from './fanoutWorkerPolicy';

type Row = Pick<LedgerEntry, 'id' | 'taskWorkspaceId' | 'ownerWorkspaceId' | 'dispatch'>;

/** A task as the daemon lists it for its owner (task.mission.list). */
export interface ListedTask {
  id: string;
  title: string;
  status: 'open' | 'closed';
  branch?: string;
  worktreePath?: string;
  detachedAt?: number;
}

/** What the lookup reads. Every port but `listTasks` has a hosted default. */
export interface NestedParentPorts {
  /** Whether tasks may nest at all. Default: the effective depth is above 1;
   *  until then nothing is read and every caller keeps today's behaviour. */
  enabled: () => boolean;
  /** The workspace that started this workspace, or null for one no task
   *  started. Throws when the lineage cannot be read. */
  ownerOf: (workspaceId: string) => string | null;
  /** A task workspace's stored write scope ([] = unrestricted), or null when
   *  it has no lineage stamp to read it from. */
  scopeOf: (workspaceId: string) => readonly string[] | null;
  /** The ledger row of a task id. */
  rowOf: (taskId: string) => Row | null;
  /** The ledger row whose task runs in this workspace. */
  rowOfWorkspace: (workspaceId: string) => Row | null;
  /** The workspace's panes and their agents' state, as last pushed. */
  fleet: (workspaceId: string) => FleetSnapshot | null;
}

export const defaultNestedParentPorts: NestedParentPorts = {
  enabled: () => effectiveFanoutDepth() > 1,
  ownerOf: (ws) => getFanOutGuards().fanoutOwnerOf(ws),
  scopeOf: (ws) => {
    const fields = getFanOutGuards().lineageFieldsOf(ws);
    return fields ? fields.files ?? [] : null;
  },
  rowOf: (id) => getTaskLedger().get(id),
  rowOfWorkspace: (ws) => getTaskLedger().list({}).find((e) => e.taskWorkspaceId === ws) ?? null,
  fleet: (ws) => getWorkspaceMirror().getFleetSnapshot(ws),
};

export interface NestedParent {
  /** The parent task's own task id and title. */
  parentTaskId: string;
  parentTitle: string;
  parentWorktreePath: string;
  parentBranch: string;
  /** The child's recorded base (its ledger row), when it has one. */
  baseOid?: string;
  /** The child's stored write scope ([] = unrestricted). */
  scope: readonly string[];
  /** Read the parent workspace's panes again: a reason to stop, or null. */
  busyNow: () => string | null;
}

export type NestedParentRefusal = { code: string; message: string };

export interface NestedParentQuery {
  /** The workspace the work would land in: the parent task's workspace. */
  parentWorkspaceId: string;
  /** The child task whose work it is. */
  childTaskId: string;
  /** A pane not counted as busy (the agent asking for the adopt). */
  excludePtyId?: string;
  /** What the refusals call the action ("adopt", "apply"). */
  action: string;
  /** Only find the parent (a diff read): no pane, record or scope checks. */
  readOnly?: boolean;
  /** The parent workspace's owner's tasks, as the daemon lists them. */
  listTasks: (ownerWorkspaceId: string) => Promise<{ tasks: ListedTask[] } | NestedParentRefusal>;
  fileExists?: (p: string) => boolean;
}

/**
 * The parent task a nested task's work lands on, a refusal saying why nothing
 * may land now, or null when `parentWorkspaceId` is not itself a fan-out task
 * here (or tasks may not nest yet): the caller then does what it always did.
 */
export async function resolveNestedParent(
  ports: NestedParentPorts,
  q: NestedParentQuery,
): Promise<NestedParent | NestedParentRefusal | null> {
  if (!ports.enabled()) return null;
  let parentOwner: string | null;
  try {
    parentOwner = ports.ownerOf(q.parentWorkspaceId);
  } catch (err) {
    return { code: 'FAILED_PRECONDITION', message: `the fan-out lineage could not be read, so it is not known whether this workspace is itself a fan-out task (${(err as Error).message})` };
  }
  // A workspace another PC started is not a task of this one: it has no
  // task branch here.
  if (parentOwner === null || parentOwner.startsWith(REMOTE_SPAWN_LINEAGE_PREFIX)) return null;

  const parentRow = ports.rowOfWorkspace(q.parentWorkspaceId);
  if (!parentRow) {
    return { code: 'FAILED_PRECONDITION', message: `the task that started this one has no task record, so there is no branch to ${q.action} onto` };
  }
  const listed = await q.listTasks(parentRow.ownerWorkspaceId);
  if (!('tasks' in listed)) return listed;
  const parent = listed.tasks.find((t) => t.id === parentRow.id);
  const exists = q.fileExists ?? fs.existsSync;
  if (!parent || parent.status !== 'open' || parent.detachedAt !== undefined || !parent.worktreePath || !parent.branch || !exists(parent.worktreePath)) {
    return { code: 'FAILED_PRECONDITION', message: `the task that started this one is closed or its worktree is missing, so there is no branch to ${q.action} onto` };
  }

  // Mid-turn: another agent pane of the parent's workspace is still working.
  const paneRefusal = (): NestedParentRefusal | null => {
    const snap = ports.fleet(q.parentWorkspaceId);
    if (!snap || Date.now() - snap.ts > DEFAULT_MAX_SNAPSHOT_AGE_MS) {
      return { code: 'UNAVAILABLE', message: 'it could not be read which panes of the workspace this would land in are busy right now, so landing under work in progress cannot be ruled out; try again in a moment' };
    }
    const busy = snap.panes.filter((p) => p.ptyId !== q.excludePtyId && isOutstandingWorkerPane(p));
    return busy.length > 0
      ? { code: 'FAILED_PRECONDITION', message: `an agent in the workspace this would land in (${busy.map((p) => p.agentName ?? p.ptyId).join(', ')}) is in the middle of a turn on that branch: wait until it finishes, then ${q.action} again` }
      : null;
  };
  const located = {
    parentTaskId: parent.id,
    parentTitle: parent.title,
    parentWorktreePath: parent.worktreePath,
    parentBranch: parent.branch,
    busyNow: () => paneRefusal()?.message ?? null,
  };
  if (q.readOnly) return { ...located, scope: [] };
  const busy = paneRefusal();
  if (busy) return busy;

  // The child's record carries its base and names the workspace its scope is
  // stored for; without it the scope cannot be checked, so nothing lands.
  const childRow = ports.rowOf(q.childTaskId);
  if (!childRow) {
    return { code: 'FAILED_PRECONDITION', message: `task '${q.childTaskId}' has no task record, so the scope it was started with cannot be checked; nothing was done` };
  }
  let scope: readonly string[] | null;
  try {
    scope = ports.scopeOf(childRow.taskWorkspaceId);
  } catch (err) {
    return { code: 'FAILED_PRECONDITION', message: `this task's stored scope could not be read (${(err as Error).message})` };
  }
  // No stamp is not "no scope": the record is gone, so nothing lands.
  if (scope === null) {
    return { code: 'FAILED_PRECONDITION', message: `task '${q.childTaskId}' has no fan-out record left to read the scope it was started with from, so it cannot be checked; nothing was done` };
  }
  const baseOid = childRow.dispatch?.baseOid;
  return { ...located, ...(baseOid ? { baseOid } : {}), scope };
}
