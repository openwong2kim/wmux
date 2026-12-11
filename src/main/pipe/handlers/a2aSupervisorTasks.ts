// a2a.task.query and a2a.task.cancel as the task supervisor (`asSupervisor:
// true`, #3068). The authority is main's: the calling pane is verified here
// (a2aSupervisorCaller), main's own in-memory grant must name its workspace,
// and that grant's epoch is stamped on every daemon call. The daemon refuses
// unless the epoch is the one it holds, inside the task lock; its copy can
// only refuse, never grant.
//
// Nothing on this path falls back to the renderer's writer: a daemon that is
// down is a final error, and "task not found" passes through as it is. The
// query answers rows only (shared/a2aSupervisorRow.ts), never message text.

import { randomUUID } from 'node:crypto';
import type { RpcContext } from '../../../shared/rpc';
import type { DaemonClient } from '../../DaemonClient';
import {
  A2A_SUPERVISOR_EVENT,
  isTaskSupervisorWorkspaceId,
  parseTaskSupervisorReason,
  TASK_SUPERVISOR_REASON_MAX,
  TASK_SUPERVISOR_REVOKED,
  type TaskSupervisorGrant,
} from '../../../shared/a2aTaskSupervisor';
import { nameSupervisorRow, type A2aSupervisorRow } from '../../../shared/a2aSupervisorRow';
import { shapeTaskQueryResult } from '../../../shared/a2aTaskQueryView';
import { TERMINAL_STATES } from '../../../shared/types';
import { A2A_BULK_CANCEL_MAX, parseBulkCancel, planBulkCancel, type BulkCancelRequest, type CleanupRow } from '../../../shared/a2aTaskCleanup';
import { a2aSupervisorCaller } from './a2aCaller';
import type { McpParentClass } from '../../../mcp/codexThreadIdentity';
import type { TaskSupervisorRecords } from '../../a2a/taskSupervisorRecord';

export interface SupervisorTaskDeps {
  getDaemonClient?: () => DaemonClient | null;
  /** Main's grant in force (main/a2a/taskSupervisorGrant.ts). */
  grant(): TaskSupervisorGrant;
  records(): TaskSupervisorRecords | null;
  workspaceName(workspaceId: string): string | undefined;
  /** The pane main's walk finds from the connection's peer pid (peerPidShadow.paneOfPeer). */
  paneOfPeer(ctx: RpcContext): Promise<{ workspaceId: string; ptyId: string } | null>;
  /** Who started the connection's peer process (see a2aSupervisorCaller). */
  peerClass(ctx: RpcContext & { peerPid: number }): Promise<McpParentClass>;
  /** The pane of `ptyId` in `workspaceId`, from main's pane tree read; null when there is none. */
  paneIdOf(workspaceId: string, ptyId: string): Promise<string | null>;
  /** A cancel the daemon committed (from its commit event): stop its worker, update the caches. */
  afterCanceled(taskId: string, committedTask: Record<string, unknown>, supervisorWorkspaceId: string): Promise<void>;
  newRpcId?(): string;
  platform?: NodeJS.Platform;
}

