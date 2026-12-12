// The Inbox record of a task supervisor call (#3068): exactly one per RPC that
// canceled at least one task.
//
// It is counted from the daemon's commits, not from the call's results: the
// daemon sends `a2a.supervisor.committed` after each supervisor cancel it
// appends, tagged with the `rpcId` main minted for the call. A dry run, a
// task that had already ended, or a refusal appends nothing and so adds
// nothing. When the call ends (ok, partly refused, or thrown) the count
// becomes one record in a queue held here, which drains to the renderer and
// retries while there is no window or the renderer does not take it.
// A commit that arrives after its call ended (a call that timed out) makes a
// record of its own.

import { A2A_SUPERVISOR_EVENT, type A2aSupervisorCommittedEvent } from '../../shared/a2aTaskSupervisor';
import { taskSupervisorRetryDelayMs } from './taskSupervisorGrant';

export interface TaskSupervisorRecord {
  rpcId: string;
  supervisorWorkspaceId: string;
  /** Its name when the call ended (the id when unknown), so a closed workspace still reads as it did. */
  supervisorName: string;
  reason: string;
  /** Canceled tasks, counted by the workspace that received each. */
  byWorkspace: Array<{ workspaceId: string; workspaceName: string; count: number }>;
  count: number;
  /** One line for the Inbox, e.g. `Planner canceled 12 tasks (Build 7, Docs 5): "reason"`. */
  text: string;
  at: number;
}

export interface TaskSupervisorRecordDeps {
  /** Hand one record to the renderer; throw (or reject) when it cannot take it now. */
  deliver(record: TaskSupervisorRecord): void | Promise<void>;
  workspaceName?(workspaceId: string): string | undefined;
  now?(): number;
  /** Wait before a retry; a timer by default. */
  wait?(ms: number): Promise<void>;
  log?(message: string): void;
}

interface OpenCall {
  supervisorWorkspaceId: string;
  reason: string;
  /** Task id → the workspace that received it; a task counts once. */
  tasks: Map<string, string>;
}

export const TASK_SUPERVISOR_RECORD_QUEUE_MAX = 200;
/** Calls remembered after they end, so a late commit still names its supervisor and reason. */
const ENDED_KEPT = 256;
const defaultWait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

export class TaskSupervisorRecords {
  private readonly open = new Map<string, OpenCall>();
  private readonly ended = new Map<string, Omit<OpenCall, 'tasks'>>();
  private readonly queue: TaskSupervisorRecord[] = [];
  private draining = false;

  constructor(private readonly deps: TaskSupervisorRecordDeps) {}

  /** A supervisor call started; its commits are counted under `rpcId` until `end`. */
  begin(rpcId: string, call: { supervisorWorkspaceId: string; reason: string }): void {
    this.open.set(rpcId, { ...call, tasks: new Map() });
  }

  /** A daemon event: counted only when it is a commit of a call still open. */
  noteEvent(event: { type?: unknown; data?: unknown } | null | undefined): void {
    if (event?.type !== A2A_SUPERVISOR_EVENT.committed) return;
    const data = event.data as Partial<A2aSupervisorCommittedEvent> | null | undefined;
    if (!data || typeof data.rpcId !== 'string' || typeof data.taskId !== 'string' || typeof data.workspaceId !== 'string') return;
    const call = this.open.get(data.rpcId);
    if (call) {
      call.tasks.set(data.taskId, data.workspaceId);
      return;
    }
    // A commit after its call ended: a record of its own.
    const late = this.ended.get(data.rpcId);
    if (!late) return;
    this.open.set(data.rpcId, { ...late, tasks: new Map([[data.taskId, data.workspaceId]]) });
    this.end(data.rpcId);
  }

  /** The call ended: one record when it canceled anything (queued and sent), else none. */
  end(rpcId: string): TaskSupervisorRecord | null {
    const call = this.open.get(rpcId);
    this.open.delete(rpcId);
    if (call) {
      this.ended.delete(rpcId);
      this.ended.set(rpcId, { supervisorWorkspaceId: call.supervisorWorkspaceId, reason: call.reason });
      if (this.ended.size > ENDED_KEPT) this.ended.delete(this.ended.keys().next().value as string);
    }
    if (!call || call.tasks.size === 0) return null;
    const counts = new Map<string, number>();
    for (const ws of call.tasks.values()) counts.set(ws, (counts.get(ws) ?? 0) + 1);
    const name = (id: string): string => this.deps.workspaceName?.(id) || id;
    const byWorkspace = [...counts].map(([workspaceId, count]) => ({ workspaceId, workspaceName: name(workspaceId), count }));
    const count = call.tasks.size;
    const parts = byWorkspace.map((w) => `${w.workspaceName} ${w.count}`).join(', ');
    const record: TaskSupervisorRecord = {
      rpcId,
      supervisorWorkspaceId: call.supervisorWorkspaceId,
      supervisorName: name(call.supervisorWorkspaceId),
      reason: call.reason,
      byWorkspace,
      count,
      text: `${name(call.supervisorWorkspaceId)} canceled ${count} ${count === 1 ? 'task' : 'tasks'} (${parts}): "${call.reason}"`,
      at: (this.deps.now ?? Date.now)(),
    };
    this.queue.push(record);
    if (this.queue.length > TASK_SUPERVISOR_RECORD_QUEUE_MAX) {
      this.queue.shift();
      this.deps.log?.('task supervisor: the record queue is full; the oldest record was dropped');
    }
    void this.drain();
    return record;
  }

  /** Records not yet taken by the renderer. */
  pending(): readonly TaskSupervisorRecord[] {
    return this.queue;
  }

  /** Send queued records in order; one the renderer does not take is retried with backoff. */
  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let attempt = 1; this.queue.length > 0;) {
        const head = this.queue[0];
        try {
          await this.deps.deliver(head);
          // The queue may have dropped its oldest record meanwhile: remove only the one delivered.
          if (this.queue[0] === head) this.queue.shift();
          attempt = 1;
        } catch (err) {
          this.deps.log?.(`task supervisor: record not delivered (attempt ${attempt}): ${err instanceof Error ? err.message : String(err)}`);
          await (this.deps.wait ?? defaultWait)(taskSupervisorRetryDelayMs(attempt));
          attempt += 1;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}

let records: TaskSupervisorRecords | null = null;

export function initTaskSupervisorRecords(deps: TaskSupervisorRecordDeps): TaskSupervisorRecords {
  records = new TaskSupervisorRecords(deps);
  return records;
}

export function getTaskSupervisorRecords(): TaskSupervisorRecords | null {
  return records;
}
