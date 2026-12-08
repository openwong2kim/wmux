// The lease list tells "no leases" apart from "could not read".
import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../DaemonClient';

function client(rpc: (method: string) => Promise<unknown>): DaemonClient {
  const c = new DaemonClient('wmux-test-leases', 'token');
  Object.defineProperty(c, 'isConnected', { get: () => true });
  (c as unknown as { rpc: typeof rpc }).rpc = rpc;
  return c;
}

describe('DaemonClient.listLeases', () => {
  it('reads the table, an empty one as authoritative, and an older daemon as none', async () => {
    const row = { name: 'sim', holder: null, grantedAt: 1, ttlSec: 60, rev: 'b:1', waiters: [] };
    expect(await client(async () => ({ ok: true, bootId: 'b', rows: [row], lastReleases: [] })).listLeases()).toEqual([row]);
    expect(await client(async () => ({ ok: true, bootId: 'b', rows: [], lastReleases: [] })).listLeases()).toEqual([]);
    expect(await client(async () => { throw new Error('Unknown method: daemon.lease.listV1'); }).listLeases()).toEqual([]);
  });

  it('answers null after three failed tries, never an empty list', async () => {
    vi.useFakeTimers();
    try {
      const rpc = vi.fn(async () => { throw new Error('rate limited (global)'); });
      const pending = client(rpc).listLeases();
      await vi.runAllTimersAsync();
      expect(await pending).toBeNull();
      expect(rpc).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
