// What a bot asked its workers, for the main window (taskAsks.ts). Registers
// no RPC: nothing but the owner's window reads the words.
import path from 'node:path';
import { ipcMain, type BrowserWindow } from 'electron';
import { TASK_ASKED_IPC, type TaskAsked } from '../../shared/taskAsked';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { isMainWindowSender } from '../ipc/mainWindowSender';
import { wrapHandler } from '../ipc/wrapHandler';
import { registerFactoryRpcModule, type FactoryRpcModule } from './factoryHost';
import { getTaskAsks, setTaskAsks, TASK_ASKS_DIRNAME, TaskAsks } from './taskAsks';

const SWEEP_MS = 6 * 3600_000;

/** The body of the handler. */
export function taskAskedHandler(getWindow: () => BrowserWindow | null, asks: () => Pick<TaskAsks, 'read'> | null) {
  return async (e: Parameters<typeof isMainWindowSender>[0], req: unknown): Promise<TaskAsked> => {
    if (!isMainWindowSender(e, getWindow())) return { ok: false };
    const taskId = req && typeof req === 'object' ? (req as { taskId?: unknown }).taskId : undefined;
    return (typeof taskId === 'string' && asks()?.read(taskId)) || { ok: false };
  };
}

function sweep(): void {
  try {
    const ledger = getTaskLedger();
    // With rows it could not read, a missing one says nothing.
    if (ledger.skippedLines > 0) return;
    const rows = new Set(ledger.list({}).map((r) => r.id));
    getTaskAsks()?.sweep((id) => rows.has(id));
  } catch (err) {
    console.warn(`[factory] kept words of ended tasks not looked through: ${String(err)}`);
  }
}

export const taskAsksModule: FactoryRpcModule = (_router, deps) => {
  let timer: NodeJS.Timeout | null = null;
  return {
    start() {
      setTaskAsks(new TaskAsks(path.join(deps.wmuxDir(), 'factory', TASK_ASKS_DIRNAME)));
      ipcMain.removeHandler(TASK_ASKED_IPC.read);
      ipcMain.handle(TASK_ASKED_IPC.read, wrapHandler(TASK_ASKED_IPC.read, taskAskedHandler(deps.getMainWindow, getTaskAsks)));
      sweep();
      timer = setInterval(sweep, SWEEP_MS);
      timer.unref?.();
    },
    dispose() {
      ipcMain.removeHandler(TASK_ASKED_IPC.read);
      if (timer) clearInterval(timer);
      timer = null;
      setTaskAsks(null);
    },
  };
};

registerFactoryRpcModule('task-asks', taskAsksModule);
