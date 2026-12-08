// lease.* on main's pipe: who the holder is, and what reaches the daemon.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { registerLeaseRpc } from '../lease.rpc';
import { LEASE_RPC } from '../../../../shared/leases';
import type { RpcContext } from '../../../../shared/rpc';

type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<unknown>;

const local = { origin: 'local' } as RpcContext;

let handlers: Map<string, Handler>;
let daemon: { isConnected: boolean; rpc: ReturnType<typeof vi.fn> };

beforeEach(() => {
  handlers = new Map();
  daemon = { isConnected: true, rpc: vi.fn(async () => ({ ok: true, bootId: 'b1', granted: true, rev: 'b1:1' })) };
  const router = { register: (m: string, h: Handler) => handlers.set(m, h) };
  registerLeaseRpc(router as never, () => null, {
    getDaemonClient: () => daemon as never,
    resolvePtyWorkspace: async (pty) => ({ 'pty-a': 'ws-a', 'pty-b': 'ws-b' } as Record<string, string>)[pty] ?? null,
    paneTagOf: (pty) => (pty === 'pty-a' ? '#w1-1' : null),
  });
});

const call = (method: string, p: Record<string, unknown>, ctx: RpcContext = local) =>
  handlers.get(method)!(p, ctx) as Promise<{ ok?: boolean; error?: { code: string } } & Record<string, unknown>>;

describe('lease.claim / lease.release', () => {
  it('forwards the calling pane as the holder, never a holder from params', async () => {
    await call('lease.claim', { name: 'sim', ttlSec: 60, waitSec: 30, senderPtyId: 'pty-a', holderPtyId: 'pty-b' });
    expect(daemon.rpc).toHaveBeenCalledWith(LEASE_RPC.claim, { name: 'sim', holderPtyId: 'pty-a', ttlSec: 60, waitSec: 30 });
    await call('lease.release', { name: 'sim', rev: 'b1:1', force: true, senderPtyId: 'pty-a' });
    expect(daemon.rpc).toHaveBeenLastCalledWith(LEASE_RPC.release, { name: 'sim', holderPtyId: 'pty-a', rev: 'b1:1', force: true });
  });

  it('refuses a caller with no pane: none given, unresolvable, a brain, a bot, a hosted plugin, a remote PC', async () => {
    for (const [p, ctx] of [
      [{ name: 'sim' }, local],
      [{ name: 'sim', senderPtyId: 'pty-ghost' }, local],
      [{ name: 'sim', senderPtyId: 'pty-a' }, { origin: 'local', commanderWorkspace: 'ws-a' }],
      [{ name: 'sim', senderPtyId: 'pty-a' }, { origin: 'local', bot: { botId: 'b' } }],
      [{ name: 'sim', senderPtyId: 'pty-a' }, { origin: 'local', hostedWorkspace: 'ws-a' }],
      [{ name: 'sim', senderPtyId: 'pty-a' }, { origin: 'remote' }],
    ] as [Record<string, unknown>, RpcContext][]) {
      expect(await call('lease.claim', p, ctx)).toMatchObject({ ok: false });
    }
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('a bound pane claim is the holder; a sender that disagrees, another workspace or a stale claim is refused', async () => {
    await call('lease.claim', { name: 'sim' }, { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-a', ptyId: 'pty-a' } } as RpcContext);
    expect(daemon.rpc).toHaveBeenLastCalledWith(LEASE_RPC.claim, { name: 'sim', holderPtyId: 'pty-a' });
    daemon.rpc.mockClear();
    for (const ctx of [
      { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-a', ptyId: 'pty-a' } },
      { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-b' } },
      { origin: 'local', workspaceClaim: { kind: 'stale' } },
    ] as RpcContext[]) {
      expect(await call('lease.claim', { name: 'sim', senderPtyId: ctx.workspaceClaim?.kind === 'bound' && ctx.workspaceClaim.ptyId ? 'pty-b' : 'pty-a' }, ctx))
        .toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    }
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('a fenced bot worker is a real pane and may hold a lease', async () => {
    await call('lease.claim', { name: 'sim', senderPtyId: 'pty-a' }, { origin: 'local', fencedWorker: true } as RpcContext);
    expect(daemon.rpc).toHaveBeenCalledWith(LEASE_RPC.claim, { name: 'sim', holderPtyId: 'pty-a' });
  });

  it('an older daemon without leases answers with a clear error, and a missing daemon is unavailable', async () => {
    daemon.rpc.mockRejectedValueOnce(new Error('Unknown method: daemon.lease.claimV1'));
    expect(await call('lease.claim', { name: 'sim', senderPtyId: 'pty-a' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    daemon.isConnected = false;
    expect(await call('lease.claim', { name: 'sim', senderPtyId: 'pty-a' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
  });
});

describe('lease.list', () => {
  it('is open to any caller and tags known panes', async () => {
    daemon.rpc.mockResolvedValueOnce({
      ok: true,
      bootId: 'b1',
      lastReleases: [],
      rows: [{ name: 'sim', holder: { ptyId: 'pty-a', workspaceId: 'ws-a' }, waiters: [{ ptyId: 'pty-b', workspaceId: 'ws-b', since: 1, expiresAt: 2 }], grantedAt: 0, ttlSec: 600, rev: 'b1:1' }],
    });
    const res = await call('lease.list', { name: 'sim' }, { origin: 'local', commanderWorkspace: 'ws-z' } as RpcContext);
    expect(daemon.rpc).toHaveBeenCalledWith(LEASE_RPC.list, { name: 'sim' });
    expect(res).toMatchObject({
      rows: [{ holder: { ptyId: 'pty-a', paneTag: '#w1-1' }, waiters: [{ ptyId: 'pty-b' }] }],
    });
    expect((res.rows as { waiters: Record<string, unknown>[] }[])[0].waiters[0]).not.toHaveProperty('paneTag');
  });
});
