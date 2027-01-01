import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../../../shared/constants';
import type { DaemonClient } from '../../../DaemonClient';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, input?: unknown) => Promise<unknown>>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, input?: unknown) => Promise<unknown>) => { handlers.set(channel, fn); },
    removeHandler: (channel: string) => { handlers.delete(channel); },
  },
}));

import { registerPushRelayHandlers } from '../pushRelay.handler';

const SECRET = 'a-secret-nobody-may-see';
const rpc = vi.fn();
const client = (isConnected = true): DaemonClient => ({ isConnected, rpc }) as unknown as DaemonClient;

beforeEach(() => { handlers.clear(); rpc.mockReset(); });

describe('the push relay\'s calls through main', () => {
  it('passes on only what each call is for, and gives the test its time', async () => {
    const stop = registerPushRelayHandlers(() => client());
    rpc.mockResolvedValue({ ok: true });
    await handlers.get(IPC.PUSH_RELAY_SAVE)!({}, { relayUrl: 'https://mine.example', relaySecret: SECRET, other: 1 });
    await handlers.get(IPC.PUSH_RELAY_SAVE)!({}, { relayUrl: 'https://mine.example', relaySecret: undefined });
    await handlers.get(IPC.PUSH_RELAY_SET_ON)!({}, { on: false });
    await handlers.get(IPC.PUSH_RELAY_TEST)!({}, { test: 'x' });
    expect(rpc.mock.calls).toEqual([
      ['daemon.push.relaySave', { relayUrl: 'https://mine.example', relaySecret: SECRET }, {}],
      ['daemon.push.relaySave', { relayUrl: 'https://mine.example' }, {}],
      ['daemon.push.relaySetOn', { on: false }, {}],
      ['daemon.push.relayTest', {}, { timeoutMs: 120_000 }],
    ]);
    stop();
    expect(handlers.size).toBe(0);
  });

  it('tells an older daemon from one that does not answer', async () => {
    registerPushRelayHandlers(() => client());
    rpc.mockRejectedValueOnce(new Error('Unknown method: daemon.push.relayStatus'));
    expect(await handlers.get(IPC.PUSH_RELAY_STATUS)!({})).toBe('older-daemon');
  });

  it('★ a save that fails logs no secret', async () => {
    // wrapHandler writes its line for a failed call there.
    const out = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    registerPushRelayHandlers(() => client());
    rpc.mockRejectedValue(new Error('RPC timeout: daemon.push.relaySave (15000ms)'));
    await expect(handlers.get(IPC.PUSH_RELAY_SAVE)!({}, { relayUrl: 'https://mine.example', relaySecret: SECRET })).rejects.toThrow('RPC timeout');
    registerPushRelayHandlers(() => client(false));
    await expect(handlers.get(IPC.PUSH_RELAY_SAVE)!({}, { relayUrl: 'https://mine.example', relaySecret: SECRET })).rejects.toThrow('not connected');
    const said = JSON.stringify(out.mock.calls);
    out.mockRestore();
    expect(said).toContain(IPC.PUSH_RELAY_SAVE);
    expect(said).not.toContain(SECRET);
  });
});
