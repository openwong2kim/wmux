// IPC for machine health (main/health/machineHealth.ts): Fleet reads the
// latest sample and is pushed each one that reads differently; Settings reads
// and writes the spawn policy (main/health/spawnGate.ts). Registering starts
// the sampler, which the fan-out gate reads too.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../../shared/constants';
import { getMachineHealth, onMachineHealthChange, startMachineHealth } from '../../health/machineHealth';
import { loadMachineHealthSpawnPolicy, setMachineHealthSpawnPolicy } from '../../health/spawnGate';
import { wrapHandler } from '../wrapHandler';

export function registerMachineHealthHandlers(getWindow: () => BrowserWindow | null): () => void {
  const stopSampling = startMachineHealth();
  const offChange = onMachineHealthChange((snapshot) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.MACHINE_HEALTH_UPDATE, snapshot);
  });
  ipcMain.handle(IPC.MACHINE_HEALTH_GET, wrapHandler(IPC.MACHINE_HEALTH_GET, () => getMachineHealth()));
  ipcMain.handle(IPC.MACHINE_HEALTH_POLICY_GET, wrapHandler(IPC.MACHINE_HEALTH_POLICY_GET, () => loadMachineHealthSpawnPolicy()));
  ipcMain.handle(
    IPC.MACHINE_HEALTH_POLICY_SET,
    wrapHandler(IPC.MACHINE_HEALTH_POLICY_SET, (_event: Electron.IpcMainInvokeEvent, value: unknown) => setMachineHealthSpawnPolicy(value)),
  );
  return () => {
    offChange();
    stopSampling();
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_GET);
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_POLICY_GET);
    ipcMain.removeHandler(IPC.MACHINE_HEALTH_POLICY_SET);
  };
}
