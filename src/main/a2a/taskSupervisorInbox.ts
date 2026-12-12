// The task supervisor's Inbox records (#3068), held by main for the session.
//
// Each supervisor call that canceled anything leaves one record
// (taskSupervisorRecord.ts). They are kept here, not in the renderer's
// notifications, so no workspace or category mute and no agent-reachable
// notifications action can hide or clear one; only the person, from the
// Inbox, reads or archives them (main window only). A reload lists them again.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';
import type { TaskSupervisorInboxMarkOp, TaskSupervisorInboxRecord } from '../../shared/a2aTaskSupervisor';
import { isMainWindowSender } from '../ipc/mainWindowSender';
import { wrapHandler } from '../ipc/wrapHandler';
import type { TaskSupervisorRecord } from './taskSupervisorRecord';

export const TASK_SUPERVISOR_INBOX_MAX = 200;
const MARK_IDS_MAX = 200;
const MARK_OPS: readonly TaskSupervisorInboxMarkOp[] = ['read', 'unread', 'archive'];

type Ev = { sender?: unknown; senderFrame?: unknown };

export class TaskSupervisorInbox {
  private readonly records: TaskSupervisorInboxRecord[] = [];
  private seq = 0;

  /** `push`: tell the window a record was added; it lists them again. */
  constructor(private readonly push: (record: TaskSupervisorInboxRecord) => void) {}

  add(record: TaskSupervisorRecord): void {
    const kept: TaskSupervisorInboxRecord = {
      // A late commit of the same call makes a record of its own: each row gets its own id.
      id: `${record.rpcId}.${++this.seq}`,
      supervisorWorkspaceId: record.supervisorWorkspaceId,
      supervisorName: record.supervisorName,
      reason: record.reason,
      count: record.count,
      byWorkspace: record.byWorkspace.map((w) => ({ ...w })),
      at: record.at,
      read: false,
    };
    this.records.push(kept);
    if (this.records.length > TASK_SUPERVISOR_INBOX_MAX) this.records.splice(0, this.records.length - TASK_SUPERVISOR_INBOX_MAX);
    try {
      this.push({ ...kept });
    } catch {
      // The record stays listed; the window reads it on its next list.
    }
  }

  list(): TaskSupervisorInboxRecord[] {
    return this.records.map((r) => ({ ...r, byWorkspace: r.byWorkspace.map((w) => ({ ...w })) }));
  }

  /** The person read, unread or archived records: true when the request was well formed. */
  mark(ids: unknown, op: unknown): boolean {
    if (!Array.isArray(ids) || ids.length > MARK_IDS_MAX || !MARK_OPS.includes(op as TaskSupervisorInboxMarkOp)) return false;
    const wanted = new Set(ids.filter((id): id is string => typeof id === 'string'));
    if (op === 'archive') {
      for (let i = this.records.length - 1; i >= 0; i--) if (wanted.has(this.records[i].id)) this.records.splice(i, 1);
      return true;
    }
    for (const r of this.records) if (wanted.has(r.id)) r.read = op === 'read';
    return true;
  }
}

export function createTaskSupervisorInboxHandlers(inbox: TaskSupervisorInbox, getWindow: () => BrowserWindow | null) {
  return {
    list: (e: Ev): TaskSupervisorInboxRecord[] => (isMainWindowSender(e, getWindow()) ? inbox.list() : []),
    mark: (e: Ev, ids: unknown, op: unknown): boolean => isMainWindowSender(e, getWindow()) && inbox.mark(ids, op),
  };
}

/** Registered once, outside the registerAllHandlers swap: the records outlive a daemon connection. */
export function registerTaskSupervisorInboxHandlers(inbox: TaskSupervisorInbox, getWindow: () => BrowserWindow | null): void {
  const handlers = createTaskSupervisorInboxHandlers(inbox, getWindow);
  ipcMain.removeHandler(IPC.A2A_TASK_SUPERVISOR_RECORDS_LIST);
  ipcMain.handle(IPC.A2A_TASK_SUPERVISOR_RECORDS_LIST, wrapHandler(IPC.A2A_TASK_SUPERVISOR_RECORDS_LIST, (e: Electron.IpcMainInvokeEvent) => handlers.list(e)));
  ipcMain.removeHandler(IPC.A2A_TASK_SUPERVISOR_RECORDS_MARK);
  ipcMain.handle(IPC.A2A_TASK_SUPERVISOR_RECORDS_MARK, wrapHandler(IPC.A2A_TASK_SUPERVISOR_RECORDS_MARK, (e: Electron.IpcMainInvokeEvent, ids: unknown, op: unknown) => handlers.mark(e, ids, op)));
}
