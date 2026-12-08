// IPC for machine health (main/health/machineHealth.ts): Fleet reads the
// latest sample and is pushed each one that reads differently; Settings reads
// and writes the spawn policy and auto-pause (main/health/spawnGate.ts).
// Registering starts the sampler, which the fan-out gate reads too. The
// daemon's pane trees (main/health/paneTrees.handler.ts) ride along on the
// sample while they are fresh.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../../shared/constants';
import { MACHINE_HEALTH_PANES_STALE_MS, withPaneTrees, type MachineHealthSnapshot } from '../../../shared/machineHealth';
import { getMachineHealth, onMachineHealthChange, startMachineHealth } from '../../health/machineHealth';
import { registerPaneTreeHandlers } from '../../health/paneTrees.handler';
import {
  loadMachineHealthAutoPause,
  loadMachineHealthSpawnPolicy,
  setMachineHealthAutoPause,
  setMachineHealthSpawnPolicy,
} from '../../health/spawnGate';
import type { DaemonClient } from '../../DaemonClient';
import { wrapHandler } from '../wrapHandler';

export function registerMachineHealthHandlers(getWindow: () => BrowserWindow | null, daemonClient?: DaemonClient): () => void {
  const stopSampling = startMachineHealth();
  const current = (): MachineHealthSnapshot => withPaneTrees(getMachineHealth(), paneTrees.latest(), Date.now());
  let pushedKey = '';
  const push = (): void => {
    const snapshot = current();
    const key = JSON.stringify([snapshot.state, snapshot.swapUsedBytes, snapshot.top, snapshot.hog, snapshot.panes?.panes]);
    if (key === pushedKey) return;
    pushedKey = key;
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.MACHINE_HEALTH_UPDATE, snapshot);
  };
  const paneTrees = registerPaneTreeHandlers(daemonClient, getWindow, push);
  const offChange = onMachineHealthChange(push);
  // Pane trees a hung daemon stopped sending go stale without any event.
  const staleTimer = setInterval(push, MACHINE_HEALTH_PANES_STALE_MS / 2);
  staleTimer.unref?.();
  ipcMain.handle(IPC.MACHINE_HEALTH_GET, wrapHandler(IPC.MACHINE_HEALTH_GET, () => current()));
  ipcMain.handle(IPC.MACHINE_HEALTH_POLICY_GET, wrapHandler(IPC.MACHINE_HEALTH_POLICY_GET, () => loadMachineHealthSpawnPolicy()));
  ipcMain.handle(
    IPC.MACHINE_HEALTH_POLICY_SET,
    wrapHandler(IPC.MACHINE_HEALTH_POLICY_SET, (_event: Electron.IpcMainInvokeEvent, value: unknown) => setMachineHealthSpawnPolicy(value)),
  );
  ipcMain.handle(IPC.MACHINE_HEALTH_AUTO_PAUSE_GET, wrapHandler(IPC.MACHINE_HEALTH_AUTO_PAUSE_GET, () => loadMachineHealthAutoPause()));
  ipcMain.handle(
    IPC.MACHINE_HEALTH_AUTO_PAUSE_SET,
    wrapHandler(IPC.MACHINE_HEALTH_AUTO_PAUSE_SET, (_event: Electron.IpcMainInvokeEvent, value: unknown) => setMachineHealthAutoPause(value)),
  );
  return () => {
    offChange();
    clearInterval(staleTimer);
    paneTrees.dispose();
    stopSampling();
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_GET);
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_POLICY_GET);
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_POLICY_SET);
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_AUTO_PAUSE_GET);
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_AUTO_PAUSE_SET);
  };
}
