// Settings' SET of the task supervisor is answered for the main window only.
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { setTaskSupervisorFromIpc } from '../fanout.handler';

function fakeWindow() {
  const mainFrame = {};
  const webContents = { mainFrame };
  return { win: { isDestroyed: () => false, webContents } as unknown as BrowserWindow, webContents, mainFrame };
}

describe('task supervisor SET over IPC', () => {
  it('refuses a sender that is not the main window, and never reaches the store', async () => {
    const { win, webContents, mainFrame } = fakeWindow();
    const store = { set: vi.fn(async () => ({ ok: true as const, grant: { workspaceId: 'ws-a', epoch: 1 }, persisted: true })) };
    const other = { sender: {}, senderFrame: {} };
    const subframe = { sender: webContents, senderFrame: {} };
    for (const event of [other, subframe]) {
      expect(await setTaskSupervisorFromIpc(event, 'ws-a', win, store)).toEqual({ ok: false, grant: null, error: 'answered for the main window only' });
    }
    expect(await setTaskSupervisorFromIpc({ sender: webContents, senderFrame: mainFrame }, 'ws-a', null, store)).toMatchObject({ ok: false });
    expect(store.set).not.toHaveBeenCalled();
    expect(await setTaskSupervisorFromIpc({ sender: webContents, senderFrame: mainFrame }, 'ws-a', win, store)).toMatchObject({ ok: true });
    expect(store.set).toHaveBeenCalledWith('ws-a');
  });
});
