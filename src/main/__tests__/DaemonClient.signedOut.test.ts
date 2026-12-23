// The panes the daemon still knows as signed out, asked for once the app connects.
import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../DaemonClient';

function client(answer: () => Promise<unknown>): { c: DaemonClient; rpc: ReturnType<typeof vi.fn> } {
  const c = new DaemonClient('wmux-test-signed-out', 'token');
  const rpc = vi.fn(answer);
  Object.defineProperty(c, 'isConnected', { get: () => true });
  (c as unknown as { rpc: typeof rpc }).rpc = rpc;
  return { c, rpc };
}

describe('DaemonClient.listSignedOutAccounts', () => {
  it('keeps well-formed accounts that have a pane', async () => {
    const good = { agent: 'claude', configDir: null, sessionIds: ['p1'] };
    const { c } = client(async () => ({ accounts: [good, { ...good, agent: 'grok' }, { ...good, configDir: '' }, { ...good, sessionIds: [] }, { agent: 'codex', configDir: '/acc/x', sessionIds: ['p2', 7, ''] }, null] }));
    expect(await c.listSignedOutAccounts()).toEqual([good, { agent: 'codex', configDir: '/acc/x', sessionIds: ['p2'] }]);
  });

  it('is empty, asked once, on a daemon that predates the list', async () => {
    const { c, rpc } = client(async () => { throw new Error('Unknown method: daemon.agentAuth.list'); });
    expect(await c.listSignedOutAccounts()).toEqual([]);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
