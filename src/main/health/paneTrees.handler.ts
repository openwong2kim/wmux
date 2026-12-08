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

/**
 * The paused set after a list read: the list's answer, except for panes whose
 * pause or resume event arrived after the read began (`changedSince`), which
 * keep what that event said.
 */
export function mergePausedList(
  current: ReadonlyMap<string, PaneTreePausedInfo>,
  listed: ReadonlyMap<string, PaneTreePausedInfo>,
  changedSince: (sessionId: string) => boolean,
): Map<string, PaneTreePausedInfo> {
  const next = new Map<string, PaneTreePausedInfo>();
  for (const [id, info] of listed) if (!changedSince(id)) next.set(id, info);
  for (const [id, info] of current) if (changedSince(id)) next.set(id, info);
  return next;
}

function usageOf(info: PaneTreePausedInfo | undefined): Usage | undefined {
  return info && typeof info.bytes === 'number' && typeof info.count === 'number' ? { bytes: info.bytes, count: info.count } : undefined;
}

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
  let paused = new Map<string, PaneTreePausedInfo>();
  // Each pause event's order, so a list read never undoes a newer event.
  let eventSeq = 0;
  const lastEvent = new Map<string, number>();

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
    lastEvent.set(sessionId, ++eventSeq);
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
    lastEvent.set(sessionId, ++eventSeq);
    if (paused.delete(sessionId)) send(sessionId, null);
  };
  const onDisconnected = (): void => {
    latest = null;
    onTrees();
  };

  /** Read the daemon's paused list, merge it with events newer than the
   *  read, and push every pane whose state changed. A failed read keeps the
   *  set as it is. */
  const refresh = async (): Promise<void> => {
    if (!daemonClient) return;
    const begin = eventSeq;
    const entries = await daemonClient.listPausedTrees();
    if (!entries) return;
    const listed = new Map<string, PaneTreePausedInfo>();
    for (const e of entries) {
      if (e && typeof e.sessionId === 'string' && typeof e.at === 'number') {
        listed.set(e.sessionId, infoOf(e, lastUsage.get(e.sessionId) ?? usageOf(paused.get(e.sessionId))));
      }
    }
    const before = paused;
    paused = mergePausedList(before, listed, (id) => (lastEvent.get(id) ?? 0) > begin);
    for (const id of before.keys()) if (!paused.has(id)) send(id, null);
    for (const [id, info] of paused) if (JSON.stringify(before.get(id)) !== JSON.stringify(info)) send(id, info);
  };
  const onResubscribed = (): void => { void refresh().catch(() => undefined); };

  ipcMain.removeHandler(IPC.PANE_TREE_PAUSED_LIST);
  ipcMain.handle(IPC.PANE_TREE_PAUSED_LIST, async () => {
    await refresh().catch(() => undefined);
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
    daemonClient.on('events:resubscribed', onResubscribed);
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
        daemonClient.removeListener('events:resubscribed', onResubscribed);
      }
    },
  };
}
