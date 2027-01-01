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
      ['daemon.push.relayTest', {}, { timeoutMs: 60_000 }],
    ]);
    stop();
    expect(handlers.size).toBe(0);
  });

  it('★ a save that fails logs no secret', async () => {
    const out = (['log', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    registerPushRelayHandlers(() => client());
    rpc.mockRejectedValue(new Error('RPC timeout: daemon.push.relaySave (15000ms)'));
    await expect(handlers.get(IPC.PUSH_RELAY_SAVE)!({}, { relayUrl: 'https://mine.example', relaySecret: SECRET })).rejects.toThrow('RPC timeout');
    registerPushRelayHandlers(() => client(false));
    await expect(handlers.get(IPC.PUSH_RELAY_SAVE)!({}, { relayUrl: 'https://mine.example', relaySecret: SECRET })).rejects.toThrow('not connected');
    const said = JSON.stringify(out.map((spy) => spy.mock.calls));
    expect(said).toContain(IPC.PUSH_RELAY_SAVE);
    expect(said).not.toContain(SECRET);
    for (const spy of out) spy.mockRestore();
  });
});
