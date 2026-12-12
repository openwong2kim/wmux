// The task supervisor's Inbox records, as main holds them: each call's record
// is listed with names and counts, read or archived only by the main window.
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import { createTaskSupervisorInboxHandlers, TaskSupervisorInbox, TASK_SUPERVISOR_INBOX_MAX } from '../taskSupervisorInbox';
import type { TaskSupervisorRecord } from '../taskSupervisorRecord';

const rec = (rpcId: string): TaskSupervisorRecord => ({
  rpcId,
  supervisorWorkspaceId: 'ws-sup',
  supervisorName: 'Planner',
  reason: 'sprint closed',
  byWorkspace: [{ workspaceId: 'ws-a', workspaceName: 'Build', count: 2 }],
  count: 2,
  text: 'Planner canceled 2 tasks (Build 2): "sprint closed"',
  at: 10,
});

function fakeWindow() {
  const mainFrame = {};
  const webContents = { mainFrame };
  return { win: { isDestroyed: () => false, webContents } as unknown as BrowserWindow, main: { sender: webContents, senderFrame: mainFrame } };
}

describe('TaskSupervisorInbox', () => {
  it('lists each record unread with its names and counts, and tells the window', () => {
    const push = vi.fn();
    const inbox = new TaskSupervisorInbox(push);
    inbox.add(rec('rpc-1'));
    expect(inbox.list()).toEqual([{
      id: 'rpc-1.1', supervisorWorkspaceId: 'ws-sup', supervisorName: 'Planner', reason: 'sprint closed',
      count: 2, byWorkspace: [{ workspaceId: 'ws-a', workspaceName: 'Build', count: 2 }], at: 10, read: false,
    }]);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('keeps a record when telling the window fails, and keeps at most the cap', () => {
    const inbox = new TaskSupervisorInbox(() => { throw new Error('no window'); });
    for (let i = 0; i < TASK_SUPERVISOR_INBOX_MAX + 5; i++) inbox.add(rec(`rpc-${i}`));
    const ids = inbox.list().map((r) => r.id);
    expect(ids).toHaveLength(TASK_SUPERVISOR_INBOX_MAX);
    expect(ids[0]).toBe('rpc-5.6');
  });

  it('reads, unreads and archives by id; a malformed mark changes nothing', () => {
    const inbox = new TaskSupervisorInbox(() => undefined);
    inbox.add(rec('rpc-1'));
    inbox.add(rec('rpc-2'));
    expect(inbox.mark(['rpc-1.1'], 'read')).toBe(true);
    expect(inbox.list().map((r) => r.read)).toEqual([true, false]);
    expect(inbox.mark('rpc-2.2', 'read')).toBe(false);
    expect(inbox.mark(['rpc-2.2'], 'snooze')).toBe(false);
    expect(inbox.mark(['rpc-1.1'], 'unread')).toBe(true);
    expect(inbox.mark(['rpc-1.1'], 'archive')).toBe(true);
    expect(inbox.list().map((r) => [r.id, r.read])).toEqual([['rpc-2.2', false]]);
  });

  it('a late commit of the same call is a row of its own, marked apart', () => {
    const inbox = new TaskSupervisorInbox(() => undefined);
    inbox.add(rec('rpc-1'));
    inbox.add({ ...rec('rpc-1'), count: 1 });
    const ids = inbox.list().map((r) => r.id);
    expect(new Set(ids).size).toBe(2);
    expect(inbox.mark([ids[1]], 'archive')).toBe(true);
    expect(inbox.list().map((r) => [r.id, r.count])).toEqual([[ids[0], 2]]);
  });

  it('answers the main window only: another sender lists nothing and marks nothing', () => {
    const inbox = new TaskSupervisorInbox(() => undefined);
    inbox.add(rec('rpc-1'));
    const { win, main } = fakeWindow();
    const handlers = createTaskSupervisorInboxHandlers(inbox, () => win);
    const other = { sender: {}, senderFrame: {} };
    const subframe = { sender: main.sender, senderFrame: {} };
    for (const e of [other, subframe]) {
      expect(handlers.list(e)).toEqual([]);
      expect(handlers.mark(e, ['rpc-1.1'], 'archive')).toBe(false);
    }
    expect(inbox.list()).toHaveLength(1);
    expect(handlers.list(main).map((r) => r.id)).toEqual(['rpc-1.1']);
    expect(handlers.mark(main, ['rpc-1.1'], 'archive')).toBe(true);
    expect(inbox.list()).toEqual([]);
  });
});
