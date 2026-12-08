// The paused-tree list tells "none paused" apart from "could not read".
import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../DaemonClient';

function client(rpc: (method: string) => Promise<unknown>): DaemonClient {
  const c = new DaemonClient('wmux-test-paused-trees', 'token');
  Object.defineProperty(c, 'isConnected', { get: () => true });
  (c as unknown as { rpc: typeof rpc }).rpc = rpc;
  return c;
}

describe('DaemonClient.listPausedTrees', () => {
  it('reads the list, and an older daemon without it as none paused', async () => {
    expect(await client(async () => ({ ok: true, paused: [{ sessionId: 's', at: 1 }] })).listPausedTrees()).toEqual([{ sessionId: 's', at: 1 }]);
    expect(await client(async () => { throw new Error('Unknown method: session.treePausedList'); }).listPausedTrees()).toEqual([]);
  });

  it('answers null after three failed tries, never an empty list', async () => {
    vi.useFakeTimers();
    try {
      const rpc = vi.fn(async () => { throw new Error('RPC timeout'); });
      const pending = client(rpc).listPausedTrees();
      await vi.runAllTimersAsync();
      expect(await pending).toBeNull();
      expect(rpc).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
