// Main's copy of the lease table: events relayed, a list read merged with
// events newer than it, and a re-read after the events resubscribe.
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
import type { LeaseRow } from '../../../shared/leases';
import type { DaemonClient } from '../../DaemonClient';
import { registerLeaseHandlers } from '../lease.handler';

const row = (name: string, holder: string): LeaseRow => ({
  name, holder: { ptyId: holder, workspaceId: 'ws' }, grantedAt: 1, ttlSec: 60, rev: `b:${name}`, waiters: [],
});

function setup() {
  const daemon = Object.assign(new EventEmitter(), {
    listLeases: vi.fn(async (): Promise<LeaseRow[] | null> => [row('sim', 'p1')]),
  });
  const win = { isDestroyed: () => false, webContents: { send: (ch: string, payload: unknown) => { sent.push([ch, payload]); } } };
  const dispose = registerLeaseHandlers(daemon as unknown as DaemonClient, () => win as never);
  return { daemon, dispose };
}

const list = () => handlers.get(IPC.LEASE_LIST)!({}) as Promise<LeaseRow[]>;

beforeEach(() => { handlers.clear(); sent.length = 0; });

describe('lease handlers', () => {
  it('relays a change and answers the list', async () => {
    const { daemon } = setup();
    expect(await list()).toEqual([row('sim', 'p1')]);
    daemon.emit('lease:changed', { name: 'gpu', row: row('gpu', 'p2') });
    expect(sent.at(-1)).toEqual([IPC.LEASE_CHANGED, { name: 'gpu', row: row('gpu', 'p2') }]);
    daemon.listLeases.mockResolvedValueOnce([]);
    // A successful empty list (a restarted daemon) clears the table.
    expect(await list()).toEqual([]);
  });

  it('keeps an event that lands while the list is read, and the table when the read fails', async () => {
    const { daemon } = setup();
    let release: (v: LeaseRow[]) => void = () => undefined;
    daemon.listLeases.mockImplementationOnce(() => new Promise<LeaseRow[]>((r) => { release = r; }));
    const pending = list();
    daemon.emit('lease:changed', { name: 'gpu', row: row('gpu', 'p2') });
    daemon.emit('lease:changed', { name: 'sim', row: null });
    release([row('sim', 'p1')]);
    expect(await pending).toEqual([row('gpu', 'p2')]);
    daemon.listLeases.mockResolvedValueOnce(null);
    expect(await list()).toEqual([row('gpu', 'p2')]);
  });

  it('reads the table again after the events resubscribe, pushing removals', async () => {
    const { daemon, dispose } = setup();
    daemon.emit('lease:changed', { name: 'old', row: row('old', 'p9') });
    daemon.listLeases.mockResolvedValueOnce([row('sim', 'p1')]);
    sent.length = 0;
    daemon.emit('events:resubscribed');
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 5_000 });
    expect(sent).toEqual([
      [IPC.LEASE_CHANGED, { name: 'old', row: null }],
      [IPC.LEASE_CHANGED, { name: 'sim', row: row('sim', 'p1') }],
    ]);
    dispose();
    expect(daemon.listenerCount('events:resubscribed')).toBe(0);
  });
});