/** Main's verified caller and the grant stamp it sends. */
interface Stamp {
  workspaceId: string;
  callerPaneId: string;
  grantEpoch: number;
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_STATES);
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function createSupervisorTaskHandlers(deps: SupervisorTaskDeps): {
  query(params: Record<string, unknown>, ctx: RpcContext | undefined): Promise<unknown>;
  cancel(params: Record<string, unknown>, ctx: RpcContext | undefined): Promise<unknown>;
  /** A daemon event: a supervisor commit stops its worker and updates the caches, whether or not its call is still waiting. */
  onDaemonEvent(event: { type?: unknown; data?: unknown } | null | undefined): void;
} {
  /** One daemon call with no soft fallback: every failure is final, and its text passes through. */
  async function daemon(method: string, params: Record<string, unknown>): Promise<Result<Record<string, unknown>>> {
    const dc = deps.getDaemonClient?.();
    if (!dc) return { ok: false, error: `${method}: the task log is unavailable` };
    try {
      const res = await dc.rpc(method, params);
      if (isRecord(res) && res.ok === true) return { ok: true, value: res };
      return { ok: false, error: isRecord(res) && typeof res.error === 'string' ? res.error : `${method}: refused` };
    } catch (err) {
      return { ok: false, error: `${method}: the task log did not answer (${err instanceof Error ? err.message : String(err)})` };
    }
  }

  /** The verified pane, main's grant for its workspace, and the epoch to stamp. */
  async function stampFor(method: string, params: Record<string, unknown>, ctx: RpcContext | undefined): Promise<Result<Stamp>> {
    const caller = await a2aSupervisorCaller(method, params, ctx, { paneOfPeer: deps.paneOfPeer, peerClass: deps.peerClass, platform: deps.platform });
    if (!caller.ok) return caller;
    const grant = deps.grant();
    if (!grant || grant.workspaceId !== caller.workspaceId) {
      return { ok: false, error: `${method}: this workspace is not the task supervisor (a person chooses it in Settings)` };
    }
    const callerPaneId = await deps.paneIdOf(caller.workspaceId, caller.ptyId).catch(() => null);
    if (!callerPaneId) return { ok: false, error: `${method}: as the task supervisor, the calling pane was not found` };
    return { ok: true, value: { workspaceId: caller.workspaceId, callerPaneId, grantEpoch: grant.epoch } };
  }

  /** Main's grant is still the one stamped. */
  const stillGranted = (stamp: Stamp): boolean => {
    const grant = deps.grant();
    return grant !== null && grant.workspaceId === stamp.workspaceId && grant.epoch === stamp.grantEpoch;
  };

  /** A daemon call made with `stamp`, sent only while main's grant is still the stamped one (checked after every await). */
  async function stamped(method: string, stamp: Stamp, params: Record<string, unknown>): Promise<Result<Record<string, unknown>>> {
    if (!stillGranted(stamp)) return { ok: false, error: `${method}: ${TASK_SUPERVISOR_REVOKED}` };
    return daemon(method, { ...stampParams(stamp), ...params });
  }

  const stampParams = (stamp: Stamp): Record<string, unknown> => ({
    asSupervisor: true,
    workspaceId: stamp.workspaceId,
    callerPaneId: stamp.callerPaneId,
    grantEpoch: stamp.grantEpoch,
  });

  const names = {
    workspaceName: (id: string) => deps.workspaceName(id) || id,
  };

  /** Rows of the daemon's supervisor query, named here; `workspaceIds` absent = every local workspace. */
  async function rows(stamp: Stamp, filter: { workspaceIds?: string[]; status?: string; updatedSince?: string }): Promise<Result<A2aSupervisorRow[]>> {
    const res = await stamped('a2a.task.query', stamp, {
      ...(filter.workspaceIds ? { workspaceIds: filter.workspaceIds } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.updatedSince ? { updatedSince: filter.updatedSince } : {}),
    });
    if (!res.ok) return res;
    // A daemon that does not know this path answers with ordinary tasks: refused, never shown.
    if (!Array.isArray(res.value.supervisorRows)) return { ok: false, error: 'a2a.task.query: the daemon does not support the task supervisor; restart wmux' };
    return { ok: true, value: res.value.supervisorRows.map((r) => nameSupervisorRow(r, names)).filter((r): r is A2aSupervisorRow => r !== null) };
  }

  async function query(params: Record<string, unknown>, ctx: RpcContext | undefined): Promise<unknown> {
    const stamp = await stampFor('a2a.task.query', params, ctx);
    if (!stamp.ok) return { error: stamp.error };
    if (params.taskId !== undefined || params.messageId !== undefined) {
      return { error: 'a2a.task.query: as the task supervisor, the query lists rows only; task_id and message_id are not taken' };
    }
    const scope = workspaceScope(params, false);
    if ('error' in scope) return { error: `a2a.task.query: ${scope.error}` };
    let updatedSince: string | undefined;
    if (typeof params.updatedSince === 'string' && params.updatedSince.trim()) {
      const ms = Date.parse(params.updatedSince.trim());
      if (!Number.isNaN(ms)) updatedSince = new Date(ms).toISOString();
    }
    const res = await rows(stamp.value, {
      ...(scope.workspaceIds ? { workspaceIds: scope.workspaceIds } : {}),
      ...(typeof params.status === 'string' ? { status: params.status } : {}),
      ...(updatedSince ? { updatedSince } : {}),
    });
    if (!res.ok) return { error: res.error };
    return shapeTaskQueryResult({ workspaceId: stamp.value.workspaceId, asSupervisor: true, tasks: res.value }, {
      limit: typeof params.limit === 'number' ? params.limit : undefined,
      cursor: typeof params.cursor === 'string' && params.cursor ? params.cursor : undefined,
    });
  }

  /**
   * One supervisor cancel at the daemon. Counting for the Inbox record is the
   * caller's (`rpcId`); stopping the worker and the caches follow the daemon's
   * commit event (onDaemonEvent), so a commit is acted on even after its call timed out.
   */
  async function cancelOne(taskId: string, stamp: Stamp, reason: string, rpcId: string, dryRun: boolean): Promise<Result<{ state?: string; to?: string }>> {
    const res = await stamped('a2a.task.cancel', stamp, { taskId, reason, rpcId, ...(dryRun ? { dryRun: true } : {}) });
    if (!res.ok) return res;
    const task = isRecord(res.value.task) ? res.value.task : undefined;
    const state = task && isRecord(task.status) && typeof task.status.state === 'string' ? task.status.state : undefined;
    const to = task && isRecord(task.metadata) && isRecord(task.metadata.to) && typeof task.metadata.to.workspaceId === 'string'
      ? task.metadata.to.workspaceId : undefined;
    return { ok: true, value: { ...(state ? { state } : {}), ...(to ? { to } : {}) } };
  }

  function onDaemonEvent(event: { type?: unknown; data?: unknown } | null | undefined): void {
    if (event?.type !== A2A_SUPERVISOR_EVENT.committed || !isRecord(event.data)) return;
    const { taskId, task } = event.data;
    if (typeof taskId !== 'string' || !isRecord(task) || task.id !== taskId) return;
    const actedBy = isRecord(task.status) && isRecord(task.status.actedBy) ? task.status.actedBy : undefined;
    if (!actedBy || typeof actedBy.workspaceId !== 'string') return;
    void deps.afterCanceled(taskId, task, actedBy.workspaceId).catch(() => undefined);
  }

  async function cancel(params: Record<string, unknown>, ctx: RpcContext | undefined): Promise<unknown> {
    const stamp = await stampFor('a2a.task.cancel', params, ctx);
    if (!stamp.ok) return { error: stamp.error };
    const reason = parseTaskSupervisorReason(params.reason);
    if (reason === undefined) return { error: `a2a.task.cancel: as the task supervisor, a reason of 1-${TASK_SUPERVISOR_REASON_MAX} characters is required` };
    const bulk = parseBulkCancel(params);
    if (bulk && 'error' in bulk) return { error: `a2a.task.cancel: ${bulk.error}` };
    const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
    if (!bulk && !taskId) return { error: 'a2a.task.cancel: taskId is required' };
    const rpcId = (deps.newRpcId ?? randomUUID)();
    const records = deps.records();
    records?.begin(rpcId, { supervisorWorkspaceId: stamp.value.workspaceId, reason });
    try {
      if (!bulk) {
        // A scope named on a single cancel holds as it does on a bulk one.
        const scope = workspaceScope(params, false);
        if ('error' in scope) return { error: `a2a.task.cancel: ${scope.error}` };
        if (scope.workspaceIds) {
          const view = await rows(stamp.value, { workspaceIds: scope.workspaceIds });
          if (!view.ok) return { error: view.error.replace(/^a2a\.task\.query:/, 'a2a.task.cancel:') };
          if (!view.value.some((r) => r.id === taskId)) return { error: `a2a.task.cancel: task ${taskId} is not in the named workspaces` };
        }
        const res = await cancelOne(taskId, stamp.value, reason, rpcId, false);
        return res.ok ? { ok: true, taskId, ...(res.value.state ? { state: res.value.state } : {}) } : { error: res.error };
      }
      return await cancelMany(params, stamp.value, reason, rpcId, bulk);
    } finally {
      // Exactly one record per call, made from the commits the daemon reported.
      records?.end(rpcId);
    }
  }

  async function cancelMany(params: Record<string, unknown>, stamp: Stamp, reason: string, rpcId: string, bulk: BulkCancelRequest): Promise<unknown> {
    // A single task's dry run needs no scope: the single cancel has none.
    const single = bulk.selection.kind === 'ids' && params.taskIds === undefined;
    const scope = workspaceScope(params, !single);
    if ('error' in scope) return { error: `a2a.task.cancel: ${scope.error}` };
    const view = await rows(stamp, {
      ...(scope.workspaceIds ? { workspaceIds: scope.workspaceIds } : {}),
      ...(bulk.selection.kind === 'filter' ? { status: bulk.selection.state } : {}),
    });
    if (!view.ok) return { error: view.error.replace(/^a2a\.task\.query:/, 'a2a.task.cancel:') };
    const byId = new Map(view.value.map((r) => [r.id, r]));
    const cleanup: CleanupRow[] = view.value.map((r) => ({ id: r.id, state: r.state as CleanupRow['state'], updatedAt: r.updatedAt }));
    const plan = planBulkCancel(bulk.selection, cleanup, Date.now());
    const unchanged = [...plan.unchanged];
    const refused: Array<{ taskId: string; error: string }> = [];
    const done: string[] = [];
    const byWorkspace = new Map<string, number>();
    let stopped: string | null = null;
    for (const id of plan.targets) {
      if (stopped) {
        refused.push({ taskId: id, error: stopped });
        continue;
      }
      // A selection never leaves the named workspaces.
      if (scope.workspaceIds && !byId.has(id)) {
        refused.push({ taskId: id, error: `a2a.task.cancel: task ${id} is not in the named workspaces` });
        continue;
      }
      // Main's grant is read again for every task: a change stops the rest.
      if (!stillGranted(stamp)) {
        stopped = `a2a.task.cancel: ${TASK_SUPERVISOR_REVOKED}`;
        refused.push({ taskId: id, error: stopped });
        continue;
      }
      const res = await cancelOne(id, stamp, reason, rpcId, bulk.dryRun);
      if (!res.ok) {
        refused.push({ taskId: id, error: res.error });
        if (res.error.includes(TASK_SUPERVISOR_REVOKED)) stopped = res.error;
        continue;
      }
      // A task that ended meanwhile is answered ok with its own state: not canceled by this call.
      const ended = res.value.state !== undefined && TERMINAL.has(res.value.state);
      if (bulk.dryRun ? ended : res.value.state !== 'canceled') {
        unchanged.push({ taskId: id, state: (res.value.state ?? 'unknown') as CleanupRow['state'] });
        continue;
      }
      done.push(id);
      const ws = res.value.to ?? byId.get(id)?.to.workspaceId;
      if (ws) byWorkspace.set(ws, (byWorkspace.get(ws) ?? 0) + 1);
    }
    return {
      ok: true,
      dryRun: bulk.dryRun,
      ...(bulk.dryRun ? { wouldCancel: done } : { canceled: done }),
      refused,
      unchanged,
      ...(plan.more > 0 ? { more: plan.more } : {}),
      byWorkspace: [...byWorkspace].map(([workspaceId, count]) => ({ workspaceId, workspaceName: names.workspaceName(workspaceId), count })),
    };
  }

  return { query, cancel, onDaemonEvent };
}

/** The named workspaces of a supervisor call; `required`: one of workspaceIds or allWorkspaces must be given. */
function workspaceScope(params: Record<string, unknown>, required: boolean): { workspaceIds?: string[] } | { error: string } {
  const all = params.allWorkspaces === true;
  if (params.workspaceIds !== undefined) {
    if (all) return { error: 'give workspace_ids or all_workspaces, not both' };
    if (!Array.isArray(params.workspaceIds) || !params.workspaceIds.every(isTaskSupervisorWorkspaceId)) {
      return { error: 'workspace_ids must be a list of workspace ids' };
    }
    const ids = [...new Set(params.workspaceIds as string[])];
    if (ids.length === 0 || ids.length > A2A_BULK_CANCEL_MAX) return { error: `workspace_ids names 1-${A2A_BULK_CANCEL_MAX} workspaces` };
    return { workspaceIds: ids };
  }
  if (!all && required) return { error: 'as the task supervisor, a bulk cancel names workspace_ids or all_workspaces' };
  return {};
}
