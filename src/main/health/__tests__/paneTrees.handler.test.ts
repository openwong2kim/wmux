// The renderer's Pause / Resume / Stop reach the daemon only as a known act on
// a local pane's session; a paused pane is relayed with the size main last saw.
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const sent: Array<[string, unknown]> = [];
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); }),
    removeHandler: vi.fn((channel: string) => { handlers.delete(channel); }),
  },
}));

import { IPC } from '../../../shared/constants';
import type { DaemonClient } from '../../DaemonClient';
import { parsePaneTreeAct, registerPaneTreeHandlers } from '../paneTrees.handler';

type Entry = { sessionId: string; at: number; by?: 'auto' };
function setup() {
  const daemon = Object.assign(new EventEmitter(), {
    paneTreeAct: vi.fn(async () => ({ ok: true as const })),
    listPausedTrees: vi.fn(async (): Promise<Entry[] | null> => [{ sessionId: 's1', at: 5, by: 'auto' }]),
  });
  const win = { isDestroyed: () => false, webContents: { send: (ch: string, payload: unknown) => { sent.push([ch, payload]); } } };
  const onTrees = vi.fn();
  const reg = registerPaneTreeHandlers(daemon as unknown as DaemonClient, () => win as never, onTrees);
  return { daemon, reg, onTrees };
}

beforeEach(() => { handlers.clear(); sent.length = 0; });

describe('pane tree acts from the renderer', () => {
  it('refuses an unknown act, a remote pane and a non-string id', () => {
    expect(parsePaneTreeAct('kill', 's1')).toBeNull();
    expect(parsePaneTreeAct('pause', 'remote:host:s1')).toBeNull();
    expect(parsePaneTreeAct('pause', 42)).toBeNull();
    expect(parsePaneTreeAct('pause', '')).toBeNull();
    expect(parsePaneTreeAct('stop', 's1')).toEqual({ action: 'stop', sessionId: 's1' });
  });

  it('sends a valid act to the daemon and nothing for a bad one', async () => {
    const { daemon } = setup();
    const act = handlers.get(IPC.PANE_TREE_ACT)!;
    expect(await act({}, 'signal', 's1')).toEqual({ ok: false, code: 'bad_request' });
    expect(daemon.paneTreeAct).not.toHaveBeenCalled();
    expect(await act({}, 'pause', 's1')).toEqual({ ok: true });
    expect(daemon.paneTreeAct).toHaveBeenCalledWith('pause', 's1');
  });

  it('relays a pause with the size last seen, and its end', async () => {
    const { daemon, reg, onTrees } = setup();
    daemon.emit('paneTrees:changed', { pressure: 'critical', metric: 'footprint', sampledAt: 1, panes: [{ sessionId: 's1', bytes: 300, count: 4, detached: 0, unread: 0 }] });
    expect(onTrees).toHaveBeenCalled();
    expect(reg.latest()?.panes).toHaveLength(1);
    daemon.emit('treePaused:changed', { sessionId: 's1', data: { paused: { at: 9 } } });
    expect(sent.at(-1)).toEqual([IPC.PANE_TREE_PAUSED_CHANGED, { ptyId: 's1', paused: { at: 9, bytes: 300, count: 4 } }]);
    daemon.emit('treePaused:changed', { sessionId: 's1', data: { paused: null, reason: 'resumed' } });
    expect(sent.at(-1)).toEqual([IPC.PANE_TREE_PAUSED_CHANGED, { ptyId: 's1', paused: null }]);
    expect(await handlers.get(IPC.PANE_TREE_PAUSED_LIST)!({})).toEqual([{ ptyId: 's1', paused: { at: 5, by: 'auto', bytes: 300, count: 4 } }]);
  });

  it('keeps a pause event that lands while the list is read, and the set when the read fails', async () => {
    const { daemon } = setup();
    let release: (v: Entry[]) => void = () => undefined;
    daemon.listPausedTrees.mockImplementationOnce(() => new Promise<Entry[]>((r) => { release = r; }));
    const pending = handlers.get(IPC.PANE_TREE_PAUSED_LIST)!({}) as Promise<unknown>;
    daemon.emit('treePaused:changed', { sessionId: 's2', data: { paused: { at: 7 } } });
    daemon.emit('treePaused:changed', { sessionId: 's1', data: { paused: null, reason: 'resumed' } });
    release([{ sessionId: 's1', at: 5 }]);
    expect(await pending).toEqual([{ ptyId: 's2', paused: { at: 7 } }]);
    daemon.listPausedTrees.mockResolvedValueOnce(null);
    expect(await handlers.get(IPC.PANE_TREE_PAUSED_LIST)!({})).toEqual([{ ptyId: 's2', paused: { at: 7 } }]);
  });

  it('reads the list again after the events resubscribe, pushing removals', async () => {
    const { daemon } = setup();
    daemon.emit('treePaused:changed', { sessionId: 's9', data: { paused: { at: 1 } } });
    daemon.listPausedTrees.mockResolvedValueOnce([{ sessionId: 's1', at: 5 }]);
    sent.length = 0;
    daemon.emit('events:resubscribed');
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 5_000 });
    expect(sent).toEqual([
      [IPC.PANE_TREE_PAUSED_CHANGED, { ptyId: 's9', paused: null }],
      [IPC.PANE_TREE_PAUSED_CHANGED, { ptyId: 's1', paused: { at: 5 } }],
    ]);
  });
});
