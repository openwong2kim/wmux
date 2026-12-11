// The task supervisor (#3068): at most one workspace a person picks in
// Settings, which may list and cancel other workspaces' A2A tasks.
//
// Main holds the grant in memory and is its only writer (Settings, over IPC).
// It pushes every change to the daemon with `A2A_SUPERVISOR_RPC.set`, which
// the daemon accepts from the app's own connection only and holds in memory
// only. The grant is never read from disk after main has booted.

import { validateMessage, type Task } from './types';

/** The grant in force, or null (the default: no supervisor). */
export type TaskSupervisorGrant = { workspaceId: string; epoch: number } | null;

/** Who a supervisor cancel was made by, projected onto `TaskStatus.actedBy`. */
export interface A2aTaskActedBy {
  workspaceId: string;
  /** The supervisor's reason (`evidence.summary`), quoted to the task's parties. */
  reason: string;
}

/** The marker the daemon itself writes on a supervisor cancel (`A2aTaskCancelPayload.supervisor`). */
export interface A2aTaskSupervisorMarker {
  workspaceId: string;
  paneId: string;
  reason: string;
  grantEpoch: number;
}

/** Daemon RPCs and events of the task supervisor. Answered for the app's own connection only. */
export const A2A_SUPERVISOR_RPC = Object.freeze({
  /** `{ grant: TaskSupervisorGrant }` → `A2aSupervisorSetResult`. */
  set: 'a2a.supervisor.set',
});

export const A2A_SUPERVISOR_EVENT = Object.freeze({
  /** `A2aSupervisorCommittedEvent`: a supervisor cancel was appended to the task log. */
  committed: 'a2a.supervisor.committed',
});

export type A2aSupervisorSetResult = { ok: true } | { ok: false; error: string };

export interface A2aSupervisorCommittedEvent {
  /** Minted by main once per RPC; ties every commit of one call together. */
  rpcId: string;
  taskId: string;
  /** The receiving workspace of the task. */
  workspaceId: string;
  /** The task as committed, for main's caches (sent to the app's connection only). */
  task: Task;
}

/** What Settings' SET resolves to. `persisted: false`: in force until the app quits. */
export type TaskSupervisorSetResult =
  | { ok: true; grant: TaskSupervisorGrant; persisted: boolean }
  | { ok: false; grant: null; error: string };

/**
 * One supervisor call's record as the Inbox lists it: who canceled, why, and
 * how many tasks in which workspaces. Names are main's, taken when the call
 * ended. `reason` is the supervisor's own words: untrusted, shown as plain text.
 */
export interface TaskSupervisorInboxRecord {
  /** The call's rpcId and a sequence number: a late commit of one call is a row of its own. */
  id: string;
  supervisorWorkspaceId: string;
  supervisorName: string;
  reason: string;
  count: number;
  byWorkspace: Array<{ workspaceId: string; workspaceName: string; count: number }>;
  at: number;
  read: boolean;
}

export type TaskSupervisorInboxMarkOp = 'read' | 'unread' | 'archive';

/** The daemon's refusal once the stamped grant is no longer the one it holds; a bulk cancel stops on it. */
export const TASK_SUPERVISOR_REVOKED = 'the task supervisor permission was removed';

export const TASK_SUPERVISOR_WORKSPACE_ID_MAX = 256;
export const TASK_SUPERVISOR_REASON_MAX = 500;

/** A workspace id the grant may name: a non-empty string with no control characters. */
/** A supervisor's cancel reason: trimmed, 1..TASK_SUPERVISOR_REASON_MAX characters, no control characters but newlines and tabs. */
export function parseTaskSupervisorReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let reason: string;
  try {
    reason = validateMessage(value, TASK_SUPERVISOR_REASON_MAX);
  } catch {
    return undefined;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(reason)) return undefined;
  return reason;
}

export function isTaskSupervisorWorkspaceId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= TASK_SUPERVISOR_WORKSPACE_ID_MAX
    && value.trim() === value
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f\u007f]/.test(value);
}

/** The grant `value` describes, or undefined when it is not one (null is a grant: none). */
export function parseTaskSupervisorGrant(value: unknown): TaskSupervisorGrant | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (!isTaskSupervisorWorkspaceId(v.workspaceId)) return undefined;
  if (typeof v.epoch !== 'number' || !Number.isSafeInteger(v.epoch) || v.epoch < 0) return undefined;
  return { workspaceId: v.workspaceId, epoch: v.epoch };
}
