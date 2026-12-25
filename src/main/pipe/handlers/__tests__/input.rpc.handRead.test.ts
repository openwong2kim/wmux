// A pane the owner handed a bot: the bot reads it by id or tag in the
// grant's workspace, labeled untrusted, only while the pane's agent is the
// one it was handed with; the read taints its conversation and is recorded
// for the drive rule. Through the real RpcRouter with a real bot token.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { RpcRouter } from '../../RpcRouter';
import { registerInputRpc } from '../input.rpc';
import { mintBotToken, __resetCommanderTrustForTesting } from '../../../deck/commanderTrust';
import type { PTYManager } from '../../../pty/PTYManager';
import type { DaemonClient } from '../../../DaemonClient';
import type { TaskLedger } from '../../../../daemon/ledger/TaskLedger';
import { __resetHandForTesting, getHandGrants, getHandReads } from '../../../factory/handGrants';
import { __resetConversationMarksForTesting, conversationSignedIn, conversationTainted, endConversation, markConversation, setSignedInStaysOut, startConversation } from '../../../factory/conversationMarks';

const { sendToRendererMock } = vi.hoisted(() => ({ sendToRendererMock: vi.fn() }));
vi.mock('../_bridge', () => ({ sendToRenderer: sendToRendererMock }));

const BOT = { workspaceId: 'ws-bot', botId: 'bot-0a1b2c3d', role: 'lead' as const };
const OTHER = { workspaceId: 'ws-bot', botId: 'bot-0a1b2c3e', role: 'lead' as const };
const PANE_OWNERS: Record<string, string> = { 'pty-own': 'ws-bot', 'pty-task': 'ws-task', 'pty-api': 'ws-dev', 'pty-logs': 'ws-dev' };
/** An open task the bot started: its worker's pane is pty-task. */
const TASK = { id: 't-1', ownerWorkspaceId: 'ws-bot', taskWorkspaceId: 'ws-task', status: 'working', dispatch: { origin: { kind: 'bot', botId: 'bot-0a1b2c3d' } } };

/** A task another bot started in the handed panes' workspace (ws-dev), with
 *  or without a signed-in connection (devSignedIn). */
let devSignedIn = false;
const devTask = () => ({ id: 't-dev', ownerWorkspaceId: 'ws-other', taskWorkspaceId: 'ws-dev', status: 'working', dispatch: { origin: { kind: 'bot', botId: 'bot-0a1b2c3f' }, ...(devSignedIn ? { gatewayConnectors: ['gmail'] } : {}) } });

let incarnation = 'inc-1';

function wire(): RpcRouter {
  const ledger = {
    list: (f: { ownerWorkspaceId?: string } = {}) => (f.ownerWorkspaceId === undefined || f.ownerWorkspaceId === TASK.ownerWorkspaceId ? [TASK] : []),
    findByTaskWorkspace: (ws: string) => (ws === TASK.taskWorkspaceId ? TASK : ws === 'ws-dev' ? devTask() : null),
    get: (id: string) => (id === TASK.id ? TASK : id === 't-dev' ? devTask() : null),
  } as unknown as TaskLedger;
  const daemon = {
    isConnected: true,
    getAgentState: async (ptyId: string) => (ptyId === 'pty-api' ? { agentName: 'claude', incarnationId: incarnation } : null),
  } as unknown as DaemonClient;
  const router = new RpcRouter();
  registerInputRpc(router, { get: () => undefined } as unknown as PTYManager, () => ({}) as BrowserWindow, () => daemon, undefined, undefined, {
    getLedger: () => ledger,
    reclaimedWorkerWorkspaces: () => [],
    reclaimedTaskOfPane: () => null,
  });
  return router;
}

type Answer = { ok: boolean; error?: string; result?: Record<string, unknown> };
const read = (router: RpcRouter, params: Record<string, unknown>, bot = BOT): Promise<Answer> =>
  router.dispatch({ id: '1', method: 'input.readScreen', params, commanderToken: mintBotToken(bot) } as never) as Promise<Answer>;

function hand(level: 'watch' | 'drive' = 'watch') {
  const r = getHandGrants().grant(
    { botId: BOT.botId, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-api', level }, { ptyId: 'pty-logs', level: 'watch' }], until: Date.now() + 30 * 60_000 },
    (id) => (id === 'pty-api' ? { live: true, incarnationId: 'inc-1', tag: 'api' } : { live: true, tag: 'logs' }),
  );
  if (!r.ok) throw new Error(r.message);
  return r.grant;
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetHandForTesting();
  __resetConversationMarksForTesting();
  incarnation = 'inc-1';
  devSignedIn = false;
  startConversation(BOT.botId, { tainted: false, signedIn: false }, { fresh: true });
  startConversation(OTHER.botId, { tainted: false, signedIn: false }, { fresh: true });
  sendToRendererMock.mockImplementation((_w: unknown, method: string, params: Record<string, unknown>) => {
    if (method === 'input.findOwnerWorkspace') return Promise.resolve({ workspaceId: PANE_OWNERS[params['ptyId'] as string] ?? null });
    if (method === 'input.readScreen') {
      const ws = params['workspaceId'];
      if (!params['ptyId']) return Promise.resolve({ ptyId: 'pty-own', text: 'ACTIVE' });
      if (PANE_OWNERS[params['ptyId'] as string] !== ws) return Promise.resolve({ error: 'not in workspace' });
      return Promise.resolve({ ptyId: params['ptyId'], text: `SCREEN OF ${String(params['ptyId'])}` });
    }
    return Promise.resolve(null);
  });
});

