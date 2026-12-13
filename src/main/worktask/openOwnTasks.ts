// ─── The open tasks a fan-out task started, at any depth (#3021) ─────────────
//
// Closing a task whose own tasks still run leaves them with no branch to land
// on (nestedParent.ts refuses an adopt onto a closed task). The close paths
// ask here first: an agent's close is refused with this list unless the
// setting leaves them running or it asks to close them too, and the owner's
// own close goes ahead and tells someone. Nothing here writes.

import type { ListedTask } from './nestedParent';
import { nestingInEffect } from './fanoutGuards';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { MAX_FANOUT_DEPTH } from '../../shared/fanoutTaskCaps';

/** One open task the closing task started, directly or below one of its tasks. */
export interface OwnOpenTask {
  task: ListedTask;
  /** The workspace that started it (the closing task's, or one of its tasks'). */
  ownerWorkspaceId: string;
  /** The workspace it runs in, when it has one here. */
  taskWorkspaceId?: string;
  /** 1: the closing task started it; 2: one of its tasks did; and so on. */
  level: number;
  /** It runs on another PC: it is closed there, never from here. */
  remote: boolean;
}

export interface OwnTasksPorts {
  /** Whether tasks may nest at all; until they may, no task has tasks of its own. */
  enabled: () => boolean;
  /** A task's ledger row: the workspace it runs in, and whether another PC runs it. */
  rowOf: (taskId: string) => { taskWorkspaceId: string; remote?: unknown } | null;
  /** The tasks a workspace started, as the daemon lists them. */
  listTasks: (ownerWorkspaceId: string) => Promise<{ tasks: ListedTask[] } | { code: string; message: string }>;
}

export const defaultOwnTasksPorts: Omit<OwnTasksPorts, 'listTasks'> = {
  enabled: () => nestingInEffect(),
  rowOf: (id) => getTaskLedger().get(id),
};

/**
 * Every open task below `taskId`, deepest first (the order a close of them
 * runs in), or why they could not be listed. A task with no ledger row or
 * workspace has started none.
 */
export async function openOwnTasks(ports: OwnTasksPorts, taskId: string): Promise<{ tasks: OwnOpenTask[] } | { code: string; message: string }> {
  if (!ports.enabled()) return { tasks: [] };
  const root = ports.rowOf(taskId);
  if (!root?.taskWorkspaceId || root.remote !== undefined) return { tasks: [] };
  const out: OwnOpenTask[] = [];
  const seen = new Set<string>([taskId]);
  let level = 1;
  let owners = [root.taskWorkspaceId];
  while (owners.length > 0) {
    if (level > MAX_FANOUT_DEPTH + 1) {
      return { code: 'FAILED_PRECONDITION', message: 'the task tree below this task goes deeper than any fan-out depth allows, so its tasks could not be listed' };
    }
    const next: string[] = [];
    for (const owner of owners) {
      const listed = await ports.listTasks(owner);
      if (!('tasks' in listed)) return listed;
      for (const task of listed.tasks) {
        if (seen.has(task.id)) {
          return { code: 'FAILED_PRECONDITION', message: `the task tree below this task lists ${task.id} twice, so its tasks could not be listed` };
        }
        seen.add(task.id);
        const row = ports.rowOf(task.id);
        const remote = row?.remote !== undefined && row?.remote !== null;
        // A closed task's own tasks may still be open: walked, not listed. A
        // detached one left this tree with its tasks: neither.
        if (task.detachedAt !== undefined) continue;
        if (task.status === 'open') out.push({ task, ownerWorkspaceId: owner, ...(row?.taskWorkspaceId ? { taskWorkspaceId: row.taskWorkspaceId } : {}), level, remote });
        if (!remote && row?.taskWorkspaceId) next.push(row.taskWorkspaceId);
      }
    }
    owners = next;
    level += 1;
  }
  return { tasks: out.sort((a, b) => b.level - a.level) };
}

/** The list as one line for a refusal: `title (id)` per task, a few at most. */
export function describeOwnTasks(tasks: readonly OwnOpenTask[], limit = 5): string {
  const named = tasks.slice(0, limit).map((t) => `"${t.task.title}" (${t.task.id}${t.remote ? ', on another PC' : ''})`);
  return named.join(', ') + (tasks.length > limit ? ` and ${tasks.length - limit} more` : '');
}
