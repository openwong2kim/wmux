// Which browser calls a bot's worker gets, decided by main on every call.
//
// The worker is the pane the call names whose session record names a bot's
// task (agents/botWorkerMergeGuard.ts). It gets the browser only when that
// task is a browser task, the bot's browser is on, and the call's own
// verified pane and workspace are the task's. Its MCP server also says it is
// a browser worker's (`browserWorker` on the envelope); a call that says so
// and cannot be tied to such a task is refused, never answered as another
// caller's.

import type { BotProfile } from '../../shared/bot';
import type { LedgerEntry } from '../../shared/ledger';
import type { RpcContext } from '../../shared/rpc';
import { isTaskEnded } from '../connectors/workerGateway';
import { BROWSER_PRESET, BROWSER_WORKER_RPC, botBrowserPartition, OUTSIDE_TASK_ENDED, type BrowserWorkerGrant } from '../../shared/botBrowser';

export interface BrowserWorkerCall {
  method: string;
  /** Every pane the call names. */
  ptys: readonly string[];
  claim: RpcContext['workspaceClaim'];
  /** The envelope says the caller is a browser worker's MCP server. */
  marked: boolean;
}

export type BrowserWorkerAnswer = { refuse: string } | { grant: BrowserWorkerGrant };

export interface BrowserWorkerDeps {
  /** The bot task a pane was launched for, if any. */
  taskOf: (ptyId: string) => string | undefined;
  row: (taskId: string) => Pick<LedgerEntry, 'dispatch' | 'taskWorkspaceId' | 'status'> | null;
  bot: (botId: string) => Pick<BotProfile, 'browser'> | null;
}

/** Null: not a bot worker's call; it goes on as before. */
export function browserWorkerAnswer(call: BrowserWorkerCall, deps: BrowserWorkerDeps): BrowserWorkerAnswer | null {
  const refuse = (why: string): BrowserWorkerAnswer => ({ refuse: `${call.method}: BROWSER_SCOPE_REFUSED: ${why}` });
  // No live claim (the app restarted since): in the words the MCP server walks
  // again on and runs the call once more (src/mcp/index.ts isClaimRefusal).
  const unknown = call.claim?.kind !== 'bound'
    ? refuse('this browser worker\'s workspace claim is no longer valid')
    : refuse('wmux could not identify this browser worker\'s pane. Do not retry; report it in your task');
  let tasks: string[];
  try {
    tasks = call.ptys.map((p) => deps.taskOf(p)).filter((t): t is string => t !== undefined);
  } catch {
    return call.marked ? unknown : null;
  }
  if (tasks.length === 0) return call.marked ? unknown : null;
  const taskId = tasks[0];
  const claim = call.claim;
  try {
    const row = deps.row(taskId);
    const origin = row?.dispatch?.origin;
    if (!row || origin?.kind !== 'bot' || !origin.botId || row.dispatch?.preset !== BROWSER_PRESET) return refuse('not available to a bot\'s worker');
    if (claim?.kind !== 'bound' || !claim.ptyId || claim.workspaceId !== row.taskWorkspaceId
      || tasks.some((t) => t !== taskId) || deps.taskOf(claim.ptyId) !== taskId) return unknown;
    if (isTaskEnded(row.status)) return refuse('this task has ended');
    const browser = deps.bot(origin.botId)?.browser;
    if (!browser?.enabled) return refuse('this bot\'s browser is off');
    if (browser.source !== 'bot' || (row.dispatch.browser?.source ?? 'bot') !== 'bot') return refuse('a bot can use only its own browser profile');
    if (!BROWSER_WORKER_RPC.has(call.method)) return refuse('not available to a browser worker');
    const { fromOutside, personActed } = row.dispatch.browser ?? {};
    // It may still learn that the person is done, nothing more.
    if (fromOutside && personActed && call.method !== 'browser.help.status') return refuse(`${OUTSIDE_TASK_ENDED} Do not retry: report what you did until then, and end`);
    return { grant: { botId: origin.botId, taskId, workspaceId: row.taskWorkspaceId, source: 'bot', partition: botBrowserPartition(origin.botId), ...(fromOutside && { fromOutside }) } };
  } catch {
    return unknown;
  }
}
