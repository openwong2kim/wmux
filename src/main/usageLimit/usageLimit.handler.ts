// IPC for pane usage-limit holds (shared/usageLimit). The daemon owns the
// state; this relays its changes to the renderer (and main's mirror), answers
// the renderer's boot list, and forwards the renderer's edits.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';
import type { PaneUsageLimit, PaneUsageLimitPatch } from '../../shared/usageLimit';
import type { DaemonClient } from '../DaemonClient';
import { LAUNCH_ACCOUNTS } from '../account/launchAccounts';
import {
  forgetPaneUsage,
  notePaneUsageLimit,
  paneUsageWindows,
  replacePaneUsageLimits,
  setQuotaResetReader,
  setPaneUsageWindowsListener,
  setUsageLimitResetFiller,
} from './paneUsageLimits';

/** Agents whose quota sensor can name the reset time a held pane's limit row left out. */
const quotaResetSources = Object.values(LAUNCH_ACCOUNTS).filter((p) => p.exhaustedResetAt);

export function registerUsageLimitHandlers(
  daemonClient: DaemonClient | undefined,
  getWindow: () => BrowserWindow | null,
): () => void {
  const onChanged = (payload: { sessionId: string; limit: PaneUsageLimit | null }): void => {
    notePaneUsageLimit(payload.sessionId, payload.limit);
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.USAGE_LIMIT_CHANGED, { ptyId: payload.sessionId, limit: payload.limit });
    }
  };
  const onGone = (payload: { sessionId: string }): void => forgetPaneUsage(payload.sessionId);
  // The whole map, and only when it changed: a sample that moves nothing sends nothing.
  let lastWindows = '';
  const sendWindows = (): void => {
    const windows = paneUsageWindows();
    const json = JSON.stringify(windows);
    if (json === lastWindows) return;
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    lastWindows = json;
    win.webContents.send(IPC.USAGE_LIMIT_WINDOWS, windows);
  };
  setPaneUsageWindowsListener(sendWindows);

  ipcMain.removeHandler(IPC.USAGE_LIMIT_LIST);
  ipcMain.handle(IPC.USAGE_LIMIT_LIST, async () => {
    const list = daemonClient ? await daemonClient.listUsageLimits() : [];
    replacePaneUsageLimits(list);
    return list;
  });
  ipcMain.removeHandler(IPC.USAGE_LIMIT_WINDOWS_LIST);
  ipcMain.handle(IPC.USAGE_LIMIT_WINDOWS_LIST, () => paneUsageWindows());
  ipcMain.removeHandler(IPC.USAGE_LIMIT_UPDATE);
  ipcMain.handle(IPC.USAGE_LIMIT_UPDATE, async (_event, args: { ptyId?: unknown; patch?: unknown }) => {
    if (!daemonClient || typeof args?.ptyId !== 'string' || !args.patch || typeof args.patch !== 'object') return { ok: false };
    const p = args.patch as Record<string, unknown>;
    // Only the renderer's own verbs; a reset time is main's to fill, not the renderer's.
    const patch: PaneUsageLimitPatch = {
      ...(typeof p.autoResume === 'boolean' ? { autoResume: p.autoResume } : {}),
      ...(p.dismiss === true ? { dismiss: true as const } : {}),
      ...(p.resumeNow === true ? { resumeNow: true as const } : {}),
    };
    return { ok: await daemonClient.updateUsageLimit(args.ptyId, patch) };
  });

  if (daemonClient) {
    daemonClient.on('usageLimit:changed', onChanged);
    daemonClient.on('session:died', onGone);
    daemonClient.on('session:destroyed', onGone);
    setUsageLimitResetFiller((ptyId, resetsAt) => { void daemonClient.updateUsageLimit(ptyId, { resetsAt }); });
    for (const p of quotaResetSources) setQuotaResetReader(p.agent, () => p.exhaustedResetAt?.() ?? Promise.resolve(null));
    // A reconnect (or a main restart over a living daemon) starts from the daemon's truth.
    void daemonClient.listUsageLimits().then(replacePaneUsageLimits);
  }

  return () => {
    ipcMain.removeHandler(IPC.USAGE_LIMIT_LIST);
    ipcMain.removeHandler(IPC.USAGE_LIMIT_WINDOWS_LIST);
    ipcMain.removeHandler(IPC.USAGE_LIMIT_UPDATE);
    setUsageLimitResetFiller(null);
    for (const p of quotaResetSources) setQuotaResetReader(p.agent, null);
    setPaneUsageWindowsListener(null);
    if (daemonClient) {
      daemonClient.removeListener('usageLimit:changed', onChanged);
      daemonClient.removeListener('session:died', onGone);
      daemonClient.removeListener('session:destroyed', onGone);
    }
  };
}
