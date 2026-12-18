// Unit tests for deck.resolvePaneRoute (P3b codex P1, M1.5 confinement) —
// the commander brain's route resolution. Token-gated: only a live commander
// token (minted by main for the brain subprocess) may resolve a pane's
// owning workspace, and ONLY for panes inside the token's own workspace;
// everything else fails closed.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { __resetHandForTesting, getHandGrants } from '../../../factory/handGrants';
import { RpcRouter } from '../../RpcRouter';
import { registerDeckRpc } from '../deck.rpc';
import { isReclaimedWorkerPane } from '../../../factory/workerReclaim';
import {
  mintBotToken,
  mintCommanderToken,
  __resetCommanderTrustForTesting,
} from '../../../deck/commanderTrust';
import type { TaskLedger } from '../../../../daemon/ledger/TaskLedger';
import type { RpcMethod } from '../../../../shared/rpc';

const { sendToRendererMock } = vi.hoisted(() => ({ sendToRendererMock: vi.fn() }));
vi.mock('../_bridge', () => ({ sendToRenderer: sendToRendererMock }));

// Spies on the decision store's writers, so a test can prove a dispatch left
// deck-decisions.json untouched.
const { raiseDecisionMock, resolveDecisionMock, replaceStaleDecisionMock } = vi.hoisted(() => ({
  raiseDecisionMock: vi.fn(),
  resolveDecisionMock: vi.fn(),
  replaceStaleDecisionMock: vi.fn(),
}));
vi.mock('../../../deck/deckDecisionStore', async (orig) => {
  const actual = await orig<typeof import('../../../deck/deckDecisionStore')>();
  return {
    ...actual,
    raiseDecision: (...args: unknown[]) => raiseDecisionMock(...args),
    resolveDecision: (...args: unknown[]) => resolveDecisionMock(...args),
    replaceStaleDecision: (...args: unknown[]) => replaceStaleDecisionMock(...args),
  };
});

const fakeWindow = {} as BrowserWindow;

type LedgerRow = { ownerWorkspaceId: string; taskWorkspaceId: string; status: string };

/** The task ledger resolvePaneRoute consults for the fan-out owner lane (T5). */
function fakeLedger(rows: LedgerRow[] = []): TaskLedger {
  const open = new Set(['working', 'input_required', 'review_requested']);
  return {
    list: (f: { ownerWorkspaceId?: string; taskWorkspaceId?: string; openOnly?: boolean } = {}) =>
      rows.filter(
        (r) =>
          (f.ownerWorkspaceId === undefined || r.ownerWorkspaceId === f.ownerWorkspaceId) &&
          (f.taskWorkspaceId === undefined || r.taskWorkspaceId === f.taskWorkspaceId) &&
          (!f.openOnly || open.has(r.status)),
      ),
  } as unknown as TaskLedger;
}

function setup(rows: LedgerRow[] = []): RpcRouter {
  const router = new RpcRouter();
  registerDeckRpc(router, () => fakeWindow, { getLedger: () => fakeLedger(rows) });
  return router;
}

