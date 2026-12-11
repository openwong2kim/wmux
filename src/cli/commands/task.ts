// ─── `wmux task` — clean up your workspace's A2A tasks (#3068) ──────────────
//
// The same call as the a2a_task_cancel tool, on the MAIN pipe: main takes the
// caller's workspace from its pane (a2aCaller.ts), so this command can only
// reach tasks its own workspace sent or received.

import { sendRequest } from '../client';
import { ensureOk, printResult } from '../utils';
import { resolveSenderPtyId } from './channel';
import { A2A_BULK_CANCEL_CLIENT_TIMEOUT_MS, A2A_BULK_CANCEL_MAX, A2A_BULK_CANCEL_STATES } from '../../shared/a2aTaskCleanup';

export const TASK_HELP = `
wmux task — your workspace's A2A tasks

  wmux task cancel <task-id…> [--reason <text>] [--dry-run]
      Cancel tasks your workspace sent or received (at most ${A2A_BULK_CANCEL_MAX}).
  wmux task cancel --state <state> --older-than-days <n> [--reason <text>] [--dry-run]
      Cancel your workspace's tasks in <state> (${A2A_BULK_CANCEL_STATES.join(', ')})
      that have not changed for <n> days or more.

  --dry-run lists what would be canceled and changes nothing. Each cancel is
  recorded in the task log as your workspace. Tasks of other workspaces are
  refused, as with a single cancel.

  --as-supervisor --reason <text> [--workspace <id>… | --all-workspaces]
      Only in the workspace a person made the task supervisor in Settings:
      cancel other workspaces' tasks. A bulk cancel names the workspaces.
      Not available on Windows yet.
`;

/** The a2a.task.cancel params for `wmux task cancel <args>`, or an error to print. */
export function buildTaskCancelParams(args: readonly string[]): Record<string, unknown> | { error: string } {
  const ids: string[] = [];
  const workspaces: string[] = [];
  const params: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = (): string | undefined => {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) return undefined;
      i += 1;
      return v;
    };
    if (a === '--dry-run') params.dryRun = true;
    else if (a === '--as-supervisor') params.asSupervisor = true;
    else if (a === '--all-workspaces') params.allWorkspaces = true;
    else if (a === '--workspace') {
      const v = value();
      if (v === undefined) return { error: '--workspace needs a workspace id' };
      workspaces.push(v);
    } else if (a === '--reason') {
      const v = value();
      if (v === undefined) return { error: '--reason needs a text' };
      params.reason = v;
    } else if (a === '--state') {
      const v = value();
      if (v === undefined) return { error: '--state needs a state' };
      params.state = v;
    } else if (a === '--older-than-days') {
      const v = value();
      const n = v === undefined ? NaN : Number(v);
      if (!Number.isFinite(n) || n < 0) return { error: '--older-than-days needs a number of days, 0 or more' };
      params.olderThanDays = n;
    } else if (a.startsWith('--')) return { error: `unknown option ${a}` };
    else ids.push(a);
  }
  const filter = params.state !== undefined || params.olderThanDays !== undefined;
  if (filter && ids.length > 0) return { error: 'give task ids or --state with --older-than-days, not both' };
  if (filter && (params.state === undefined || params.olderThanDays === undefined)) {
    return { error: '--state and --older-than-days go together' };
  }
  if (!filter && ids.length === 0) return { error: 'name a task id, or --state with --older-than-days' };
  if ((workspaces.length > 0 || params.allWorkspaces === true) && params.asSupervisor !== true) {
    return { error: '--workspace and --all-workspaces go with --as-supervisor' };
  }
  if (workspaces.length > 0) params.workspaceIds = workspaces;
  // One task as the supervisor is a single cancel, which names no workspace.
  if (!filter && ids.length === 1 && params.asSupervisor === true && workspaces.length === 0 && params.allWorkspaces !== true) params.taskId = ids[0];
  else if (!filter) params.taskIds = ids;
  return params;
}

export async function handleTask(sub: string | undefined, args: string[], jsonMode: boolean): Promise<void> {
  if (sub !== 'cancel') {
    console.log(TASK_HELP);
    if (sub !== undefined && sub !== 'help' && sub !== '--help') process.exit(1);
    return;
  }
  const built = buildTaskCancelParams(args);
  if ('error' in built && typeof built.error === 'string') {
    console.error(`Error: ${built.error}\n${TASK_HELP}`);
    process.exit(1);
  }
  // Only the pane: main derives the workspace from it (a2aCaller.ts). The
  // pane's WMUX_WORKSPACE_ID can be stale after a restore, so it is not sent.
  // As the task supervisor main reads the pane from this process itself.
  const asSupervisor = (built as Record<string, unknown>).asSupervisor === true;
  const senderPtyId = asSupervisor ? '' : await resolveSenderPtyId();
  if (!senderPtyId && !asSupervisor) {
    console.error('Error: run this from a shell inside a wmux pane (no pane identity).');
    process.exit(1);
  }
  const response = await sendRequest('a2a.task.cancel', { ...built, ...(senderPtyId ? { senderPtyId } : {}) }, A2A_BULK_CANCEL_CLIENT_TIMEOUT_MS);
  if (jsonMode) {
    printResult(response);
    return;
  }
  ensureOk(response);
  console.log(formatBulkResult(response.result));
}

/** One line per task: what changed, what was refused and why. */
export function formatBulkResult(result: unknown): string {
  const r = (result ?? {}) as {
    dryRun?: boolean;
    canceled?: string[];
    wouldCancel?: string[];
    refused?: Array<{ taskId: string; error: string }>;
    unchanged?: Array<{ taskId: string; state: string }>;
    more?: number;
    taskId?: string;
    state?: string;
  };
  // A single cancel answers with the task and its state.
  if (r.taskId && !r.canceled && !r.wouldCancel) return r.state && r.state !== 'canceled' ? `unchanged     ${r.taskId} (already ${r.state})` : `canceled  ${r.taskId}`;
  const lines: string[] = [];
  const changed = (r.dryRun ? r.wouldCancel : r.canceled) ?? [];
  for (const id of changed) lines.push(`${r.dryRun ? 'would cancel' : 'canceled'}  ${id}`);
  for (const u of r.unchanged ?? []) lines.push(`unchanged     ${u.taskId} (already ${u.state})`);
  for (const f of r.refused ?? []) lines.push(`refused       ${f.taskId}: ${f.error}`);
  lines.push(`${changed.length} ${r.dryRun ? 'would be canceled (dry run, nothing changed)' : 'canceled'}, ${r.refused?.length ?? 0} refused, ${r.unchanged?.length ?? 0} unchanged`);
  if (r.more) lines.push(`${r.more} more match past the first ${A2A_BULK_CANCEL_MAX}; run it again for them`);
  return lines.join('\n');
}
