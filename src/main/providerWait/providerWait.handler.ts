// IPC for Codex panes waiting on their provider (shared/providerWait). The
// daemon owns the state; this relays its changes to the renderer and answers
// the renderer's boot list. The daemon does not report a pane's end, so a
// pane that dies or closes is cleared here.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';
import type { PaneProviderWait } from '../../shared/providerWait';
import type { DaemonClient } from '../DaemonClient';

export function registerProviderWaitHandlers(
  daemonClient: DaemonClient | undefined,
  getWindow: () => BrowserWindow | null,
): () => void {
  const send = (ptyId: string, wait: PaneProviderWait | null): void => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.PROVIDER_WAIT_CHANGED, { ptyId, wait });
  };
  const onChanged = (payload: { sessionId: string; wait: PaneProviderWait | null }): void => send(payload.sessionId, payload.wait);
  const onGone = (payload: { sessionId: string }): void => send(payload.sessionId, null);

  ipcMain.removeHandler(IPC.PROVIDER_WAIT_LIST);
  ipcMain.handle(IPC.PROVIDER_WAIT_LIST, async () => {
    const list = daemonClient ? await daemonClient.listProviderWaits() : [];
    return list.map(({ sessionId, ...wait }) => ({ ptyId: sessionId, wait }));
  });

  if (daemonClient) {
    daemonClient.on('providerWait:changed', onChanged);
    daemonClient.on('session:died', onGone);
    daemonClient.on('session:destroyed', onGone);
  }

  return () => {
    ipcMain.removeHandler(IPC.PROVIDER_WAIT_LIST);
    if (daemonClient) {
      daemonClient.removeListener('providerWait:changed', onChanged);
      daemonClient.removeListener('session:died', onGone);
      daemonClient.removeListener('session:destroyed', onGone);
    }
  };
}
