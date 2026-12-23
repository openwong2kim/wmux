// ─── The workers that already hold keys ───────────────────────────────────
//
// A key in a running worker's environment cannot be taken back, by Lock all
// or by an end date. Settings says how many such workers there are, from the
// log of keys' use (vaultLog.ts) and the workers still running
// (workerHolders.ts), and offers to stop them. "At least": the log keeps its
// newest files only.

import { getFactoryStopPorts, isOpenBotTask, stopFactoryTask, type FactoryStopPorts } from './factoryStop';
import { getWorkspaceMirror } from '../workspace/WorkspaceMirror';
import { getSecretUseLog } from './vaultLog';
import { liveHolders } from './workerHolders';
import { getWorkerSlots, taskOfPane } from './workerSlots';
import type { KeyHoldersStopped } from '../../shared/botSecret';

export interface KeyHolderDeps {
  given: () => ReadonlySet<string>;
  /** The tasks whose worker may still run, or whose terminal is still open;
   *  null: not known. */
  running: () => ReadonlySet<string> | null;
  stopPorts: () => FactoryStopPorts | null;
}

const defaults: KeyHolderDeps = {
  given: () => getSecretUseLog()?.tasksGivenKeys() ?? new Set(),
  running: () => {
    try {
      const h = liveHolders();
      const open = (getWorkspaceMirror().getEntries() ?? []).filter((e) => (e.ptyIds?.length ?? 0) > 0);
      const panes = new Set(open.map((e) => e.id));
      // An idle terminal of a stopped worker still holds what it was given,
      // also in a workspace the owner moved it to.
      const owners = new Set(open.flatMap((e) => e.ptyIds ?? []).map((id) => taskOfPane(id)?.taskId));
      return h && new Set(h.holders.filter((x) => !x.workerGone || (!!x.workspaceId && panes.has(x.workspaceId)) || owners.has(x.taskId)).map((x) => x.taskId));
    } catch {
      return null;
    }
  },
  stopPorts: getFactoryStopPorts,
};

/** The tasks whose workers hold keys now. Where the running workers are not
 *  known, the open tasks among them. */
export function keyHolders(deps: KeyHolderDeps = defaults): string[] {
  const running = deps.running();
  const ledger = deps.stopPorts()?.ledger;
  return [...deps.given()].filter((id) => {
    if (running) return running.has(id);
    const row = ledger?.get(id);
    return !!row && isOpenBotTask(row);
  });
}

/** Stop them, one task at a time as the Bots page's Stop worker does. `left`:
 *  still running, such as the terminal of a task that ended before. */
export async function stopKeyHolders(deps: KeyHolderDeps = defaults): Promise<KeyHoldersStopped> {
  const ports = deps.stopPorts();
  const ids = keyHolders(deps);
  let stopped = 0;
  for (const id of ids) {
    const r = ports ? await stopFactoryTask(ports, id) : null;
    // An open task with an idle shell is cancelled; no worker ran in it.
    if (r?.ok && (r.workersStopped > 0 || r.tasksCancelled > 0)) stopped += 1;
  }
  return { ok: true, stopped, left: ids.length - stopped };
}

/** Panes already noted as fresh shells in this run. */
const freshPanes = new Set<string>();

/** After a cold start of the daemon (a reboot) each worker pane is a fresh
 *  shell that holds nothing: noted from the daemon's own word, before an
 *  agent started in it makes it look like the old one. Only the pane of the
 *  task's latest launch: an older one says nothing of the keys given since. */
export function noteFreshShells(
  sessions: ReadonlyArray<{ id: string; recoveredAgentUnconfirmed?: boolean }>,
  deps: { taskOf: (sessionId: string) => string | null; replaced: (taskId: string) => boolean } = {
    taskOf: (id) => {
      const owner = taskOfPane(id);
      return owner && owner.gen !== undefined && owner.gen === getWorkerSlots().launchOf(owner.taskId)?.gen ? owner.taskId : null;
    },
    replaced: (taskId) => getSecretUseLog()?.paneReplaced(taskId) ?? false,
  },
): void {
  for (const s of sessions) {
    if (s.recoveredAgentUnconfirmed !== true || freshPanes.has(s.id)) continue;
    const taskId = deps.taskOf(s.id);
    if (taskId && deps.replaced(taskId)) freshPanes.add(s.id);
  }
}

export function __resetFreshPanesForTesting(): void {
  freshPanes.clear();
}