describe('deck.resolvePaneRoute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetCommanderTrustForTesting();
  });

  it('resolves a pane owned by the token workspace', async () => {
    const token = mintCommanderToken('ws-owner');
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-owner' });

    const res = await setup().dispatch({
      id: '1',
      method: 'deck.resolvePaneRoute',
      params: { token, ptyId: 'pty-9' },
    });

    expect(res.ok).toBe(true);
    expect((res as { result: unknown }).result).toEqual({ workspaceId: 'ws-owner' });
    expect(sendToRendererMock).toHaveBeenCalledWith(
      expect.anything(),
      'input.findOwnerWorkspace',
      { ptyId: 'pty-9' },
    );
  });

  it("fails closed on a pane owned by ANOTHER workspace (M1.5 confinement)", async () => {
    const token = mintCommanderToken('ws-mine');
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-other' });

    const res = await setup().dispatch({
      id: '1',
      method: 'deck.resolvePaneRoute',
      params: { token, ptyId: 'pty-9' },
    });

    expect(res.ok).toBe(false);
  });

  // Fan-out T5: a pane in an OPEN task this brain delegated routes as the brain
  // itself, so the input handlers' owner lane (not a caller-named workspace)
  // decides — and labels what it reads as untrusted.
  it("routes an open task pane of this brain to the brain's own workspace", async () => {
    const token = mintCommanderToken('ws-mine');
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-task' });

    const res = await setup([
      { ownerWorkspaceId: 'ws-mine', taskWorkspaceId: 'ws-task', status: 'working' },
    ]).dispatch({ id: '1', method: 'deck.resolvePaneRoute', params: { token, ptyId: 'pty-w' } });

    expect(res.ok).toBe(true);
    expect((res as { result: unknown }).result).toEqual({ workspaceId: 'ws-mine' });
  });

  it('routes a pane the owner handed the bot, by id or tag, and no other bot\'s or token\'s', async () => {
    __resetHandForTesting();
    const token = mintBotToken({ workspaceId: 'ws-mine', botId: 'bot-0000abcd', role: 'lead' });
    const router = setup();
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-dev' });
    expect((await router.dispatch({ id: '1', method: 'deck.resolvePaneRoute', params: { token, ptyId: 'pty-api' } })).ok).toBe(false);
    getHandGrants().grant({ botId: 'bot-0000abcd', workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-api', level: 'watch' }], until: Date.now() + 30 * 60_000 }, () => ({ live: true, tag: 'api' }));
    for (const ptyId of ['pty-api', '#api']) {
      const res = await router.dispatch({ id: '2', method: 'deck.resolvePaneRoute', params: { token, ptyId } });
      expect(res).toMatchObject({ ok: true, result: { workspaceId: 'ws-mine' } });
    }
    const other = mintBotToken({ workspaceId: 'ws-mine', botId: 'bot-0000beef', role: 'lead' });
    expect((await router.dispatch({ id: '3', method: 'deck.resolvePaneRoute', params: { token: other, ptyId: 'pty-api' } })).ok).toBe(false);
    expect((await router.dispatch({ id: '4', method: 'deck.resolvePaneRoute', params: { token: mintCommanderToken('ws-mine'), ptyId: 'pty-api' } })).ok).toBe(false);
    __resetHandForTesting();
  });

  // F16: a resumed worker of a bot's ended task (its own pane, or the new one
  // the Resume opened) routes as the bot, like its fan-out pane.
  it("routes a bot's reclaimed worker pane after its task ended, and nobody else's", async () => {
    const token = mintBotToken({ workspaceId: 'ws-mine', botId: 'bot-0000abcd', role: 'lead' });
    // The real record: the worker's task, moved to the pane a Resume opened.
    const store = { all: () => [{ taskId: 'wtask-1', botId: 'bot-0000abcd', ownerWorkspaceId: 'ws-mine', taskWorkspaceId: 'ws-task', paneWorkspaceId: 'ws-resumed', sessions: [{ sessionId: 'pty-r', cwd: '/w' }] }] } as never;
    const router = new RpcRouter();
    registerDeckRpc(router, () => fakeWindow, {
      getLedger: () => fakeLedger([{ ownerWorkspaceId: 'ws-mine', taskWorkspaceId: 'ws-resumed', status: 'completed' }]),
      isReclaimedWorkerPane: (botId, owner, workspaceId, ptyId) => isReclaimedWorkerPane(botId, owner, workspaceId, ptyId, store),
    });
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-resumed' });
    const res = await router.dispatch({ id: '1', method: 'deck.resolvePaneRoute', params: { token, ptyId: 'pty-r' } });
    expect(res.ok).toBe(true);
    expect((res as { result: unknown }).result).toEqual({ workspaceId: 'ws-mine' });

    // Another pane opened in that workspace since is not the worker's.
    expect((await router.dispatch({ id: '4', method: 'deck.resolvePaneRoute', params: { token, ptyId: 'pty-owner' } })).ok).toBe(false);
    // The worker's old workspace no longer holds its pane.
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-task' });
    expect((await router.dispatch({ id: '5', method: 'deck.resolvePaneRoute', params: { token, ptyId: 'pty-r' } })).ok).toBe(false);
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-resumed' });

    // Another bot of the workspace, and a commander token, get no such lane.
    const other = mintBotToken({ workspaceId: 'ws-mine', botId: 'bot-0000beef', role: 'lead' });
    expect((await router.dispatch({ id: '2', method: 'deck.resolvePaneRoute', params: { token: other, ptyId: 'pty-r' } })).ok).toBe(false);
    const brain = mintCommanderToken('ws-mine');
    expect((await router.dispatch({ id: '3', method: 'deck.resolvePaneRoute', params: { token: brain, ptyId: 'pty-r' } })).ok).toBe(false);
  });

  it.each([
    ['a finished task', { ownerWorkspaceId: 'ws-mine', taskWorkspaceId: 'ws-task', status: 'completed' }],
    ["another brain's task", { ownerWorkspaceId: 'ws-other', taskWorkspaceId: 'ws-task', status: 'working' }],
  ])('still fails closed on %s', async (_label, row) => {
    const token = mintCommanderToken('ws-mine');
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-task' });

    const res = await setup([row]).dispatch({
      id: '1',
      method: 'deck.resolvePaneRoute',
      params: { token, ptyId: 'pty-w' },
    });

    expect(res.ok).toBe(false);
  });

  it('fails closed for a token minted with an empty workspace binding', async () => {
    const token = mintCommanderToken('');
    const res = await setup().dispatch({
      id: '1',
      method: 'deck.resolvePaneRoute',
      params: { token, ptyId: 'pty-9' },
    });
    expect(res.ok).toBe(false);
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('rejects a missing/unknown token BEFORE consulting the renderer', async () => {
    mintCommanderToken('ws-1'); // a live token exists, but the caller presents another
    const router = setup();

    for (const params of [
      { ptyId: 'pty-9' },
      { token: 'guessed', ptyId: 'pty-9' },
      { token: 42, ptyId: 'pty-9' },
    ]) {
      const res = await router.dispatch({
        id: 'x',
        method: 'deck.resolvePaneRoute',
        params: params as Record<string, unknown>,
      });
      expect(res.ok).toBe(false);
    }
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('fails closed on a missing ptyId and on an unowned pane', async () => {
    const token = mintCommanderToken('ws-1');
    const router = setup();

    const noPty = await router.dispatch({
      id: '1',
      method: 'deck.resolvePaneRoute',
      params: { token },
    });
    expect(noPty.ok).toBe(false);

    sendToRendererMock.mockResolvedValue({ workspaceId: null });
    const unowned = await router.dispatch({
      id: '2',
      method: 'deck.resolvePaneRoute',
      params: { token, ptyId: 'pty-ghost' },
    });
    expect(unowned.ok).toBe(false);
  });
});

// deck.resolveCommanderWorkspace — the brain's OWN sender identity (token→home
// workspace, no pane). This is what unblocks A2A tools for the orchestrator,
// which otherwise threw "Workspace identity unknown". Pure token lookup in
// main's trust registry: no renderer round-trip, fails closed without a live
// token.
describe('deck.resolveCommanderWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetCommanderTrustForTesting();
  });

  it('returns the home workspace a live token is bound to, without touching the renderer', async () => {
    const token = mintCommanderToken('ws-home');
    const res = await setup().dispatch({
      id: '1',
      method: 'deck.resolveCommanderWorkspace',
      params: { token },
    });
    expect(res.ok).toBe(true);
    expect((res as { result: unknown }).result).toEqual({ workspaceId: 'ws-home' });
    expect(sendToRendererMock).not.toHaveBeenCalled();
  });

  it('fails closed for a missing, unknown, or non-string token', async () => {
    mintCommanderToken('ws-1'); // a live token exists; callers below present others
    const router = setup();
    for (const params of [{}, { token: 'guessed' }, { token: 42 }]) {
      const res = await router.dispatch({
        id: 'x',
        method: 'deck.resolveCommanderWorkspace',
        params: params as Record<string, unknown>,
      });
      expect(res.ok).toBe(false);
    }
  });

  it('fails closed for a token minted with an empty workspace binding', async () => {
    const token = mintCommanderToken('');
    const res = await setup().dispatch({
      id: '1',
      method: 'deck.resolveCommanderWorkspace',
      params: { token },
    });
    expect(res.ok).toBe(false);
  });

  it('stops resolving a token after it is revoked (dead brain cannot replay)', async () => {
    const { mintCommanderToken: mint, revokeCommanderToken } = await import(
      '../../../deck/commanderTrust'
    );
    const token = mint('ws-home');
    revokeCommanderToken(token);
    const res = await setup().dispatch({
      id: '1',
      method: 'deck.resolveCommanderWorkspace',
      params: { token },
    });
    expect(res.ok).toBe(false);
  });
});

// The brain decision RPCs were removed: no shipped component could reach them.
// Whoever calls them now, commander or bot, gets an unknown method and the
// decision store is never written.
describe('removed decision RPCs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetCommanderTrustForTesting();
  });

  const tokens = () => [
    mintCommanderToken('ws-1'),
    mintBotToken({ workspaceId: 'ws-1', botId: 'bot-0000abcd', role: 'lead' }),
  ];

  for (const method of ['deck.requestDecision', 'deck.resolveDecision']) {
    it(`${method} is an unknown method for a commander and a bot`, async () => {
      for (const token of tokens()) {
        const res = await setup().dispatch({
          id: '1',
          // No longer an RpcMethod: the wire still carries any string.
          method: method as RpcMethod,
          params: { token, question: 'Ship it?', id: 'dec-1', resolution: 'A long enough basis to resolve.' },
        });
        expect(res).toEqual({ id: '1', ok: false, error: `Unknown method: ${method}` });
      }
      expect(raiseDecisionMock).not.toHaveBeenCalled();
      expect(resolveDecisionMock).not.toHaveBeenCalled();
      expect(replaceStaleDecisionMock).not.toHaveBeenCalled();
    });
  }
});

