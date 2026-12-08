// IPC for idle rises (usage/idleRise.ts): the Accounts page reads every
// account's records with their copy-ready report and is told when they change;
// the renderer says when a pane was moved to another account in place.

import { app, ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../../shared/constants';
import type { IdleRiseList } from '../../../shared/idleRise';
import { getWmuxDir } from '../../../daemon/config';
import { getAccountStore } from '../../account/accountStore';
import { idleRiseReport, idleRiseTracker } from '../../usage/idleRise';
import { setUsageTrailChangeListener } from '../../usage/usageTrailStore';
import { wrapHandler } from '../wrapHandler';

let started = false;

/** Load the records and start judging trails, once per process. */
function startTracker(): void {
  if (started) return;
  started = true;
  idleRiseTracker.attach(getWmuxDir());
  setUsageTrailChangeListener((key, samples) => idleRiseTracker.noteTrail(key, samples));
}

function accountLabel(key: string): string {
  if (key === 'default') return 'Default sign-in';
  return getAccountStore().getAccount(key)?.name ?? key;
}

/** Records of the default sign-in and of accounts still registered. */
export function idleRiseList(version: string): IdleRiseList {
  const records: IdleRiseList['records'] = {};
  for (const [key, list] of Object.entries(idleRiseTracker.all())) {
    if (key !== 'default' && !getAccountStore().getAccount(key)) continue;
    records[key] = list.map((r) => ({ ...r, report: idleRiseReport(r, accountLabel(key), version) }));
  }
  return { records };
}

export function registerIdleRiseHandlers(getWindow: () => BrowserWindow | null): () => void {
  startTracker();
  idleRiseTracker.onChange(() => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.IDLE_RISE_UPDATE);
  });
  ipcMain.handle(IPC.IDLE_RISE_LIST, wrapHandler(IPC.IDLE_RISE_LIST, () => idleRiseList(app.getVersion())));
  ipcMain.on(IPC.IDLE_RISE_PANE_MOVED, (_event, ptyId: unknown) => {
    if (typeof ptyId === 'string' && ptyId) idleRiseTracker.notePaneAccountUnknown(ptyId);
  });
  return () => {
    idleRiseTracker.onChange(null);
    ipcMain.removeHandler(IPC.IDLE_RISE_LIST);
    ipcMain.removeAllListeners(IPC.IDLE_RISE_PANE_MOVED);
  };
}
