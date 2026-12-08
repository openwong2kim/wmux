// IPC for named resource leases (shared/leases). The daemon owns the table;
// this keeps main's copy of it, relays its changes to the renderer and
// answers the renderer's list (boot and every reconnect). After an accepted
// event resubscription it reads the table again and pushes every name that
// changed, removals included, since events in the gap were never sent.
// Display only: the renderer never claims or releases a lease — agents do,
// through the `lease` MCP tool.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';
import type { LeaseChangedData, LeaseRow } from '../../shared/leases';
import type { DaemonClient } from '../DaemonClient';

/**
 * The table after a list read: the list's answer, except for names whose
 * change event arrived after the read began (`changedSince`), which keep what
 * that event said (a row, or absent).
 */
export function mergeLeaseList(
  current: ReadonlyMap<string, LeaseRow>,
  listed: ReadonlyMap<string, LeaseRow>,
  changedSince: (name: string) => boolean,
): Map<string, LeaseRow> {
  const next = new Map<string, LeaseRow>();
  for (const [name, row] of listed) if (!changedSince(name)) next.set(name, row);
  for (const [name, row] of current) if (changedSince(name)) next.set(name, row);
  return next;
}

export function registerLeaseHandlers(
  daemonClient: DaemonClient | undefined,
  getWindow: () => BrowserWindow | null,
): () => void {
  let rows = new Map<string, LeaseRow>();
  // Each change event's order, so a list read never undoes a newer event.
  let eventSeq = 0;
  const lastEvent = new Map<string, number>();

  const send = (name: string, row: LeaseRow | null): void => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.LEASE_CHANGED, { name, row });
  };

  const onChanged = (data: LeaseChangedData | null): void => {
    if (!data || typeof data.name !== 'string') return;
    lastEvent.set(data.name, ++eventSeq);
    if (data.row) rows.set(data.name, data.row);
    else rows.delete(data.name);
    send(data.name, data.row ?? null);
  };

  /** Read the daemon's table, merge it with events newer than the read, and
   *  push every name whose row changed. A failed read keeps the table. */
  const refresh = async (): Promise<void> => {
    if (!daemonClient) return;
    const begin = eventSeq;
    const listedRows = await daemonClient.listLeases();
    if (!listedRows) return;
    const listed = new Map<string, LeaseRow>();
    for (const row of listedRows) if (row && typeof row.name === 'string') listed.set(row.name, row);
    const before = rows;
    rows = mergeLeaseList(before, listed, (name) => (lastEvent.get(name) ?? 0) > begin);
    for (const name of before.keys()) if (!rows.has(name)) send(name, null);
    for (const [name, row] of rows) if (JSON.stringify(before.get(name)) !== JSON.stringify(row)) send(name, row);
  };
  const onResubscribed = (): void => { void refresh().catch(() => undefined); };

  ipcMain.removeHandler(IPC.LEASE_LIST);
  ipcMain.handle(IPC.LEASE_LIST, async () => {
    await refresh().catch(() => undefined);
    return [...rows.values()];
  });

  daemonClient?.on('lease:changed', onChanged);
  daemonClient?.on('events:resubscribed', onResubscribed);

  return () => {
    ipcMain.removeHandler(IPC.LEASE_LIST);
    daemonClient?.removeListener('lease:changed', onChanged);
    daemonClient?.removeListener('events:resubscribed', onResubscribed);
  };
}
