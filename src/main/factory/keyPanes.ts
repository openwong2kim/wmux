// ─── The keys the agent of a pane holds that ask the owner first ───────────
//
// A message to that agent could have it use such a key without the owner being
// asked, so its pane is handed to a bot to read only (handSend.ts). Read from
// what is on disk already, so it holds after a restart: a bot worker's pane
// names its task (bot-worker-sessions.json), the task its bot (the task
// ledger), and the record of keys' use what was given for it (vaultLog.ts). A
// terminal the owner opened with a connection is known until wmux quits
// (connectors/appPanes.ts).

import { botWorkerSessionRecord, isBotWorkerSession } from '../agents/botWorkerMergeGuard';
import { keysOfPane } from '../connectors/appPanes';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { askingKeys } from './secretGrants';
import { getSecretUseLog } from './vaultLog';

/** A worker's keys are recorded just before its pane is: what a pane recorded
 *  without its task was given at the earliest. */
const GIVEN_BEFORE_MS = 120_000;

/** Those keys by name, as their rules are now. Null: it cannot be told, which
 *  counts as if there were one. */
export async function askingKeysOf(ptyId: string): Promise<string[] | null> {
  const held = new Set(keysOfPane(ptyId));
  if (isBotWorkerSession(ptyId)) {
    const given = await givenToWorker(ptyId).catch(() => null);
    if (!given) return null;
    for (const name of given) held.add(name);
  }
  return held.size === 0 ? [] : askingKeys([...held]);
}

async function givenToWorker(ptyId: string): Promise<string[] | null> {
  const pane = botWorkerSessionRecord(ptyId);
  if (!pane) return null;
  const ledger = getTaskLedger();
  // One without a task: a pane the owner opened beside the worker, which was
  // given nothing, or a worker's from before its task was recorded.
  const task = pane.taskId ? ledger.get(pane.taskId) : ledger.findByTaskWorkspace(pane.workspaceId);
  const botId = task?.dispatch?.origin.botId;
  if (!task || !botId) return null;
  const from = pane.at - GIVEN_BEFORE_MS;
  // A worker's pane holds what its task was given, whenever that was. A launch
  // that reported a failure may have run, so its keys count.
  const read = await getSecretUseLog()?.usesOfBot(botId, pane.taskId ? 0 : from, true);
  // `since`, `unread`: a line about this pane may be missing.
  if (!read || read.unread || (read.since ?? 0) > from) return null;
  return read.uses.filter((u) => u.taskId === task.id).flatMap((u) => u.items);
}
