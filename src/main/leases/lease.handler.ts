// IPC for named resource leases (shared/leases). The daemon owns the table;
// this relays its changes to the renderer and answers the renderer's list
// (boot and every reconnect). Display only: the renderer never claims or
// releases a lease — agents do, through the `lease` MCP tool.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';
import type { LeaseChangedData } from '../../shared/leases';
import type { DaemonClient } from '../DaemonClient';

export function registerLeaseHandlers(
  daemonClient: DaemonClient | undefined,
  getWindow: () => BrowserWindow | null,
): () => void {
  const onChanged = (data: LeaseChangedData | null): void => {
    if (!data || typeof data.name !== 'string') return;
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.LEASE_CHANGED, { name: data.name, row: data.row ?? null });
  };

  ipcMain.removeHandler(IPC.LEASE_LIST);
  ipcMain.handle(IPC.LEASE_LIST, async () => (daemonClient ? daemonClient.listLeases() : []));

  daemonClient?.on('lease:changed', onChanged);

  return () => {
    ipcMain.removeHandler(IPC.LEASE_LIST);
    daemonClient?.removeListener('lease:changed', onChanged);
  };
}
