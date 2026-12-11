// The task supervisor's side of a2a.task.query and a2a.task.cancel
// (`asSupervisor: true`, shared/a2aTaskSupervisor.ts). Main verifies the
// calling pane, checks its own grant and stamps that grant's epoch; that is
// where the authority is decided. These take the call from the app's own
// connection only, and the task service refuses it unless the grant this
// daemon holds has the same workspace and epoch: a stale or revoked stamp is
// refused. The check only refuses. A client classified as the app that holds
// the daemon token can set the daemon's copy and send a matching stamp; the
// token is the boundary there.

import { isTaskState, type Task } from '../../shared/types';
import {
  A2A_SUPERVISOR_EVENT,
  isTaskSupervisorWorkspaceId,
  parseTaskSupervisorReason,
  TASK_SUPERVISOR_REASON_MAX,
  type A2aSupervisorCommittedEvent,
} from '../../shared/a2aTaskSupervisor';
import type { A2aSupervisorWireRow } from '../../shared/a2aSupervisorRow';
import type { A2aTaskService, CancelOk, OpErr } from './A2aTaskService';

/** Most workspaces one supervisor query names. */
export const SUPERVISOR_QUERY_WORKSPACES_MAX = 100;
const RPC_ID_MAX = 128;

export interface SupervisorTaskRpcDeps {
  service: Pick<A2aTaskService, 'cancelTask' | 'querySupervisorTasks'>;
  /** Whether the calling client is the app's own connection (a classification, not authority). */
  firstParty: boolean;
  /** Push an event to the calling client only. */
  sendToCaller(event: { type: string; sessionId: string; data: unknown }): void;
}

export function isSupervisorCall(p: Record<string, unknown>): boolean {
  return p.asSupervisor === true;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The caller fields every supervisor call carries, or a refusal. */
function callerOf(method: string, p: Record<string, unknown>, firstParty: boolean): { workspaceId: string; paneId: string; grantEpoch: number } | OpErr {
  if (!firstParty) return { ok: false, error: `${method}: as the task supervisor, answered for the app only` };
  const workspaceId = text(p.workspaceId);
  const paneId = text(p.callerPaneId);
  const grantEpoch = p.grantEpoch;
  if (!isTaskSupervisorWorkspaceId(workspaceId) || !paneId) {
    return { ok: false, error: `${method}: workspaceId and callerPaneId are required` };
  }
  if (typeof grantEpoch !== 'number' || !Number.isSafeInteger(grantEpoch) || grantEpoch < 0) {
    return { ok: false, error: `${method}: grantEpoch is required` };
  }
  return { workspaceId, paneId, grantEpoch };
}

export async function supervisorCancel(p: Record<string, unknown>, deps: SupervisorTaskRpcDeps): Promise<CancelOk | OpErr> {
  const caller = callerOf('a2a.task.cancel', p, deps.firstParty);
  if ('ok' in caller) return caller;
  const taskId = text(p.taskId);
  if (!taskId) return { ok: false, error: 'a2a.task.cancel: taskId is required' };
  const reason = parseTaskSupervisorReason(p.reason);
  if (reason === undefined) return { ok: false, error: `a2a.task.cancel: a reason of 1-${TASK_SUPERVISOR_REASON_MAX} characters is required` };
  const rpcId = text(p.rpcId);
  if (!rpcId || rpcId.length > RPC_ID_MAX) return { ok: false, error: 'a2a.task.cancel: rpcId is required' };
  return deps.service.cancelTask({
    taskId,
    callerWorkspaceId: caller.workspaceId,
    callerPaneId: caller.paneId,
    ...(p.dryRun === true ? { dryRun: true } : {}),
    supervisor: {
      reason,
      grantEpoch: caller.grantEpoch,
      onCommitted: (task: Task) => {
        const data: A2aSupervisorCommittedEvent = { rpcId, taskId: task.id, workspaceId: task.metadata.to.workspaceId, task };
        deps.sendToCaller({ type: A2A_SUPERVISOR_EVENT.committed, sessionId: '', data });
      },
    },
  });
}

export function supervisorQuery(
  p: Record<string, unknown>,
  deps: Pick<SupervisorTaskRpcDeps, 'service' | 'firstParty'>,
): { ok: true; supervisorRows: A2aSupervisorWireRow[] } | OpErr {
  const caller = callerOf('a2a.task.query', p, deps.firstParty);
  if ('ok' in caller) return caller;
  let workspaceIds: string[] | undefined;
  if (p.workspaceIds !== undefined) {
    if (!Array.isArray(p.workspaceIds) || p.workspaceIds.length > SUPERVISOR_QUERY_WORKSPACES_MAX || !p.workspaceIds.every(isTaskSupervisorWorkspaceId)) {
      return { ok: false, error: `a2a.task.query: workspaceIds must be up to ${SUPERVISOR_QUERY_WORKSPACES_MAX} workspace ids` };
    }
    workspaceIds = p.workspaceIds as string[];
  }
  const res = deps.service.querySupervisorTasks({
    callerWorkspaceId: caller.workspaceId,
    grantEpoch: caller.grantEpoch,
    ...(isTaskState(p.status) ? { status: p.status } : {}),
    ...(text(p.updatedSince) ? { updatedSince: text(p.updatedSince) } : {}),
    ...(workspaceIds ? { workspaceIds } : {}),
  });
  // A key of its own, so main can tell this answer from an ordinary one.
  return res.ok ? { ok: true, supervisorRows: res.rows } : res;
}
