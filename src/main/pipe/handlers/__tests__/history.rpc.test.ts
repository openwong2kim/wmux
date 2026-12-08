// history.search on main's pipe: who the caller is, which panes reach the daemon.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { registerHistoryRpc } from '../history.rpc';
import { ClosedPanes } from '../../../history/closedPanes';
import { DAEMON_HISTORY_SEARCH, HISTORY_RPC } from '../../../../shared/historySearch';
import type { RpcContext } from '../../../../shared/rpc';
import type { WorkspaceListEntry } from '../../../../shared/workspaceMirror';

type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<unknown>;

const claimA = { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-a', ptyId: 'pty-a' } } as RpcContext;

let handlers: Map<string, Handler>;
let daemon: { isConnected: boolean; rpc: ReturnType<typeof vi.fn> };
let entries: WorkspaceListEntry[] | null;
let restored: boolean;
let listeners: Array<() => void>;

const ws = (id: string, ptyIds?: string[]) => ({ id, name: id, ...(ptyIds ? { ptyIds } : {}) }) as WorkspaceListEntry;
const push = (next: WorkspaceListEntry[] | null, isRestored = true) => {
  entries = next;
  restored = isRestored;
  for (const l of listeners) l();
};

beforeEach(() => {
  handlers = new Map();
  listeners = [];
  entries = null;
  restored = false;
  daemon = { isConnected: true, rpc: vi.fn(async () => ({ ok: true, mode: 'search', results: [] })) };
  const router = { register: (m: string, h: Handler) => handlers.set(m, h) };
  registerHistoryRpc(router as never, {
    getDaemonClient: () => daemon as never,
    mirror: {
      getEntries: () => entries,
      isSessionLoadSettled: () => restored,
      onSnapshot: (l) => { listeners.push(l); return () => undefined; },
    },
    closedPanes: new ClosedPanes(() => 1_000),
  });
});

const call = (p: Record<string, unknown>, ctx: RpcContext = claimA) =>
  handlers.get(HISTORY_RPC.search)!(p, ctx) as Promise<{ ok?: boolean; error?: { code: string } }>;

describe('history.search caller', () => {
  it('forwards the claimed workspace with its live and closed panes, never a workspace or pane from params', async () => {
    push([ws('ws-a', ['pty-a', 'pty-a2', 'pty-gone']), ws('ws-b', ['pty-b'])]);
    push([ws('ws-a', ['pty-a', 'pty-a2']), ws('ws-b', ['pty-b'])]);
    await call({ query: 'jwt', limit: 5, scope: 'turns', workspaceId: 'ws-b', senderPtyId: 'pty-b', live: ['pty-b'], closed: ['pty-b'] });
    expect(daemon.rpc).toHaveBeenCalledWith(DAEMON_HISTORY_SEARCH, {
      workspaceId: 'ws-a', live: ['pty-a', 'pty-a2'], closed: ['pty-gone'], query: 'jwt', limit: 5, scope: 'turns',
    }, expect.anything());
  });

  it('refuses no claim, a paneless claim, a browser-only claim, a stale claim and a remote caller', async () => {
    push([ws('ws-a', ['pty-a'])]);
    for (const ctx of [
      { origin: 'local' },
      { origin: 'local', commanderWorkspace: 'ws-a' },
      { origin: 'local', hostedWorkspace: 'ws-a' },
      { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-a' } },
      { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-a', ptyId: 'pty-a', browserOnly: true } },
      { origin: 'local', workspaceClaim: { kind: 'stale' } },
      { origin: 'remote', workspaceClaim: { kind: 'bound', workspaceId: 'ws-a', ptyId: 'pty-a' } },
    ] as RpcContext[]) {
      expect(await call({ query: 'jwt', senderPtyId: 'pty-a' }, ctx)).toMatchObject({ ok: false });
    }
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('refuses a bot and a commander even when the call carries a pane claim', async () => {
    push([ws('ws-a', ['pty-a'])]);
    const bound = { kind: 'bound', workspaceId: 'ws-a', ptyId: 'pty-a' };
    for (const ctx of [
      { origin: 'local', workspaceClaim: bound, commanderWorkspace: 'ws-a' },
      { origin: 'local', workspaceClaim: bound, bot: { botId: 'b' } },
    ] as RpcContext[]) {
      expect(await call({ query: 'jwt' }, ctx)).toMatchObject({ ok: false, error: { code: 'NOT_A_PANE' } });
    }
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('words a missing claim so the MCP client re-walks its identity and retries', async () => {
    push([ws('ws-a', ['pty-a'])]);
    const r = (await call({ query: 'jwt' }, { origin: 'local' } as RpcContext)) as { error?: { message: string } };
    expect(r.error?.message).toMatch(/carries no verified workspace/);
  });

  it("a claim for workspace A with B's senderPtyId searches A only", async () => {
    push([ws('ws-a', ['pty-a']), ws('ws-b', ['pty-b'])]);
    await call({ query: 'jwt', senderPtyId: 'pty-b' });
    expect(daemon.rpc.mock.calls[0][1]).toMatchObject({ workspaceId: 'ws-a', live: ['pty-a'] });
  });

  it('refuses a claim whose pane is no longer in the claimed workspace', async () => {
    push([ws('ws-a', []), ws('ws-b', ['pty-a'])]);
    expect(await call({ query: 'jwt' })).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('answers UNAVAILABLE while the mirror is empty or the session load has not settled', async () => {
    expect(await call({ query: 'jwt' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    push([ws('ws-a', ['pty-a'])], false);
    expect(await call({ query: 'jwt' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    push([ws('ws-a')]);
    expect(await call({ query: 'jwt' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    expect(daemon.rpc).not.toHaveBeenCalled();
  });

  it('a pane moved to B and then closed is closed in B, not in A', async () => {
    push([ws('ws-a', ['pty-a', 'pty-m']), ws('ws-b', ['pty-b'])]);
    push([ws('ws-a', ['pty-a']), ws('ws-b', ['pty-b', 'pty-m'])]);
    push([ws('ws-a', ['pty-a']), ws('ws-b', ['pty-b'])]);
    await call({ query: 'jwt' });
    expect(daemon.rpc.mock.calls[0][1]).toMatchObject({ workspaceId: 'ws-a', closed: [] });
    await call({ query: 'jwt' }, { origin: 'local', workspaceClaim: { kind: 'bound', workspaceId: 'ws-b', ptyId: 'pty-b' } } as RpcContext);
    expect(daemon.rpc.mock.calls[1][1]).toMatchObject({ workspaceId: 'ws-b', closed: ['pty-m'] });
  });
});