afterEach(() => {
  __resetCommanderTrustForTesting();
  __resetHandForTesting();
  __resetConversationMarksForTesting();
});

describe('input.readScreen — a handed pane', () => {
  it('is read by id or tag, in the grant\'s workspace, labeled untrusted', async () => {
    hand();
    const router = wire();
    expect(await read(router, { ptyId: 'pty-api' })).toMatchObject({ ok: true, result: { text: 'SCREEN OF pty-api', untrusted: true } });
    expect(await read(router, { ptyId: '#logs' })).toMatchObject({ ok: true, result: { text: 'SCREEN OF pty-logs', untrusted: true } });
    // Without the grant the same pane is another workspace's: refused.
    __resetHandForTesting();
    expect((await read(router, { ptyId: 'pty-api' })).ok).toBe(false);
  });

  it('is not readable by another bot, nor by its tag', async () => {
    hand();
    const router = wire();
    expect((await read(router, { ptyId: 'pty-api' }, OTHER)).ok).toBe(false);
    expect((await read(router, { ptyId: '#api' }, OTHER)).ok).toBe(false);
  });

  it('taints the conversation and is recorded; a drive send then goes only to that pane', async () => {
    hand('drive');
    const router = wire();
    expect(conversationTainted(BOT.botId)).toBe(false);
    expect((await read(router, { ptyId: '#api' })).ok).toBe(true);
    expect(conversationTainted(BOT.botId)).toBe(true);
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', true)).toEqual({ ok: true });
    // Reading a worker's pane counts too.
    expect((await read(router, { ptyId: 'pty-task' })).ok).toBe(true);
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', true)).toEqual({ ok: false, code: 'read_other_pane' });
  });

  it('a bot reads no other pane of its workspace and not the active pane; a refused read records nothing', async () => {
    hand('drive');
    const router = wire();
    expect((await read(router, {})).ok).toBe(false);
    expect((await read(router, { ptyId: 'pty-own' })).ok).toBe(false);
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', false)).toEqual({ ok: true });
  });

  it('a new agent in the pane ends that pane\'s grant and refuses the read', async () => {
    hand();
    const router = wire();
    incarnation = 'inc-2';
    const res = await read(router, { ptyId: 'pty-api' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/agent in that pane changed/);
    expect(getHandGrants().lookup(BOT.botId, 'pty-api')).toBeNull();
    // Its other pane stays handed.
    expect(getHandGrants().lookup(BOT.botId, 'pty-logs')).not.toBeNull();
  });

  it('read P in one turn, send P in the next clean turn: allowed; another taint after it stops Drive', async () => {
    hand('drive');
    const router = wire();
    expect((await read(router, { ptyId: '#api' })).ok).toBe(true);
    // The next turn: the conversation carries the handed read's mark only.
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', conversationTainted(BOT.botId))).toEqual({ ok: true });
    // A later wake with outside text marks the conversation itself.
    markConversation(BOT.botId, 'tainted');
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', conversationTainted(BOT.botId))).toEqual({ ok: false, code: 'tainted' });
  });

  it('a resumed conversation keeps what it read; only a fresh one clears it', async () => {
    hand('drive');
    const router = wire();
    // A worker's pane read does not taint, but it counts.
    expect((await read(router, { ptyId: 'pty-task' })).ok).toBe(true);
    endConversation(BOT.botId);
    startConversation(BOT.botId, { tainted: false, signedIn: false });
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', false)).toEqual({ ok: false, code: 'read_other_pane' });
    startConversation(BOT.botId, { tainted: false, signedIn: false }, { fresh: true });
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', false)).toEqual({ ok: true });
  });

  it('a conversation resumed with no record here (an app restart) drives nothing until a fresh one', () => {
    __resetHandForTesting();
    startConversation(BOT.botId, { tainted: false, signedIn: false });
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', false)).toEqual({ ok: false, code: 'read_other_pane' });
  });

  it('a read of a handed pane whose task used a signed-in connection carries that state into the conversation', async () => {
    hand('drive');
    const router = wire();
    // A task that used no signed-in connection: tainted only.
    expect((await read(router, { ptyId: '#api' })).ok).toBe(true);
    expect(conversationSignedIn(BOT.botId)).toBe(false);
    devSignedIn = true;
    expect(await read(router, { ptyId: '#api' })).toMatchObject({ ok: true, result: { text: 'SCREEN OF pty-api', untrusted: true } });
    expect(conversationSignedIn(BOT.botId)).toBe(true);
    // The state the hand-send wake check reads (handSend.rpc.test.ts): every
    // mark came from handed reads, so Drive is left to the read rule.
    expect(getHandReads().onlyHandedMarks(BOT.botId)).toBe(true);
    // Still the handed read's own mark: Drive back into that pane holds.
    expect(getHandReads().mayDrive(BOT.botId, 'pty-api', conversationTainted(BOT.botId))).toEqual({ ok: true });
  });

  it('a bot that goes to the web by itself does not read a handed pane of a signed-in task', async () => {
    hand('drive');
    const router = wire();
    setSignedInStaysOut(() => true);
    expect((await read(router, { ptyId: '#api' })).ok).toBe(true);
    devSignedIn = true;
    const r = await read(router, { ptyId: '#api' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('SCREEN OF');
    expect(conversationSignedIn(BOT.botId)).toBe(false);
  });

  it('an error read of a handed pane counts as nothing', async () => {
    hand('drive');
    const router = wire();
    sendToRendererMock.mockImplementationOnce(async () => ({ error: 'not in workspace' }));
    await read(router, { ptyId: '#api' });
    expect(conversationTainted(BOT.botId)).toBe(false);
  });
});