// #2398 — a pane whose terminal has not started has no pty: a commander's or
// bot's raw write to it is routed by surface, under the same rules as a pty.
describe('deck.resolvePaneRoute by surface (#2398)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetCommanderTrustForTesting();
  });

  const route = (router: RpcRouter, token: string) =>
    router.dispatch({ id: '1', method: 'deck.resolvePaneRoute', params: { token, surfaceId: 'surf-9' } });

  it('resolves a surface owned by the token workspace, asking the renderer by surface', async () => {
    const token = mintCommanderToken('ws-owner');
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-owner' });
    const res = await route(setup(), token);
    expect(res.ok).toBe(true);
    expect((res as { result: unknown }).result).toEqual({ workspaceId: 'ws-owner' });
    expect(sendToRendererMock).toHaveBeenCalledWith(expect.anything(), 'input.findOwnerWorkspace', { surfaceId: 'surf-9' });
  });

  it("routes a surface of an open task of this brain to the brain's own workspace", async () => {
    const token = mintCommanderToken('ws-mine');
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-task' });
    const res = await route(setup([{ ownerWorkspaceId: 'ws-mine', taskWorkspaceId: 'ws-task', status: 'working' }]), token);
    expect(res.ok).toBe(true);
    expect((res as { result: unknown }).result).toEqual({ workspaceId: 'ws-mine' });
  });

  it('fails closed on a surface of another workspace', async () => {
    const token = mintCommanderToken('ws-mine');
    sendToRendererMock.mockResolvedValue({ workspaceId: 'ws-other' });
    const res = await route(setup(), token);
    expect(res.ok).toBe(false);
  });
});
