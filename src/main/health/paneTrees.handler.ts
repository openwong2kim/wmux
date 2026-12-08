// The daemon's pane trees (shared/paneTreeUsage) in main: the latest
// `health.paneTrees` snapshot, which machineHealth.handler merges into the
// Fleet line, and the paused panes, relayed to the renderer with the size main
// last saw of each tree. The owner's Pause, Resume and Stop come in over IPC
// and go to the daemon's first-party RPCs from here only.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';
import {
  isPaneTreeAction,
  type PaneTreeAction,
  type PaneTreePausedEvent,
  type PaneTreePausedInfo,
  type PaneTreeUsageSnapshot,
} from '../../shared/paneTreeUsage';
import type { DaemonClient } from '../DaemonClient';

/** A Pause / Resume / Stop request as the renderer sends it, or null when it is
 *  not one: an unknown action, or an id that is not a local pane's session
 *  (a remote pane's synthetic `remote:` key never reaches the daemon). */
export function parsePaneTreeAct(action: unknown, ptyId: unknown): { action: PaneTreeAction; sessionId: string } | null {
  if (!isPaneTreeAction(action)) return null;
  if (typeof ptyId !== 'string' || ptyId.length === 0 || ptyId.length > 200 || ptyId.startsWith('remote:')) return null;
  return { action, sessionId: ptyId };
}

type Usage = { bytes: number; count: number };

function infoOf(paused: { at: number; by?: 'auto' }, usage: Usage | undefined): PaneTreePausedInfo {
  return { at: paused.at, ...(paused.by === 'auto' ? { by: 'auto' as const } : {}), ...(usage ?? {}) };
}

export function registerPaneTreeHandlers(
  daemonClient: DaemonClient | undefined,
  getWindow: () => BrowserWindow | null,
  onTrees: () => void,
): { latest: () => PaneTreeUsageSnapshot | null; dispose: () => void } {
  let latest: PaneTreeUsageSnapshot | null = null;
  const lastUsage = new Map<string, Usage>();
  const paused = new Map<string, PaneTreePausedInfo>();

  const send = (ptyId: string, info: PaneTreePausedInfo | null): void => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.PANE_TREE_PAUSED_CHANGED, { ptyId, paused: info });
  };

  const onSnapshot = (snapshot: PaneTreeUsageSnapshot): void => {
    if (!snapshot || !Array.isArray(snapshot.panes)) return;
    latest = snapshot;
    for (const p of snapshot.panes) {
      lastUsage.set(p.sessionId, { bytes: p.bytes, count: p.count });
      const was = paused.get(p.sessionId);
      if (was && (was.bytes !== p.bytes || was.count !== p.count)) {
        const next = { ...was, bytes: p.bytes, count: p.count };
        paused.set(p.sessionId, next);
        send(p.sessionId, next);
      }
    }
    onTrees();
  };
  const onPaused = ({ sessionId, data }: { sessionId: string; data: PaneTreePausedEvent }): void => {
    if (!sessionId || !data) return;
    if (data.paused) {
      const info = infoOf(data.paused, lastUsage.get(sessionId));
      paused.set(sessionId, info);
      send(sessionId, info);
    } else {
      paused.delete(sessionId);
      send(sessionId, null);
    }
  };
  const onGone = ({ sessionId }: { sessionId: string }): void => {
    lastUsage.delete(sessionId);
    if (paused.delete(sessionId)) send(sessionId, null);
  };
  const onDisconnected = (): void => {
    latest = null;
    onTrees();
  };

  ipcMain.removeHandler(IPC.PANE_TREE_PAUSED_LIST);
  ipcMain.handle(IPC.PANE_TREE_PAUSED_LIST, async () => {
    const entries = daemonClient ? await daemonClient.listPausedTrees() : [];
    paused.clear();
    for (const e of entries) {
      if (e && typeof e.sessionId === 'string' && typeof e.at === 'number') paused.set(e.sessionId, infoOf(e, lastUsage.get(e.sessionId)));
    }
    return [...paused].map(([ptyId, info]) => ({ ptyId, paused: info }));
  });
  ipcMain.removeHandler(IPC.PANE_TREE_ACT);
  ipcMain.handle(IPC.PANE_TREE_ACT, async (_event, action: unknown, ptyId: unknown) => {
    const req = parsePaneTreeAct(action, ptyId);
    if (!req) return { ok: false, code: 'bad_request' };
    if (!daemonClient) return { ok: false, code: 'daemon_unavailable' };
    return daemonClient.paneTreeAct(req.action, req.sessionId);
  });

  if (daemonClient) {
    daemonClient.on('paneTrees:changed', onSnapshot);
    daemonClient.on('treePaused:changed', onPaused);
    daemonClient.on('session:destroyed', onGone);
    daemonClient.on('disconnected', onDisconnected);
  }

  return {
    latest: () => latest,
    dispose: () => {
      ipcMain.removeHandler(IPC.PANE_TREE_PAUSED_LIST);
      ipcMain.removeHandler(IPC.PANE_TREE_ACT);
      if (daemonClient) {
        daemonClient.removeListener('paneTrees:changed', onSnapshot);
        daemonClient.removeListener('treePaused:changed', onPaused);
        daemonClient.removeListener('session:destroyed', onGone);
        daemonClient.removeListener('disconnected', onDisconnected);
      }
    },
  };
}
