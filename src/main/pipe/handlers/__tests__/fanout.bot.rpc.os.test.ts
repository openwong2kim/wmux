import { setTaskAsks, type TaskAsks } from '../../../factory/taskAsks';
import { getWorkflowFanout } from '../../../factory/workflowFanout';
// task.fanout.start from a factory bot (§4, §13 rule 3, R8): the repository
// comes from the bot's profile (no anchor pane), only the role's presets and
// only worktrees are allowed, a detached checkout is the verify preset's, the
// key is the running wake's `wake:<id>:<n>` (so a retried turn polls instead
// of starting twice), and the bot's worker budget and the factory-wide worker
// cap refuse before anything is reserved.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RpcContext } from '../../../../shared/rpc';

vi.mock('../_bridge', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../../git/git', () => ({ git: vi.fn() }));
// Partial: the handoff router (imported by the handler) reads its limits.
vi.mock('../../../deck/deckDecisionStore', async (actual) => ({
  ...(await actual<typeof import('../../../deck/deckDecisionStore')>()),
  loadWorkspaceDecision: vi.fn(() => null),
}));

import { sendToRenderer } from '../_bridge';
import { git } from '../../../git/git';
import { BOT_FANOUT_STARTING_NOTE, botLaunchRefusal, countOpenBotWorkers, parseCheckout, registerFanOutRpc, verdictedTaskIds, workersHeldNote, WORKERS_OFF_TEXT, type FanOutBotPort, type HeldFanoutRequest } from '../fanout.rpc';
import type { FanOutRequest, FanOutResult, FanOutService, FanOutStatus } from '../../../worktask/FanOutService';
import type { RpcRouter } from '../../RpcRouter';
import { FanOutGuards } from '../../../worktask/fanoutGuards';
import { getFanoutWorkerPolicyPath } from '../../../worktask/fanoutWorkerPolicy';

/** The live cap these tests set (no cap is the default). */
const FANOUT_LIVE_TASK_CAP = 8;
import type { FanoutPreset } from '../../../../shared/fanoutPreset';
import { DEFAULT_BOT_BUDGETS, type BotProfile, type BotRole } from '../../../../shared/bot';
import { emptyUsage } from '../../../factory/budget';
import type { ThreadId } from '../../../../shared/room';
import type { HeldWakeKind, WakeReason } from '../../../../shared/wake';
import { WakeTaint } from '../../../factory/wakeTaint';
import type { BotGroup } from '../../../../shared/botGroup';
import { RoomWriter, setFactoryRoomPorts, setRoomWriter } from '../../../factory/roomWriter';
import { BOT_FANOUT_PRESETS, composeBotWorkerPrompt } from '../../../worktask/botFanoutPresets';
import { FANOUT_PROMPT_MAX_BYTES } from '../../../../shared/workTask';
import { BotWorkItemStore, botAdd, linkStartedTask, ownerStatus, taskItemRefusal } from '../../../factory/botWorkItems';
import { WORK_ITEM_LIMITS, type WorkItemStatus } from '../../../../shared/botWorkItem';
import { HeldFanouts, heldFanoutFingerprint, setHeldFanouts } from '../../../factory/heldFanouts';
import { WakeQueue, setWakeQueue, wakeQueuePath } from '../../../factory/wakeQueue';
import type { BotWorkerStartOutcome } from '../../../factory/botNotices';
import { SecretStore, setSecretStore } from '../../../factory/secretStore';
import { ConnectorStore } from '../../../factory/connectorStore';
import { setSecretGrantSource } from '../../../factory/secretGrants';
import { KeyAsks, setKeyAsks } from '../../../factory/keyAsk';
import { __resetKeyPermitsForTesting, keyPermitCovers } from '../../../factory/keyPermits';
import { SecretUseLog, setSecretUseLog } from '../../../factory/vaultLog';
import type { GatewayOAuth } from '../../../connectors/workerGateway';
import type { Connector } from '../../../../shared/botConnector';
import type { ConnectorCheckResult } from '../../../../shared/connectorCheck';
import { __resetConversationMarksForTesting, noteConversationSaved, setConversationMarkSaver, startConversation, takeMarkRefusals } from '../../../factory/conversationMarks';

const REPO = nodePath.resolve('/repo');
const WMUX_DIR = nodePath.resolve('/wmux-data');
const SHA = 'a'.repeat(40);
const BOT_ID = 'bot-0a1b2c3d';
type Handler = (params: Record<string, unknown>, ctx?: RpcContext) => Promise<unknown>;

const PRESETS: FanoutPreset[] = [
  // The operator's spelling; the ledger records the role's ('verify').
  { name: 'Verify', items: [{ agent: 'claude' }], worktree: true },
  { name: 'repro', items: [{ agent: 'claude' }], worktree: true },
  { name: 'default', items: [{ agent: 'claude' }], worktree: false },
];

function profile(role: BotRole, over: Partial<BotProfile> = {}): BotProfile {
  return {
    version: 1, id: BOT_ID, workspaceId: 'ws-bot', role, name: role, engine: { kind: 'claude-sdk' },
    triggers: [], budget: { ...DEFAULT_BOT_BUDGETS[role] }, repo: { repoKey: 'o/r', repoPath: REPO },
    enabled: true, createdAt: 1, updatedAt: 1, ...over,
  };
}

function botCtx(role: BotRole): RpcContext {
  return { origin: 'local', commanderWorkspace: 'ws-bot', bot: { workspaceId: 'ws-bot', botId: BOT_ID, role } };
}

interface Rig {
  call: (params: Record<string, unknown>, ctx: RpcContext) => Promise<Record<string, unknown>>;
  start: ReturnType<typeof vi.fn>;
  port: FanOutBotPort & { started: string[][]; exhausted: string[]; full: Array<{ scope: string; running: number; limit: number; request?: HeldFanoutRequest }>; seen: Set<string>; refusal: string | null; outcomes: BotWorkerStartOutcome[] };
  approve: () => void;
  setWake: (id: string | null) => void;
  setThread: (t: string | null) => void;
  setOpen: (o: { bot: number; factory: number }) => void;
  setLiveTasks: (n: number) => void;
  setTainted: (t: boolean) => void;
  setGuestSourced: (g: boolean) => void;
  /** The bot's conversation's marks (conversationMarks.ts): clean by default. */
  setConversation: (m: { tainted: boolean; signedIn: boolean }) => void;
  setWakeKind: (k: HeldWakeKind | null) => void;
  flush: () => Promise<void>;
  /** Repositories whose default branch was read, with how many fan-outs had started then. */
  defaultBranchReads: Array<{ root: string; startedBefore: number }>;
  setDefaultBranchNote: (n: { name: string | null; recorded: boolean }) => void;
}

function rig(role: BotRole, over: Partial<BotProfile> = {}, opts: {
  /** The usage reserve's hold for a workspace. Omitted = no reserve. */
  reserve?: (workspaceId: string) => { account: string; untilMs: number } | null;
  builtinPresets?: boolean; connectors?: () => ConnectorStore | null; platform?: NodeJS.Platform; presets?: FanoutPreset[];
  /** Signed-in connections: the OAuth service, the sandbox probe, the conversation's mark and the service's tool list. */
  /** The routine run whose own conversation the turn is. */
  routine?: { routineId: string; wakeId: string } | null;
  runRefusal?: (...args: unknown[]) => string | null;
  gateway?: {
    oauth: () => GatewayOAuth | null; sandbox: () => Promise<{ ok: true } | { ok: false; reason: string }>; conversationTainted: (botId: string) => boolean;
    listTools?: (c: Connector, headers: Record<string, string>) => Promise<ConnectorCheckResult>;
  };
} = {}): Rig {
  const handlers = new Map<string, Handler>();
  const router = { register: (m: string, h: Handler) => handlers.set(m, h) } as unknown as RpcRouter;
  const state = new Map<string, FanOutStatus>();
  const start = vi.fn((req: FanOutRequest): Promise<FanOutResult> => {
    state.set(req.idempotencyKey, { state: 'running' });
    const result: FanOutResult = {
      ok: true,
      tasks: req.titles.map((title, index) => ({ index, title, ok: true, taskId: `task-${index}`, workspaceId: `ws-task-${index}` })),
    };
    state.set(req.idempotencyKey, { state: 'done', result });
    return Promise.resolve(result);
  });
  const service = {
    start,
    statusOf: (key: string) => state.get(key) ?? { state: 'unknown' },
    cancelDependents: () => null,
  } as unknown as FanOutService;
  let holdApproval = false;
  let releaseApproval: (() => void) | null = null;
  vi.mocked(sendToRenderer).mockImplementation(async (_w, method: string) => {
    if (method === 'fanout.requestApproval') {
      if (holdApproval) await new Promise<void>((r) => { releaseApproval = r; });
      return { approved: true, outcome: 'auto' };
    }
    throw new Error(`unexpected renderer call: ${method}`);
  });
  vi.mocked(git).mockImplementation(async (_a: string[], dir: string) =>
    dir.startsWith(REPO) ? { stdout: `${REPO}\n`, stderr: '', code: 0 } : { stdout: '', stderr: 'not a git repository', code: 128 });
  let wake: string | null = 'w-1';
  let thread: string | null = null;
  let open = { bot: 0, factory: 0 };
  /** Live fan-out tasks across wmux that are not bot fan-outs booked here
   *  (the owner's, mostly): the guards' live cap counts them. */
  let liveTasks = 0;
  let tainted = false;
  let guestSourced = false;
  let conversation = { tainted: false, signedIn: false };
  let wakeKind: HeldWakeKind | null = null;
  const defaultBranchReads: Rig['defaultBranchReads'] = [];
  let defaultBranchNote: { name: string | null; recorded: boolean } = { name: 'develop', recorded: true };
  const p = profile(role, over);
  const guardsDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-fanout-bot-'));
  fs.writeFileSync(getFanoutWorkerPolicyPath(guardsDir), JSON.stringify({ liveTaskCap: FANOUT_LIVE_TASK_CAP, taskCapsVersion: 2 }));
  const guards = new FanOutGuards({ dir: guardsDir, countLiveTasks: () => liveTasks, ledgerTaskOwner: () => null });
  /** Bot fan-outs booked and not through their start: the holder set counts
   *  them (factory/workerHolders.ts). */
  const booked = (botId?: string): number => guards.reservedTasks().filter((u) => u.botId && (botId === undefined || u.botId === botId)).length;
  const port: Rig['port'] = {
    started: [],
    exhausted: [],
    full: [],
    seen: new Set<string>(),
    refusal: null,
    outcomes: [],
    workerStartOutcome: (_b, o) => {
      port.outcomes.push(o);
    },
    fanoutKeySeen: (key) => port.seen.has(key),
    recordFanoutKey: (key) => {
      port.seen.add(key);
    },
    launchRefusal: () => port.refusal,
    profile: () => p,
    currentWakeId: () => wake,
    currentWakeThread: () => thread as ThreadId | null,
    currentWakeTainted: () => tainted,
    currentWakeKind: () => wakeKind,
    currentRoutineRun: () => opts.routine ?? null,
    ...(opts.runRefusal ? { routineRunRefusal: opts.runRefusal } : {}),
    wakeGuestSourced: () => guestSourced,
    currentWakeHandoff: () => (wake ? 'h-dispatch' : null),
    openWorkers: (botId) => ({ bot: open.bot + booked(botId), factory: open.factory + booked(), botStarting: booked(botId), live: liveTasks + guards.reservedTasks().length }),
    usage: () => emptyUsage(),
    workersStarted: (_b, ids) => {
      port.started.push([...ids]);
    },
    budgetExhausted: (_b, reason) => {
      port.exhausted.push(reason);
    },
    workersFull: (_b, full, request) => {
      port.full.push({ ...full, request });
      return request !== undefined;
    },
  };
  registerFanOutRpc(router, service, () => null, {
    guards,
    workerPermissionMode: () => 'auto',
    requireApproval: () => false,
    presets: () => PRESETS,
    ...(opts.builtinPresets ? {} : { botPresets: () => opts.presets ?? PRESETS }),
    ...(opts.connectors ? { connectors: opts.connectors } : {}),
    ...(opts.platform ? { workerPlatform: opts.platform } : {}),
    conversationTainted: () => conversation.tainted,
    conversationSignedIn: () => conversation.signedIn,
    ...(opts.gateway ? { gatewayOAuth: opts.gateway.oauth, gatewaySandbox: opts.gateway.sandbox, conversationTainted: opts.gateway.conversationTainted } : {}),
    ...(opts.gateway?.listTools ? { gatewayListTools: opts.gateway.listTools } : {}),
    bot: () => port,
    ...(opts.reserve ? { usageReserveHold: opts.reserve, noteUsageReserveHeld: () => undefined } : {}),
    wmuxDir: () => WMUX_DIR,
    botDefaultBranch: async (root) => {
      defaultBranchReads.push({ root, startedBefore: start.mock.calls.length });
      return defaultBranchNote;
    },
  });
  const handler = handlers.get('task.fanout.start') as Handler;
  return {
    call: async (params, ctx) => (await handler(params, ctx)) as Record<string, unknown>,
    start,
    port,
    defaultBranchReads,
    setDefaultBranchNote: (n) => {
      defaultBranchNote = n;
    },
    approve: () => {
      if (releaseApproval) releaseApproval();
      else holdApproval = true;
    },
    setWake: (id) => {
      wake = id;
    },
    setThread: (t) => {
      thread = t;
    },
    setOpen: (o) => {
      open = o;
    },
    setLiveTasks: (n) => {
      liveTasks = n;
    },
    setTainted: (t) => {
      tainted = t;
    },
    setGuestSourced: (g) => {
      guestSourced = g;
    },
    setConversation: (m) => {
      conversation = m;
    },
    setWakeKind: (k) => {
      wakeKind = k;
    },
    flush: async () => {
      for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    },
  };
}

const errorOf = (res: Record<string, unknown>): { code: string; message: string } => {
  expect(res.ok).toBe(false);
  return res.error as { code: string; message: string };
};

beforeEach(() => {
  setSecretUseLog(new SecretUseLog(nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-uses-')), 'secret-uses')));
  vi.clearAllMocks();
});

describe('task.fanout.start — bot origin', () => {
  it('a wake that carried outside text marks its tasks tainted; a clean one does not', async () => {
    const r = rig('lead');
    r.setTainted(true);
    expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await r.flush();
    expect((r.start.mock.calls[0][0] as FanOutRequest).caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: true, guest: false });
    r.setTainted(false);
    r.setWake('w-2');
    expect(await r.call({ idempotencyKey: 'wake:w-2:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await r.flush();
    expect((r.start.mock.calls[1][0] as FanOutRequest).caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: false, guest: false });
  });

  it('a guest-sourced wake (or one of unknown provenance) starts no workers', async () => {
    const r = rig('lead');
    r.setGuestSourced(true);
    const refused = errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead')));
    expect(refused).toMatchObject({ code: 'FAILED_PRECONDITION' });
    expect(refused.message).toContain('external guest');
    await r.flush();
    expect(r.start).not.toHaveBeenCalled();
    expect(r.port.full).toHaveLength(0);
    r.setGuestSourced(false);
    r.setWake('w-2');
    expect(await r.call({ idempotencyKey: 'wake:w-2:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
  });

  it('a connection\'s key is refused as a plain secretNames entry, before anything starts', async () => {
    const secrets = new SecretStore({
      file: nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-fanout-conn-')), 'secrets.json'),
      crypto: { state: () => 'ok', encrypt: (p) => Buffer.from(p), decrypt: (c) => c.toString() },
    });
    secrets.load();
    expect(secrets.set('GH_MCP_TOKEN', 'ghp_connection_value_123', { connectorId: 'con-00000001' }).ok).toBe(true);
    expect(secrets.set('NPM_TOKEN', 'npm_plain_value_123456').ok).toBe(true);
    setSecretStore(secrets);
    setSecretGrantSource(() => secrets);
    try {
      const r = rig('lead');
      const refused = errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], prompt: 'x', preset: 'repro', secretNames: ['NPM_TOKEN', 'GH_MCP_TOKEN'] }, botCtx('lead')));
      expect(refused.code).toBe('INVALID_ARGUMENT');
      expect(refused.message).toContain('GH_MCP_TOKEN');
      expect(r.start).not.toHaveBeenCalled();
      expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], prompt: 'x', preset: 'repro', secretNames: ['NPM_TOKEN'] }, botCtx('lead'))).toMatchObject({ ok: true });
    } finally {
      setSecretGrantSource(null);
      setSecretStore(null);
    }
  });

  describe('a key the owner is asked about first', () => {
    /** The key store, and the questions with the approval store's part faked:
     *  `allow` is the owner's Allow. */
    function asking() {
      const secrets = new SecretStore({
        file: nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-fanout-ask-')), 'secrets.json'),
        crypto: { state: () => 'ok', encrypt: (p) => Buffer.from(p), decrypt: (c) => c.toString() },
      });
      secrets.load();
      secrets.set('NPM_TOKEN', 'npm_plain_value_123456');
      secrets.setRule('NPM_TOKEN', { ask: true });
      setSecretStore(secrets);
      setSecretGrantSource(() => secrets);
      const cards: Array<{ tasks: Array<{ title: string; text: string; files?: string[] }>; above: Array<{ code: string }>; keys: unknown[]; payloadHash: string; allowed?: boolean }> = [];
      const held: unknown[] = [];
      const asks = new KeyAsks({
        file: nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-fanout-asks-')), 'key-asks.json'),
        approvals: () => ({
          askKeyUse: (_b: unknown, i: { keyUse: Pick<(typeof cards)[number], 'tasks' | 'above' | 'keys'>; payloadHash: string }) => {
            const open = cards.findIndex((c) => c.payloadHash === i.payloadHash && !c.allowed);
            if (open >= 0) return { ok: true, duplicate: true, request: { requestId: `apr-${open + 1}`, cardId: 'c', threadId: 'general', tainted: false } };
            cards.push({ tasks: i.keyUse.tasks, above: i.keyUse.above, keys: i.keyUse.keys, payloadHash: i.payloadHash });
            return { ok: true, request: { requestId: `apr-${cards.length}`, cardId: 'c', threadId: 'general', tainted: false } };
          },
          withdraw: () => true, lapsedKeyUse: () => undefined,
        }) as never,
        store: () => secrets, uses: () => null, connectors: () => [], hold: (i) => { held.push(i); return true; }, notice: () => undefined,
      });
      setKeyAsks(asks);
      return { cards, held, allow: () => { if (cards.length > 0) cards[cards.length - 1].allowed = true; return asks.approve({ requestId: `apr-${cards.length}` }); } };
    }
    const ask = (over: Record<string, unknown> = {}) => ({ idempotencyKey: 'wake:w-1:1', titles: ['publish'], prompt: 'npm publish', preset: 'repro', secretNames: ['NPM_TOKEN'], ...over });
    afterEach(() => {
      setKeyAsks(null);
      setSecretGrantSource(null);
      setSecretStore(null);
      __resetKeyPermitsForTesting();
    });

    it('starts nothing until they allow it; then the same request starts with their yes, and once', async () => {
      const q = asking();
      const r = rig('lead');
      const first = errorOf(await r.call(ask({ taskPrompts: ['with tag beta'], files: [['package.json']] }), botCtx('lead')));
      expect(first).toMatchObject({ code: 'FAILED_PRECONDITION', message: expect.stringContaining('End the turn') });
      expect(r.start).not.toHaveBeenCalled();
      // The card has the text as the worker reads it.
      expect(q.cards[0].tasks).toEqual([{ title: 'publish', text: expect.stringMatching(/^npm publish\n\nwith tag beta\n\n## Done means\n/), files: ['package.json'] }]);
      expect(q.allow()).toMatchObject({ ok: true, held: true });
      expect(q.held).toMatchObject([{ botId: BOT_ID, args: { titles: ['publish'], secret_names: ['NPM_TOKEN'] } }]);
      // Other arguments are a new question.
      errorOf(await r.call(ask(), botCtx('lead')));
      expect(q.cards).toHaveLength(2);
      expect(r.start).not.toHaveBeenCalled();

      r.setWake('w-2');
      const same = { taskPrompts: ['with tag beta'], files: [['package.json']] };
      const covered: boolean[] = [];
      const started = r.start.getMockImplementation() as (req: FanOutRequest) => Promise<FanOutResult>;
      r.start.mockImplementationOnce((req: FanOutRequest) => {
        covered.push(keyPermitCovers(req.keyPermit, BOT_ID, 'NPM_TOKEN'));
        return started(req);
      });
      expect(await r.call(ask({ idempotencyKey: 'wake:w-2:1', ...same }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect((r.start.mock.calls[0][0] as FanOutRequest).secretNames).toEqual(['NPM_TOKEN']);
      expect(covered).toEqual([true]);
      // The worker started, though this test hands out no key: the yes is spent.
      r.setWake('w-3');
      errorOf(await r.call(ask({ idempotencyKey: 'wake:w-3:1', ...same }), botCtx('lead')));
      expect(q.cards).toHaveLength(3);
    });

    it('a yes is not used up by full worker slots, nor by a launch that never started', async () => {
      const q = asking();
      const r = rig('lead');
      errorOf(await r.call(ask(), botCtx('lead')));
      q.allow();
      r.setOpen({ bot: 99, factory: 99 });
      expect(errorOf(await r.call(ask(), botCtx('lead'))).code).toBe('RESOURCE_EXHAUSTED');
      r.setOpen({ bot: 0, factory: 0 });
      r.start.mockImplementationOnce(async (req: FanOutRequest) => ({ ok: false, error: 'no worktree', tasks: req.titles.map((title, index) => ({ index, title, ok: false, error: 'no worktree' })) }));
      expect(await r.call(ask(), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(r.start).toHaveBeenCalledTimes(1);
      r.setWake('w-2');
      expect(await r.call(ask({ idempotencyKey: 'wake:w-2:1' }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(r.start).toHaveBeenCalledTimes(2);
      expect(q.cards).toHaveLength(1);
    });

    it('a conversation that read outside text and a connected folder asks before every start, with one card for both reasons; with only one of the two it does not', async () => {
      const q = asking();
      const plain = { secretNames: undefined };
      const start = async (r: Rig, n: number, over: Record<string, unknown>) => { r.setWake(`w-${n}`); return r.call(ask({ idempotencyKey: `wake:w-${n}:1`, ...over }), botCtx('lead')); };
      setConversationMarkSaver(async () => undefined);
      try {
        const r = rig('lead');
        startConversation(BOT_ID, { tainted: false, signedIn: false }, { fresh: true });
        await noteConversationSaved(BOT_ID, ['connectedRead'], ['/docs']);
        expect(await start(r, 2, plain)).toMatchObject({ ok: true });
        startConversation(BOT_ID, { tainted: true, signedIn: false }, { fresh: true });
        expect(await start(r, 3, { ...plain, prompt: 'second' })).toMatchObject({ ok: true });
        expect(q.cards).toEqual([]);
        await r.flush();
        const before = r.start.mock.calls.length;
        // What it starts, and what is held of it, carries the folders.
        expect(r.start.mock.calls.map((c) => (c[0] as FanOutRequest).readFolders)).toEqual([['/docs'], undefined]);

        await noteConversationSaved(BOT_ID, ['connectedRead'], ['/docs']);
        expect(errorOf(await start(r, 4, { ...plain, prompt: 'third' })).message).toContain('connected folders');
        expect(q.cards.at(-1)).toMatchObject({ keys: [], above: [{ code: 'both', names: ['/docs'] }] });
        q.allow();
        expect(q.held.at(-1)).toMatchObject({ readFolders: ['/docs'] });
        // Another folder read since the yes: a new question.
        await noteConversationSaved(BOT_ID, ['connectedRead'], ['/letters']);
        errorOf(await start(r, 5, { ...plain, prompt: 'third' }));
        expect(q.cards).toHaveLength(2);
        q.allow();
        expect(await start(r, 6, { ...plain, prompt: 'third' })).toMatchObject({ ok: true });
        await r.flush();
        expect(r.start.mock.calls.length).toBe(before + 1);
        // The owner allowed it: it is not told as one nobody was asked about.
        const told = vi.mocked(sendToRenderer).mock.calls.filter((c) => c[1] === 'fanout.requestApproval').map((c) => (c[2] as { allowed?: boolean }).allowed);
        expect(told.at(-1)).toBe(true);
        expect(told.slice(0, -1).some(Boolean)).toBe(false);
        // The yes was for one start.
        errorOf(await start(r, 7, { ...plain, prompt: 'third' }));
        expect(q.cards).toHaveLength(3);

        errorOf(await start(r, 8, { prompt: 'with a key' }));
        expect(q.cards.at(-1)).toMatchObject({ keys: [{ name: 'NPM_TOKEN' }], above: [{ code: 'messages' }, { code: 'both' }] });
        expect(q.cards).toHaveLength(4);

        // Its own repository alone, which lies in a connected folder: no card for a
        // worker that works there, one for a worker that reads the web.
        startConversation(BOT_ID, { tainted: true, signedIn: false }, { fresh: true });
        await noteConversationSaved(BOT_ID, ['connectedRead'], [REPO]);
        expect(await start(r, 9, { ...plain, prompt: 'fix it' })).toMatchObject({ ok: true });
        expect(q.cards).toHaveLength(4);
        await r.flush();
        expect(errorOf(await start(rig('lead', {}, { builtinPresets: true }), 10, { ...plain, prompt: 'look it up', preset: 'research' })).message).toContain('connected folders');
        expect(q.cards).toHaveLength(5);
      } finally {
        setConversationMarkSaver(null);
        __resetConversationMarksForTesting();
      }
    });

    it('a workflow step with such a key is refused, not asked about: its start could not wait', async () => {
      const q = asking();
      const r = rig('maintainer', {}, { builtinPresets: true });
      const binding = { id: 'wf-' + 'a'.repeat(24), step: 0, repoKey: 'o/r', tainted: false, onStartFailed: vi.fn() };
      expect(await getWorkflowFanout()!(ask({ preset: 'default' }), botCtx('maintainer'), binding)).toMatchObject({ ok: false, error: { message: expect.stringContaining('not possible here') } });
      expect(q.cards).toEqual([]);
      expect(r.start).not.toHaveBeenCalled();
    });

    it('shows a task\'s done_means on the card, as its worker reads it; another one is a new question', async () => {
      const q = asking();
      const r = rig('lead');
      errorOf(await r.call(ask({ doneMeans: ['The package is on the registry'] }), botCtx('lead')));
      expect(q.cards[0].tasks[0].text).toMatch(/^npm publish[^]*- The package is on the registry/);
      expect(q.allow()).toMatchObject({ ok: true });
      expect(q.held).toMatchObject([{ args: { done_means: ['The package is on the registry'] } }]);
      errorOf(await r.call(ask({ doneMeans: ['Something else'] }), botCtx('lead')));
      expect(q.cards).toHaveLength(2);
      expect(await r.call(ask({ doneMeans: ['The package is on the registry'] }), botCtx('lead'))).toMatchObject({ ok: true });
    });

    it('takes a work item, which is not on the card: it changes nothing the worker gets, and the yes holds with or without it', async () => {
      const q = asking();
      const r = rig('lead');
      r.port.workItemRefusal = () => null;
      r.port.linkWorkItem = async () => null;
      expect(errorOf(await r.call(ask({ workItem: 1 }), botCtx('lead'))).message).toContain('End the turn');
      // Asked again for another item: the same card, and the latest item comes back.
      expect(errorOf(await r.call(ask({ workItem: 4 }), botCtx('lead'))).message).toContain('already');
      expect(q.allow()).toMatchObject({ ok: true });
      expect(q.held).toMatchObject([{ args: { work_item: 4 } }]);
      expect(await r.call(ask(), botCtx('lead'))).toMatchObject({ ok: true });
      expect(q.cards).toHaveLength(1);
    });

    it('what the card does not show is not taken, and without the questions running the key stays here', async () => {
      const q = asking();
      const r = rig('lead');
      expect(errorOf(await r.call(ask({ dependsOn: [[]] }), botCtx('lead'))).message).toContain('dependsOn');
      setKeyAsks(null);
      expect(errorOf(await r.call(ask(), botCtx('lead'))).message).toContain('not possible here');
      expect(q.cards).toEqual([]);
      expect(r.start).not.toHaveBeenCalled();
    });
  });

  describe('when a code task counts as done', () => {
    const two: FanoutPreset[] = [{ name: 'repro', items: [{ agent: 'claude' }, { agent: 'claude' }], worktree: true }];
    const go = (over: Record<string, unknown> = {}) => ({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro', doneMeans: null, ...over });
    const reqOf = (r: Rig, n = 0) => r.start.mock.calls[n][0] as FanOutRequest;

    it('a bot that gave none is told what to send, and nothing is booked; the same key then starts with it', async () => {
      const r = rig('lead');
      const refused = errorOf(await r.call(go(), botCtx('lead')));
      expect(refused.code).toBe('INVALID_ARGUMENT');
      expect(refused.message).toContain('preset "repro" says when it counts as done. Nothing was started. Send the same call again, with the same idempotency_key, and done_means, an array of 1');
      expect(r.port.seen.size + r.port.full.length).toBe(0);
      expect(await r.call(go({ doneMeans: ['It saves\nThe gate passes'] }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(reqOf(r).criteria).toEqual([['It saves', 'The gate passes']]);
      expect(reqOf(r).taskPrompts![0]).toContain('- It saves\n- The gate passes\n\nIn your ledger summary, after the link');
    });

    it('each task gets its own, and the approval shows what each worker reads', async () => {
      const r = rig('lead', {}, { presets: two });
      expect(errorOf(await r.call(go({ titles: ['a', 'b'], doneMeans: ['one'] }), botCtx('lead'))).message).toContain('done_means has 1 entries but there are 2 titles');
      expect(await r.call(go({ titles: ['a', 'b'], taskPrompts: ['do a', 'do b'], doneMeans: ['a holds', 'b holds'] }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      const [a, b] = reqOf(r).taskPrompts!;
      expect(a).toMatch(/^do a[^]*- a holds/);
      expect(b).toMatch(/^do b[^]*- b holds/);
      expect(a).not.toContain('b holds');
      const asked = vi.mocked(sendToRenderer).mock.calls.find((c) => c[1] === 'fanout.requestApproval')![2] as { promptPreview: string };
      expect(asked.promptPreview).toContain('- b holds');
    });

    it('a session whose tool does not list it, and a workflow step, get the preset\'s own lines', async () => {
      const r = rig('lead');
      expect(await r.call(go({ doneMeans: undefined }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(reqOf(r).criteria).toEqual([BOT_FANOUT_PRESETS.repro.criteria]);
      expect(reqOf(r).taskPrompts![0]).toContain('## Done means');
      const m = rig('maintainer', {}, { builtinPresets: true });
      const binding = { id: 'wf-' + 'a'.repeat(24), step: 0, repoKey: 'o/r', tainted: false, onStartFailed: vi.fn() };
      expect(await getWorkflowFanout()!({ idempotencyKey: 'wake:w-1:1', titles: ['step'], prompt: 'implement', preset: 'default' }, botCtx('maintainer'), binding)).toMatchObject({ ok: true });
      await m.flush();
      expect(reqOf(m).criteria).toEqual([BOT_FANOUT_PRESETS.default.criteria]);
    });

    it('a bot\'s cancel starts nothing', async () => {
      const r = rig('lead');
      const res = errorOf(await r.call(go({ doneMeans: ['It saves'], cancelPending: true }), botCtx('lead')));
      expect(res).toEqual({ code: 'NOT_FOUND', message: 'no task of this fan-out is waiting on its dependencies' });
      await r.flush();
      expect(r.start).not.toHaveBeenCalled();
    });

    it('verify and research are not asked for one, record none, and refuse one', async () => {
      const r = rig('lead', {}, { builtinPresets: true });
      for (const [n, over] of [{ preset: 'research' }, { preset: 'verify', checkout: { sha: SHA } }].entries()) {
        expect(errorOf(await r.call(go({ idempotencyKey: `wake:w-1:${n + 1}`, ...over, doneMeans: ['x'] }), botCtx('lead'))).message).toContain('takes no done_means');
        expect(await r.call(go({ idempotencyKey: `wake:w-1:${n + 1}`, ...over }), botCtx('lead'))).toMatchObject({ ok: true });
        await r.flush();
        expect(reqOf(r, n)).not.toHaveProperty('criteria');
      }
      expect(errorOf(await r.call(go(), { origin: 'local', commanderWorkspace: 'ws-bot' })).message).toContain('doneMeans only from a factory bot');
    });

    it('in other words is the same work still, not a second start; the same key answers with the first start whatever it says', async () => {
      const args = { titles: ['fix it'], prompt: 'fix' };
      expect(heldFanoutFingerprint({ ...args, done_means: ['a'] })).toBe(heldFanoutFingerprint(args));
      const r = rig('lead');
      expect(await r.call(go({ doneMeans: ['a'] }), botCtx('lead'))).toMatchObject({ status: 'accepted' });
      await r.flush();
      for (const doneMeans of [['b'], null, undefined]) expect((await r.call(go({ doneMeans }), botCtx('lead'))).status).toBe('completed');
      expect(r.start).toHaveBeenCalledTimes(1);
      // Work a message sent again already started is said to run, not asked about.
      const first = heldFanoutFingerprint({ ...args, preset: 'repro', done_means: ['a'] });
      r.port.fanoutBefore = (_b, request) => (request === first ? 'you started exactly this' : null);
      for (const doneMeans of [null, ['in other words']]) expect(errorOf(await r.call(go({ idempotencyKey: 'wake:w-1:2', doneMeans }), botCtx('lead'))).message).toContain('you started exactly this');
    });

    it('the owner\'s window keeps the bot\'s own lines, not the preset\'s', async () => {
      const kept: string[] = [];
      setTaskAsks({ keep: (_id: string, words: string) => { kept.push(words); } } as unknown as TaskAsks);
      try {
        const r = rig('lead');
        r.start.mockImplementation(async (req: FanOutRequest): Promise<FanOutResult> => { req.mayLaunch?.({ index: 0, taskId: 't' }); return { ok: true, tasks: [{ index: 0, title: 'fix it', ok: true, taskId: 't', workspaceId: 'ws' }] }; });
        await r.call(go({ doneMeans: ['It saves'] }), botCtx('lead'));
        await r.call(go({ idempotencyKey: 'wake:w-1:2', prompt: 'other', doneMeans: undefined }), botCtx('lead'));
        await r.flush();
        expect(kept).toEqual(['fix\n\nDone means:\n- It saves', 'other']);
      } finally {
        setTaskAsks(null);
      }
    });

    it('a request is held with it; one held before it existed starts as it was kept, and only that one', async () => {
      const r = rig('lead');
      r.setOpen({ bot: 99, factory: 99 });
      expect(errorOf(await r.call(go({ doneMeans: ['It saves'] }), botCtx('lead'))).code).toBe('RESOURCE_EXHAUSTED');
      expect(r.port.full[0].request!.args.done_means).toEqual(['It saves']);
      expect(errorOf(await r.call(go(), botCtx('lead'))).message).toContain('done_means');
      expect(r.port.full).toHaveLength(1);
      r.setOpen({ bot: 0, factory: 0 });
      const queue = new WakeQueue(wakeQueuePath(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-held-done-'))));
      queue.load();
      setWakeQueue(queue);
      try {
        const args = { titles: ['fix it'], prompt: 'fix', preset: 'repro' };
        const woken = (heldId: string, over: object) => {
          const w = queue.enqueue({ botId: BOT_ID, workspaceId: 'ws-bot', priority: 1, threadId: 'general', reason: { kind: 'held_fanout', heldId, heldAt: 1, titles: args.titles, fingerprint: heldFanoutFingerprint(args), tainted: false, ...over } })!;
          queue.start(w.id);
          r.setWake(w.id);
          return w;
        };
        // One that had it is asked for it again, its arguments kept or not.
        for (const [heldId, over] of [['held-a', { args: { ...args, done_means: ['It saves'] } }], ['held-b', { doneMeans: true }]] as const) {
          const w = woken(heldId, over);
          expect(errorOf(await r.call(go({ idempotencyKey: `wake:${w.id}:1` }), botCtx('lead'))).message).toContain('done_means');
          queue.finish(w.id);
        }
        const wake = woken('held-d', { args });
        const key = (n: number) => ({ idempotencyKey: `wake:${wake.id}:${n}` });
        expect(errorOf(await r.call(go({ ...key(1), prompt: 'something else' }), botCtx('lead'))).message).toContain('done_means');
        expect(await r.call(go(key(1)), botCtx('lead'))).toMatchObject({ ok: true });
        await r.flush();
        expect(reqOf(r).criteria).toEqual([BOT_FANOUT_PRESETS.repro.criteria]);
      } finally {
        setWakeQueue(null);
        await queue.flush();
      }
    });

    it('a prompt with no room for its done_means is refused; with the preset\'s own lines it starts as before', async () => {
      const r = rig('lead', {}, { builtinPresets: true });
      const room = FANOUT_PROMPT_MAX_BYTES - Buffer.byteLength(composeBotWorkerPrompt('repro', 'x', undefined, 'o/r'), 'utf8');
      const prompt = 'x'.repeat(room - 20);
      expect(errorOf(await r.call(go({ prompt, doneMeans: ['It saves'] }), botCtx('lead'))).message).toContain('and its done_means exceeds');
      expect(await r.call(go({ prompt, doneMeans: undefined }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(reqOf(r).taskPrompts).toEqual(['']);
      expect(reqOf(r).criteria).toEqual([BOT_FANOUT_PRESETS.repro.criteria]);
    });
  });

  describe('a work item the tasks are for', () => {
    const OTHER = 'bot-0000000b';
    /** The real items store: #1 is the bot's, #1 and #2 another bot's. */
    async function items(r: Rig) {
      const store = new BotWorkItemStore(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-fanout-items-')));
      const add = (id: string, title: string) => store.mutate(id, 'bot', (f, at) => botAdd(f, { title }, 'working', at));
      await add(BOT_ID, 'mine');
      await add(OTHER, 'theirs');
      await add(OTHER, 'theirs too');
      r.port.workItemRefusal = (id, n, count) => taskItemRefusal(store.read(id), n, count);
      r.port.linkWorkItem = (id, n, taskId) => linkStartedTask(store, id, n, taskId);
      const byOwner = (status: WorkItemStatus) => store.mutate(BOT_ID, 'owner', (f, at) => ownerStatus(f, [{ n: 1, expectedRevision: f.items[0].revision }], status, at));
      const links = (id = BOT_ID) => store.read(id)!.items.map((i) => i.links.map((l) => l.id));
      // As the service does: each task asks right before its launch, and is told of once its row is there.
      r.start.mockImplementation(async (req: FanOutRequest): Promise<FanOutResult> => {
        const tasks: FanOutResult['tasks'] = [];
        for (const [index, title] of req.titles.entries()) {
          const taskId = `task-${req.idempotencyKey.slice(-5)}-${index}`;
          const why = req.mayLaunch?.({ index, taskId });
          if (!why) await req.onTaskRegistered?.(taskId);
          tasks.push(why ? { index, title, ok: false, taskId, error: `not launched: ${why}` } : { index, title, ok: true, taskId, workspaceId: `ws-${index}` });
        }
        return { ok: true, tasks };
      });
      return { store, byOwner, links };
    }
    const go = (over: Record<string, unknown> = {}) => ({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro', ...over });

    it('links each task that started; a request without one links nothing', async () => {
      const r = rig('lead', {}, { presets: [{ name: 'repro', items: [{ agent: 'claude' }, { agent: 'claude' }], worktree: true }] });
      const i = await items(r);
      expect(await r.call(go({ titles: ['a', 'b'], workItem: 1 }), botCtx('lead'))).toMatchObject({ ok: true });
      // The links are real file writes.
      await vi.waitFor(() => expect(i.links()).toEqual([['task-w-1:1-0', 'task-w-1:1-1']]), { timeout: 10_000 });
      expect(i.links(OTHER)).toEqual([[], []]);
      expect(await r.call(go({ idempotencyKey: 'wake:w-1:2', prompt: 'other' }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(r.start.mock.calls[1][0]).not.toHaveProperty('onTaskRegistered');
      expect(i.links()[0]).toHaveLength(2);
      await vi.waitFor(() => expect(r.port.outcomes).toHaveLength(2), { timeout: 10_000 });
      expect(r.port.outcomes.flatMap((o) => o.tasks).every((t) => t.started && !t.unlinked)).toBe(true);
    });

    it('a turn from outside text starts work with an item it has, and with none', async () => {
      const r = rig('lead');
      const i = await items(r);
      r.setTainted(true);
      expect(await r.call(go(), botCtx('lead'))).toMatchObject({ ok: true });
      expect(await r.call(go({ idempotencyKey: 'wake:w-1:2', prompt: 'other', workItem: 1 }), botCtx('lead'))).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(i.links()[0]).toHaveLength(1), { timeout: 10_000 });
      expect(r.start).toHaveBeenCalledTimes(2);
    });

    it('refuses an item of another bot, a cancelled, closed or full one, and says what to do next; nothing is booked', async () => {
      const r = rig('lead', {}, { presets: [{ name: 'repro', items: [{ agent: 'claude' }, { agent: 'claude' }], worktree: true }] });
      const i = await items(r);
      const refused = async (over: Record<string, unknown>) => errorOf(await r.call(go(over), botCtx('lead')));
      expect((await refused({ workItem: 2 })).message).toBe('task.fanout.start: work item #2 is not one of this bot\'s. Take a number from work_item list, or start without work_item.');
      await i.byOwner('cancelled');
      const cancelled = (await refused({ workItem: 1 })).message;
      expect(cancelled).toBe('task.fanout.start: work item #1 was cancelled by the owner. Do not start its work; ask the owner first if it is still needed.');
      await i.byOwner('done');
      expect((await refused({ workItem: 1 })).message).toContain('cancelled by the owner');
      await i.byOwner('working');
      await i.byOwner('done');
      expect((await refused({ workItem: 1 })).message).toContain('#1 is done. Reopen it with work_item update (status working), or start without work_item.');
      await i.byOwner('working');
      for (let k = 0; k < WORK_ITEM_LIMITS.links - 2; k++) await linkStartedTask(i.store, BOT_ID, 1, `t-${k}`);
      expect((await refused({ workItem: 1, titles: ['a', 'b'] })).message).toContain('has room for 1 more task (its last link is kept for a question) and this needs 2. Start fewer tasks, or start without work_item.');
      for (const bad of [0, 1.5, '1', null]) expect((await refused({ workItem: bad })).code).toBe('INVALID_ARGUMENT');
      expect(r.port.seen.size).toBe(0);
      expect(r.port.outcomes).toEqual([]);
      // The same key is still good without the item.
      expect(await r.call(go(), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(r.start).toHaveBeenCalledTimes(1);
    });

    it('is a bot\'s alone', async () => {
      const r = rig('lead');
      expect(errorOf(await r.call(go({ workItem: 1 }), { origin: 'local', commanderWorkspace: 'ws-bot' })).message).toContain('only from a factory bot');
    });

    it('the same key with another item answers with the first start and links nothing again', async () => {
      const r = rig('lead');
      const i = await items(r);
      await i.store.mutate(BOT_ID, 'bot', (f, at) => botAdd(f, { title: 'second' }, 'working', at));
      expect(await r.call(go({ workItem: 1 }), botCtx('lead'))).toMatchObject({ status: 'accepted' });
      await vi.waitFor(() => expect(i.links()[0]).toHaveLength(1), { timeout: 10_000 });
      // Nor is work asked for again refused for the links it took itself.
      for (let k = 1; k < WORK_ITEM_LIMITS.links; k++) await linkStartedTask(i.store, BOT_ID, 1, `t-${k}`);
      r.port.fanoutBefore = () => 'you started exactly this';
      expect(errorOf(await r.call(go({ idempotencyKey: 'wake:w-1:2', workItem: 1 }), botCtx('lead'))).message).toContain('you started exactly this');
      const again = await r.call(go({ workItem: 2 }), botCtx('lead'));
      expect(again.status).not.toBe('accepted');
      await r.flush();
      expect(r.start).toHaveBeenCalledTimes(1);
      expect(i.links()[0][0]).toBe('task-w-1:1-0');
      expect(i.links()[1]).toEqual([]);
    });

    it.each([['cancelled', 'work item #1 was cancelled by the owner'], ['done', 'work item #1 is done']] as const)('an item %s while the start waited launches nothing, and both are told why', async (status, why) => {
      const r = rig('lead');
      const i = await items(r);
      r.approve(); // hold the approval
      expect(await r.call(go({ workItem: 1 }), botCtx('lead'))).toMatchObject({ status: 'accepted' });
      await i.byOwner(status);
      await r.flush();
      r.approve(); // answer it
      await r.flush();
      expect(r.port.outcomes).toMatchObject([{ tasks: [{ started: false, reason: why, detail: expect.stringContaining(why) }] }]);
      expect(r.port.outcomes[0].told).toBeUndefined();
      expect(r.port.started).toEqual([]);
      expect(i.links()).toEqual([[]]);
    });

    it.each([['cancelled', 'work item #1 was cancelled by the owner'], ['done', 'work item #1 is done']] as const)('a held request keeps its item; one %s meanwhile is refused to the bot, with a card for the owner only when they cancelled it', async (status, why) => {
      const r = rig('lead');
      const i = await items(r);
      r.setOpen({ bot: 99, factory: 99 });
      expect(errorOf(await r.call(go({ workItem: 1 }), botCtx('lead'))).code).toBe('RESOURCE_EXHAUSTED');
      const args = r.port.full[0].request!.args;
      expect(args.work_item).toBe(1);
      r.setOpen({ bot: 0, factory: 0 });
      await i.byOwner(status);
      const queue = new WakeQueue(wakeQueuePath(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-held-item-'))));
      queue.load();
      setWakeQueue(queue);
      try {
        const wake = queue.enqueue({ botId: BOT_ID, workspaceId: 'ws-bot', priority: 1, threadId: 'general', reason: { kind: 'held_fanout', heldId: 'held-i', heldAt: 1, titles: args.titles, args, fingerprint: heldFanoutFingerprint(args), tainted: false } });
        expect(wake!.reason).toMatchObject({ args: { work_item: 1 } });
        queue.start(wake!.id);
        r.setWake(wake!.id);
        expect(errorOf(await r.call(go({ idempotencyKey: `wake:${wake!.id}:1`, workItem: 1 }), botCtx('lead'))).message).toContain(why);
        expect(r.port.outcomes).toMatchObject(status === 'cancelled' ? [{ told: true, threadId: 'general', tasks: [{ title: 'fix it', started: false, reason: why }] }] : []);
        expect(r.start).not.toHaveBeenCalled();
      } finally {
        setWakeQueue(null);
        await queue.flush();
      }
    });

    it('links that filled up while the start waited stop no worker: it runs, and the bot is told it is not linked', async () => {
      const r = rig('lead');
      const i = await items(r);
      r.approve(); // hold the approval
      expect(await r.call(go({ workItem: 1 }), botCtx('lead'))).toMatchObject({ status: 'accepted' });
      for (let k = 0; k < WORK_ITEM_LIMITS.links; k++) await linkStartedTask(i.store, BOT_ID, 1, `t-${k}`);
      await r.flush();
      r.approve(); // answer it
      await vi.waitFor(() => expect(r.port.outcomes).toHaveLength(1), { timeout: 10_000 });
      expect(r.port.outcomes[0].tasks[0]).toMatchObject({ started: true, unlinked: { item: 1, why: expect.stringContaining('has room for 0 more tasks') } });
    });

    it('a link that cannot be written leaves the worker running and tells the bot', async () => {
      const r = rig('lead');
      await items(r);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      r.port.linkWorkItem = async () => { throw new Error('EACCES'); };
      expect(await r.call(go({ workItem: 1 }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      r.port.linkWorkItem = async () => 'work item #1 has room for 0 more tasks and this needs 1';
      expect(await r.call(go({ idempotencyKey: 'wake:w-1:2', prompt: 'other', workItem: 1 }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(r.port.outcomes.map((o) => o.tasks[0])).toMatchObject([
        { started: true, unlinked: { item: 1, why: 'the work items file could not be written' } },
        { started: true, unlinked: { item: 1, why: 'work item #1 has room for 0 more tasks and this needs 1' } },
      ]);
      expect(r.port.started).toHaveLength(2);
      // No ledger row, so main never came to the link.
      r.start.mockImplementationOnce(async () => ({ ok: true, tasks: [{ index: 0, title: 'x', ok: true, taskId: 'task-x', workspaceId: 'ws-x' }] }));
      expect(await r.call(go({ idempotencyKey: 'wake:w-1:3', prompt: 'third', workItem: 1 }), botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(r.port.outcomes[2].tasks[0]).toMatchObject({ started: true, unlinked: { item: 1, why: 'its ledger row could not be written' } });
      warn.mockRestore();
    });
  });

  describe('connections', () => {
    function library(dir: string): ConnectorStore {
      const lib = new ConnectorStore(nodePath.join(dir, 'connectors.json'), { botIds: () => new Set([BOT_ID]) });
      lib.load();
      const base = { transport: 'http' as const, remote: { url: 'https://x.dev/mcp', headers: {} }, secrets: [], tools: { mode: 'all' as const, blocked: [] }, enabled: true };
      lib.save({ ...base, name: 'shared', scope: { kind: 'all' } });
      lib.save({ ...base, name: 'mine', scope: { kind: 'bots', botIds: [BOT_ID] } });
      lib.save({ ...base, name: 'keyed', scope: { kind: 'all' }, secrets: [{ secret: 'KEYED_MCP_TOKEN', as: 'header', header: 'Authorization', scheme: 'bearer' }] });
      const off = lib.save({ ...base, name: 'turned-off', scope: { kind: 'all' } });
      if (off.ok) lib.setOffForBot(off.connector.id, BOT_ID, true);
      return lib;
    }
    const call = (r: Rig, connectors: unknown, ctx = botCtx('lead')) =>
      r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], prompt: 'x', preset: 'repro', connectors }, ctx);

    it('a bot names connections from its own set: the request carries the records and the task is tainted, even from a clean wake', async () => {
      const lib = library(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-conn-')));
      const r = rig('lead', {}, { connectors: () => lib, platform: 'darwin' });
      r.setTainted(false);
      expect(await call(r, ['shared', 'mine'])).toMatchObject({ ok: true });
      await r.flush();
      const req = r.start.mock.calls[0][0] as FanOutRequest;
      expect(req.connectors?.map((c) => c.name)).toEqual(['shared', 'mine']);
      expect(req.caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: true, guest: false });
      await lib.flush();
    });

    it('refuses a name outside its set, one switched off for it, a missing key, a pane caller, Windows and a worker other than claude or codex', async () => {
      const lib = library(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-conn-')));
      const r = rig('lead', {}, { connectors: () => lib, platform: 'darwin' });
      expect(errorOf(await call(r, ['nope'])).message).toMatch(/not one of your connections: nope/);
      expect(errorOf(await call(r, ['turned-off'])).message).toMatch(/not one of your connections: turned-off/);
      expect(errorOf(await call(r, ['Bad_Name'])).code).toBe('INVALID_ARGUMENT');
      expect(errorOf(await call(r, ['keyed'])).code).toBe('FAILED_PRECONDITION');
      const brain = await r.call({ idempotencyKey: 'k', titles: ['x'], connectors: ['shared'] }, { origin: 'local', commanderWorkspace: 'ws-hq' } as RpcContext);
      expect(errorOf(brain).message).toMatch(/connectors only from a factory bot/);
      const win = rig('lead', {}, { connectors: () => lib, platform: 'win32' });
      expect(errorOf(await call(win, ['shared'])).message).toMatch(/Windows/);
      const gemini = rig('lead', {}, { connectors: () => lib, platform: 'darwin', presets: [{ name: 'repro', items: [{ agent: 'gemini' }], worktree: true }] });
      expect(errorOf(await call(gemini, ['shared'])).message).toMatch(/claude and codex workers only/);
      expect(r.start).not.toHaveBeenCalled();
      expect(gemini.start).not.toHaveBeenCalled();
      await lib.flush();
    });

    it('a signed-in connection: research only, alone, from a clean wake and conversation, with tools the service marks read-only', async () => {
      const lib = library(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-conn-')));
      const saved = lib.save({ transport: 'http', remote: { url: 'https://mcp.notion.example/mcp', headers: {} }, secrets: [], tools: { mode: 'listed', allowed: ['read_page'] }, enabled: true, name: 'notion', scope: { kind: 'all' } });
      if (!saved.ok) throw new Error('not saved');
      let token: string | undefined = 'vendor-token';
      const oauth: GatewayOAuth = {
        hasRecord: (id) => id === saved.connector.id,
        accessToken: async () => token,
        revision: () => 0,
        awaitingConsent: () => false,
        onRevision: () => () => undefined,
      };
      let sandbox: { ok: true } | { ok: false; reason: string } = { ok: true };
      let conversationTainted = false;
      let listed: ConnectorCheckResult = { status: 'ready', toolCount: 2, toolNames: ['read_page', 'delete_page'], readOnlyToolNames: ['read_page'], checkedAt: 1 };
      const listHeaders: Array<Record<string, string>> = [];
      const r = rig('lead', {}, {
        builtinPresets: true, connectors: () => lib, platform: 'darwin',
        gateway: {
          oauth: () => oauth, sandbox: async () => sandbox, conversationTainted: () => conversationTainted,
          listTools: async (_c, headers) => {
            listHeaders.push(headers);
            return listed;
          },
        },
      });
      r.setTainted(false);
      let n = 0;
      const ask = (preset: string, connectors: string[] = ['notion']) =>
        r.call({ idempotencyKey: `wake:w-1:${++n}`, titles: ['read the page'], prompt: 'read it', preset, connectors }, botCtx('lead'));
      // Code presets never carry one.
      expect(errorOf(await ask('repro')).message).toMatch(/preset "research"/);
      // From a clean wake and conversation: accepted.
      expect(await ask('research')).toMatchObject({ ok: true });
      await r.flush();
      expect(r.start.mock.calls[0][0] as FanOutRequest).toMatchObject({ gatewayConnectors: ['notion'] });
      // The lineage stamp carries the names too, for a row mirrored from it.
      expect((r.start.mock.calls[0][0] as FanOutRequest).caller).toMatchObject({ kind: 'bot', gatewayConnectors: ['notion'] });
      // The service's tool list was read with the owner's token, in main.
      expect(listHeaders[0]).toEqual({ Authorization: 'Bearer vendor-token' });
      // Never beside another connection.
      expect(errorOf(await ask('research', ['notion', 'shared'])).message).toMatch(/only signed-in connections; start shared/);
      // Outside text in the conversation, or a wake that started from it: none.
      conversationTainted = true;
      const botId = botCtx('lead').bot!.botId;
      takeMarkRefusals(botId);
      expect(errorOf(await ask('research')).message).toMatch(/conversation has taken in outside text/);
      // Noted as the conversation's only when a clean one would have it.
      expect([...takeMarkRefusals(botId)]).toEqual(['tainted']);
      await ask('research', ['notion', 'shared']);
      await ask('repro');
      expect(takeMarkRefusals(botId).size).toBe(0);
      conversationTainted = false;
      r.setTainted(true);
      expect(errorOf(await ask('research')).message).toMatch(/outside text/);
      r.setTainted(false);
      // A picked tool the service does not mark read-only, or no list now.
      listed = { status: 'ready', toolCount: 1, toolNames: ['read_page'], readOnlyToolNames: [], checkedAt: 1 };
      expect(errorOf(await ask('research')).message).toMatch(/does not mark these read-only: read_page/);
      listed = { status: 'timeout' };
      expect(errorOf(await ask('research')).message).toMatch(/could not be listed now \(timeout\)/);
      listed = { status: 'ready', toolCount: 1, toolNames: ['read_page'], readOnlyToolNames: ['read_page'], checkedAt: 1 };
      // Not signed in now, or no command sandbox: nothing starts.
      token = undefined;
      expect(errorOf(await ask('research')).message).toMatch(/sign in again/);
      token = 'vendor-token';
      sandbox = { ok: false, reason: 'macOS sandbox-exec is missing' };
      expect(errorOf(await ask('research')).message).toMatch(/command sandbox/);
      sandbox = { ok: true };
      // A connection with no sign-in keeps today's direct path.
      expect(await ask('research', ['shared'])).toMatchObject({ ok: true });
      await r.flush();
      expect(r.start.mock.calls[1][0] as FanOutRequest).not.toHaveProperty('gatewayConnectors');
      expect(r.start).toHaveBeenCalledTimes(2);
      // On Windows, nothing.
      const win = rig('lead', {}, { builtinPresets: true, connectors: () => lib, platform: 'win32', gateway: { oauth: () => oauth, sandbox: async () => sandbox, conversationTainted: () => false } });
      expect(errorOf(await win.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], prompt: 'x', preset: 'research', connectors: ['notion'] }, botCtx('lead'))).message).toMatch(/Windows/);
      await lib.flush();
    });

    it('a codex worker takes connections, but not an SSE one (codexConnectorRefusal)', async () => {
      const lib = library(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-conn-')));
      const remote = { remote: { url: 'https://x.dev/mcp', headers: {} }, tools: { mode: 'all' as const, blocked: [] }, enabled: true, scope: { kind: 'all' as const } };
      lib.save({ ...remote, name: 'streamed', transport: 'sse', secrets: [] });
      const codex = rig('lead', {}, { connectors: () => lib, platform: 'darwin', presets: [{ name: 'repro', items: [{ agent: 'codex' }], worktree: true }] });
      expect(errorOf(await call(codex, ['streamed'])).message).toMatch(/do not connect to SSE servers/);
      expect(codex.start).not.toHaveBeenCalled();
      expect(await call(codex, ['shared'])).toMatchObject({ ok: true });
      await codex.flush();
      expect((codex.start.mock.calls[0][0] as FanOutRequest).connectors?.map((c) => c.name)).toEqual(['shared']);
      await lib.flush();
    });
  });

  it('records the handoff the asking wake delivers on its tasks', async () => {
    const r = rig('lead');
    expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await r.flush();
    expect((r.start.mock.calls[0][0] as FanOutRequest).handoffId).toBe('h-dispatch');
  });

  it('records the routine whose own conversation asked for its tasks, and none for any other', async () => {
    for (const routine of [{ routineId: 'rt-1', wakeId: 'w-1' }, null]) {
      const r = rig('lead', {}, { routine });
      expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['look it up'], prompt: 'x', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect((r.start.mock.calls[0][0] as FanOutRequest).routineRun).toEqual(routine ?? undefined);
    }
  });

  it('starts nothing the run of a routine may not start, and says why', async () => {
    const refusal = vi.fn(() => 'the routine this work belongs to was paused');
    const r = rig('lead', {}, { routine: { routineId: 'rt-1', wakeId: 'w-0' }, runRefusal: refusal });
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['a'], prompt: 'x', preset: 'repro' }, botCtx('lead'));
    expect(errorOf(res).message).toContain('was paused');
    expect(refusal).toHaveBeenCalledWith(BOT_ID, { routineId: 'rt-1', wakeId: 'w-0' }, 'w-1', 1);
    expect(r.start).not.toHaveBeenCalled();
  });

  it('records the repository its code tasks run in, as the factory spells it', async () => {
    const r = rig('lead');
    expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await r.flush();
    expect((r.start.mock.calls[0][0] as FanOutRequest).repoKey).toBe('github.com/o/r');
  });

  it('a researcher\'s tasks are tainted even from a clean wake; a developer\'s are not', async () => {
    const researcher = rig('lead', { template: 'researcher' });
    expect(await researcher.call({ idempotencyKey: 'wake:w-1:1', titles: ['look it up'], prompt: 'research', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await researcher.flush();
    expect((researcher.start.mock.calls[0][0] as FanOutRequest).caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: true, guest: false });
    const developer = rig('lead', { template: 'developer' });
    expect(await developer.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await developer.flush();
    expect((developer.start.mock.calls[0][0] as FanOutRequest).caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: false, guest: false });
  });

  it('reads the bot repository\'s default branch for the workers\' push rules before anything starts', async () => {
    const r = rig('lead');
    expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await r.flush();
    expect(r.defaultBranchReads).toEqual([{ root: REPO, startedBefore: 0 }]);
    expect(r.start).toHaveBeenCalledTimes(1);
  });

  it('a default branch read but not kept from the workers launches nothing; an unread one falls back to main/master', async () => {
    const r = rig('lead');
    r.setDefaultBranchNote({ name: 'odd name', recorded: false });
    const refused = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'));
    expect(JSON.stringify(refused)).toContain('cannot be kept from its workers');
    expect(r.start).not.toHaveBeenCalled();
    r.setDefaultBranchNote({ name: null, recorded: false });
    r.setWake('w-2');
    expect(await r.call({ idempotencyKey: 'wake:w-2:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    await r.flush();
    expect(r.start).toHaveBeenCalledTimes(1);
  });

  it('a held request and its queued wake retire only once a retry launched a worker: a refusal or a failed launch keeps them', async () => {
    const held = new HeldFanouts({ budget: () => ({ maxConcurrentWorkers: 2 }), openWorkers: () => ({ bot: 2, factory: 2 }), wakes: () => null });
    setHeldFanouts(held);
    const queue = new WakeQueue(wakeQueuePath(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-held-wake-'))));
    queue.load();
    setWakeQueue(queue);
    try {
      const params = { titles: ['fix it'], prompt: 'fix', preset: 'repro' };
      held.hold({ botId: BOT_ID, workspaceId: 'ws-bot', args: params, threadId: 'general', handoffId: 'h-dispatch', tainted: false });
      const wake = queue.enqueue({
        botId: BOT_ID, workspaceId: 'ws-bot', priority: 1, threadId: 'general',
        reason: { kind: 'held_fanout', heldId: 'held-q', heldAt: 1, titles: ['fix it'], args: params, fingerprint: heldFanoutFingerprint(params), tainted: false, handoffId: 'h-dispatch' },
      });
      const kept = (): void => {
        expect(held.list(BOT_ID)).toHaveLength(1);
        expect(queue.get(wake?.id ?? '')?.state).toBe('queued');
      };
      const r = rig('lead');
      // Refused at the default-branch check: nothing launched.
      r.setDefaultBranchNote({ name: 'odd name', recorded: false });
      expect(JSON.stringify(await r.call({ idempotencyKey: 'wake:w-1:1', ...params }, botCtx('lead')))).toContain('cannot be kept from its workers');
      await r.flush();
      kept();
      // Started, but its agent never came up: no worker launched.
      r.setDefaultBranchNote({ name: null, recorded: false });
      r.start.mockImplementationOnce(async (req: FanOutRequest) => ({
        ok: true,
        tasks: req.titles.map((title, index) => ({ index, title, ok: false, taskId: `task-${index}`, workspaceId: `ws-task-${index}`, launchFailed: true })),
      }));
      r.setWake('w-2');
      expect(await r.call({ idempotencyKey: 'wake:w-2:1', ...params }, botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      kept();
      // A worker launched: the hold and its queued wake retire.
      r.setWake('w-3');
      expect(await r.call({ idempotencyKey: 'wake:w-3:1', ...params }, botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(held.list(BOT_ID)).toEqual([]);
      expect(queue.get(wake?.id ?? '')?.state).toBe('dropped');
    } finally {
      setHeldFanouts(null);
      setWakeQueue(null);
      await queue.flush();
    }
  });

  it('a held fan-out\'s wake that reserves its workers hands its slot to the booking; another wake\'s reserve does not', async () => {
    const held = new HeldFanouts({ budget: () => ({ maxConcurrentWorkers: 2 }), openWorkers: () => ({ bot: 0, factory: 0 }), wakes: () => null });
    const reserved = vi.spyOn(held, 'reserved');
    setHeldFanouts(held);
    const queue = new WakeQueue(wakeQueuePath(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-held-reserve-'))));
    queue.load();
    setWakeQueue(queue);
    try {
      const params = { titles: ['fix it'], prompt: 'fix', preset: 'repro' };
      const r = rig('lead');
      r.setDefaultBranchNote({ name: null, recorded: false });
      // An owner's message: its reserve is no held wake's.
      const human = queue.enqueue({ botId: BOT_ID, workspaceId: 'ws-bot', priority: 0, reason: { kind: 'human', text: 'go', source: 'desktop' } });
      queue.start(human?.id ?? '');
      r.setWake(human?.id ?? null);
      expect(await r.call({ idempotencyKey: `wake:${human?.id}:1`, ...params }, botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      queue.finish(human?.id ?? '');
      expect(reserved).not.toHaveBeenCalled();
      // The held wake's turn reserves: its slot is the booking's now.
      const wake = queue.enqueue({
        botId: BOT_ID, workspaceId: 'ws-bot', priority: 1, threadId: 'general',
        reason: { kind: 'held_fanout', heldId: 'held-r', heldAt: 1, titles: ['fix it'], args: params, fingerprint: heldFanoutFingerprint(params), tainted: false, handoffId: 'h-dispatch' },
      });
      queue.start(wake?.id ?? '');
      r.setWake(wake?.id ?? null);
      expect(await r.call({ idempotencyKey: `wake:${wake?.id}:1`, ...params }, botCtx('lead'))).toMatchObject({ ok: true });
      await r.flush();
      expect(reserved.mock.calls).toEqual([[wake?.id]]);
    } finally {
      setHeldFanouts(null);
      setWakeQueue(null);
      await queue.flush();
    }
  });

  it('only the internal workflow port stamps binding/base and retains the existing wake gates', async () => {
    const r = rig('maintainer', {}, { builtinPresets: true });
    const workflow = { id: 'wf-' + 'a'.repeat(24), step: 1 };
    const params = { idempotencyKey: 'wake:w-1:1', titles: ['step'], prompt: 'implement', preset: 'default', workflow, workflowBaseSha: SHA };
    expect((await r.call(params, botCtx('maintainer'))).ok).toBe(true);
    await r.flush();
    expect(r.start.mock.calls[0][0]).not.toHaveProperty('workflow');
    expect(r.start.mock.calls[0][0]).not.toHaveProperty('workflowBaseSha');
    const binding = { ...workflow, baseSha: SHA, repoKey: 'o/r', tainted: true, onStartFailed: vi.fn() };
    expect(await getWorkflowFanout()!({ ...params, idempotencyKey: 'wake:w-1:2' }, botCtx('maintainer'), { ...binding, repoKey: 'other/repo' })).toMatchObject({ ok: false });
    expect(await getWorkflowFanout()!({ ...params, idempotencyKey: 'wake:old:1' }, botCtx('maintainer'), binding)).toMatchObject({ ok: false });
    expect(await getWorkflowFanout()!({ ...params, idempotencyKey: 'wake:w-1:2' }, botCtx('maintainer'), binding)).toMatchObject({ ok: true });
    await r.flush();
    expect(r.start.mock.calls[1][0]).toMatchObject({ workflow, workflowBaseSha: SHA, caller: { tainted: true } });
  });

  it.each(['awaiting approval', 'completed'])('an ordinary fan-out key cannot poll as an accepted workflow while %s', async (phase) => {
    const r = rig('maintainer', {}, { builtinPresets: true });
    if (phase === 'awaiting approval') r.approve();
    const params = { idempotencyKey: 'wake:w-1:1', titles: ['ordinary'], preset: 'default' };
    expect(await r.call(params, botCtx('maintainer'))).toMatchObject({ ok: true, status: 'accepted' });
    if (phase === 'completed') await r.flush();
    const binding = { id: 'wf-' + 'a'.repeat(24), step: 0, repoKey: 'o/r', tainted: false, onStartFailed: vi.fn() };
    expect(await getWorkflowFanout()!(params, botCtx('maintainer'), binding)).toMatchObject({ ok: false });
    if (phase === 'awaiting approval') { r.approve(); await r.flush(); }
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(r.start.mock.calls[0][0]).not.toHaveProperty('workflow');
  });

  it('blocks an accepted workflow when its owner stops during approval without launching a worker', async () => {
    const r = rig('maintainer', {}, { builtinPresets: true });
    r.approve();
    const failed = vi.fn();
    const binding = { id: 'wf-' + 'a'.repeat(24), step: 0, repoKey: 'o/r', tainted: false, onStartFailed: failed };
    expect(await getWorkflowFanout()!({ idempotencyKey: 'wake:w-1:1', titles: ['step'], preset: 'default' }, botCtx('maintainer'), binding)).toMatchObject({ ok: true });
    r.port.refusal = 'the owner stopped this bot'; r.approve(); await r.flush();
    expect(r.start).not.toHaveBeenCalled(); expect(failed).toHaveBeenCalledWith('the owner stopped this bot');
  });

  it('records what a fan-out asked for and which tasks came of it, and starts none that was started before', async () => {
    const r = rig('lead');
    const asked: Array<string | undefined> = [];
    const settled: Array<readonly string[]> = [];
    const record = r.port.recordFanoutKey;
    r.port.recordFanoutKey = (key, request) => { asked.push(request); record(key); };
    r.port.fanoutSettled = (_key, ids) => { settled.push(ids); };
    const call = (n: number) => r.call({ idempotencyKey: `wake:w-1:${n}`, titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'));
    expect(await call(1)).toMatchObject({ ok: true });
    await r.flush();
    expect(asked[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(settled).toEqual([['task-0']]);
    r.port.fanoutBefore = (_b, request) => (request === asked[0] ? 'you started exactly this' : null);
    expect(errorOf(await call(2)).message).toContain('you started exactly this');
    expect(r.start).toHaveBeenCalledTimes(1);
  });

  it('the usage reserve holds a bot\'s fan-out for after the reset and starts nothing', async () => {
    const r = rig('lead', {}, { reserve: () => ({ account: 'default', untilMs: Date.now() + 60_000 }) });
    const held: HeldFanoutRequest[] = [];
    r.port.heldByUsageReserve = (_b, request) => {
      held.push(request);
      return true;
    };
    const err = errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead')));
    expect(err.code).toBe('RESOURCE_EXHAUSTED');
    expect(err.message).toMatch(/the request is held and this bot is woken with it/);
    expect(held.map((h) => h.args.titles)).toEqual([['fix it']]);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.port.seen.size).toBe(0);
  });

  it('a reserve hold that begins after the call holds the bot\'s request again at its launch, once', async () => {
    let hold: { account: string; untilMs: number } | null = null;
    const r = rig('lead', {}, { builtinPresets: true, reserve: () => hold });
    const held: HeldFanoutRequest[] = [];
    r.port.heldByUsageReserve = (_b, request) => {
      held.push(request);
      return true;
    };
    expect((await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], prompt: 'fix', preset: 'default' }, botCtx('lead'))).status).toBe('accepted');
    await r.flush();
    const req = r.start.mock.calls[0][0] as FanOutRequest;
    // Both tasks wait (a slot); the hold begins meanwhile.
    hold = { account: 'default', untilMs: Date.now() + 60_000 };
    expect(req.mayLaunch?.({ index: 0 })).toMatch(/the request is held and this bot is woken with it/);
    expect(req.mayLaunch?.({ index: 1 })).toMatch(/the request is held/);
    expect(held.map((h) => h.args.titles)).toEqual([['a', 'b']]);
  });

  it('keeps each task\'s own words as the bot wrote them, once it may launch; none of an owner\'s', async () => {
    const keep = vi.fn();
    setTaskAsks({ keep } as unknown as TaskAsks);
    try {
      const r = rig('lead', {}, { builtinPresets: true });
      await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], prompt: 'for the shop', taskPrompts: ['fix a', ''], preset: 'default' }, botCtx('lead'));
      await r.flush();
      const req = r.start.mock.calls[0][0] as FanOutRequest;
      // What the worker reads holds the preset's words too.
      expect(req.prompt).not.toBe('for the shop');
      expect(req.mayLaunch?.({ index: 0, taskId: 'wtask-a' })).toBeNull();
      expect(req.mayLaunch?.({ index: 1, taskId: 'wtask-b' })).toBeNull();
      expect(keep.mock.calls).toEqual([['wtask-a', 'for the shop\n\nfix a'], ['wtask-b', 'for the shop']]);
      r.port.launchRefusal = () => 'the agent factory is off';
      expect(req.mayLaunch?.({ index: 0, taskId: 'wtask-c' })).toBe('the agent factory is off');
      expect(keep).toHaveBeenCalledTimes(2);
    } finally {
      setTaskAsks(null);
    }
  });

  it('a request part of which launched is not held again whole; the rest is refused', async () => {
    let hold: { account: string; untilMs: number } | null = null;
    const r = rig('lead', {}, { builtinPresets: true, reserve: () => hold });
    const held: HeldFanoutRequest[] = [];
    r.port.heldByUsageReserve = (_b, request) => {
      held.push(request);
      return true;
    };
    await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], prompt: 'fix', preset: 'default' }, botCtx('lead'));
    await r.flush();
    const req = r.start.mock.calls[0][0] as FanOutRequest;
    expect(req.mayLaunch?.({ index: 0 })).toBeNull();
    hold = { account: 'default', untilMs: Date.now() + 60_000 };
    expect(req.mayLaunch?.({ index: 1 })).toMatch(/start them after the window resets/);
    expect(held).toEqual([]);
  });

  it('refuses a workflow at capacity without holding an unbound retry', async () => {
    const r = rig('maintainer', { budget: { ...DEFAULT_BOT_BUDGETS.maintainer, maxConcurrentWorkers: 1 } }, { builtinPresets: true });
    r.setOpen({ bot: 1, factory: 1 });
    const binding = { id: 'wf-' + 'a'.repeat(24), step: 1, repoKey: 'o/r', baseSha: SHA, tainted: true, onStartFailed: vi.fn() };
    const result = await getWorkflowFanout()!({ idempotencyKey: 'wake:w-1:1', titles: ['step'], preset: 'default' }, botCtx('maintainer'), binding);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain('holds this fan-out');
    expect(r.port.full).toHaveLength(1);
    expect(r.port.full[0].request).toBeUndefined();
    expect(r.start).not.toHaveBeenCalled();
    expect(r.port.seen.size).toBe(0);
  });

  it('a workflow launch does not retire an ordinary held fan-out with the same wire arguments', async () => {
    const held = new HeldFanouts({ budget: () => ({ maxConcurrentWorkers: 1 }), openWorkers: () => ({ bot: 1, factory: 1 }), wakes: () => null });
    setHeldFanouts(held);
    try {
      const params = { titles: ['step'], prompt: 'implement', preset: 'default' };
      held.hold({ botId: BOT_ID, workspaceId: 'ws-bot', args: params, threadId: 'general', handoffId: 'h-dispatch', tainted: false });
      const r = rig('maintainer', {}, { builtinPresets: true });
      const binding = { id: 'wf-' + 'a'.repeat(24), step: 0, repoKey: 'o/r', tainted: false, onStartFailed: vi.fn() };
      expect(await getWorkflowFanout()!({ ...params, idempotencyKey: 'wake:w-1:1' }, botCtx('maintainer'), binding)).toMatchObject({ ok: true });
      await r.flush();
      expect(r.start).toHaveBeenCalledTimes(1);
      expect(held.list(BOT_ID)).toHaveLength(1);
    } finally {
      setHeldFanouts(null);
    }
  });

  it('verify preset at a detached SHA: repo from the profile, bot origin, preset and checkout on the request', async () => {
    const r = rig('verifier');
    const res = await r.call(
      { idempotencyKey: 'wake:w-1:1', titles: ['verify #12'], prompt: 'gate it', preset: 'verify', checkout: { sha: SHA, fetchRef: 'pull/12/head' } },
      botCtx('verifier'),
    );
    expect(res).toMatchObject({ ok: true, status: 'accepted', repoPath: REPO, ownerWorkspaceId: 'ws-bot' });
    await r.flush();
    const req = r.start.mock.calls[0][0] as FanOutRequest;
    expect(req).toMatchObject({
      repoPath: REPO,
      verifiedWorkspaceId: 'ws-bot',
      caller: { kind: 'bot', botId: BOT_ID },
      preset: 'verify',
      checkout: { sha: SHA, detached: true, fetchRef: 'pull/12/head' },
    });
    expect(req.idempotencyKey).toBe(`ws-bot::bot::${BOT_ID}::wake:w-1:1`);
    // No pane anchor: the only renderer call is the approval gate.
    expect(vi.mocked(sendToRenderer).mock.calls.map((c) => c[1])).toEqual(['fanout.requestApproval']);
    expect(r.port.started).toEqual([['task-0']]);
  });

  it('records the running wake\'s thread on the request, read from main\'s wake state', async () => {
    const r = rig('verifier');
    r.setThread('pr:Acme/App#12');
    expect((await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'))).status)
      .toBe('accepted');
    await r.flush();
    // The canonical spelling: one PR is one thread however it was written.
    expect((r.start.mock.calls[0][0] as FanOutRequest).threadId).toBe('pr:github.com/acme/app#12');
  });

  it('records no thread for a wake in general or with none, nor for General named', async () => {
    const cases: Array<[string | null, string | undefined]> = [['general', undefined], [null, undefined], ['not a thread', undefined], ['pr:o/r#12', 'general']];
    for (const [t, named] of cases) {
      const r = rig('verifier');
      r.setThread(t);
      const res = await r.call(
        { idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', checkout: { sha: SHA }, ...(named ? { threadId: named } : {}) },
        botCtx('verifier'),
      );
      expect(res.status).toBe('accepted');
      await r.flush();
      expect(r.start.mock.calls[0][0] as FanOutRequest).not.toHaveProperty('threadId');
    }
  });

  it('records when the wake\'s words were said, and starts nothing in work the bot has no part in', async () => {
    const r = rig('verifier');
    r.port.currentWakeAskedAt = () => 1_234;
    const args = { idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', checkout: { sha: SHA } };
    const rooms = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wmux-fanout-rooms-'));
    setRoomWriter(new RoomWriter({ dir: rooms, workOf: () => ({ bots: [], from: 'dm:bot-0000beef' }) }));
    try {
      expect(await r.call({ ...args, threadId: 'handoff:h-9' }, botCtx('verifier'))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('a bot posts in a group chat it is in and in work it takes part in') } });
    } finally {
      setRoomWriter(null);
      fs.rmSync(rooms, { recursive: true, force: true });
    }
    expect(r.start).not.toHaveBeenCalled();
    expect((await r.call(args, botCtx('verifier'))).status).toBe('accepted');
    await r.flush();
    expect((r.start.mock.calls[0][0] as FanOutRequest).askedAt).toBe(1_234);
  });

  it('records the thread the bot names over its wake\'s: a wake about one PR starting the next', async () => {
    for (const [named, recorded] of [['pr:o/r#31', 'pr:github.com/o/r#31'], [`dm:${BOT_ID}`, `dm:${BOT_ID}`]] as const) {
      const r = rig('verifier');
      r.setThread('pr:o/r#12');
      const res = await r.call(
        { idempotencyKey: 'wake:w-1:1', titles: ['verify #31'], preset: 'verify', checkout: { sha: SHA }, threadId: named },
        botCtx('verifier'),
      );
      expect(res.status).toBe('accepted');
      await r.flush();
      expect((r.start.mock.calls[0][0] as FanOutRequest).threadId).toBe(recorded);
    }
  });

  it('refuses a thread the bot may not post in, or one that is no thread, before anything starts', async () => {
    for (const named of ['dm:bot-99999999', 'group:grp-0a1b2c3d', 'not a thread']) {
      const r = rig('verifier');
      r.setThread('pr:o/r#12');
      const res = await r.call(
        { idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', checkout: { sha: SHA }, threadId: named },
        botCtx('verifier'),
      );
      expect(errorOf(res)).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('thread') });
      await r.flush();
      expect(r.start).not.toHaveBeenCalled();
    }
  });

  it('takes a group chat the bot is in, and another bot\'s 1:1 only from the wake running in it', async () => {
    const OTHER_DM = 'dm:bot-99999999';
    let wakeThread: string | null = null;
    setFactoryRoomPorts(() => ({
      currentWakeThread: () => wakeThread as ThreadId | null,
      groups: { byThread: (_ws, t) => (t === 'group:grp-0a1b2c3d' ? { memberIds: [BOT_ID] } : t === 'group:grp-0b0b0b0b' ? { memberIds: ['bot-99999999'] } : null) as BotGroup | null },
    }));
    try {
      const attempt = async (named: string): Promise<Record<string, unknown>> =>
        rig('verifier').call({ idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', checkout: { sha: SHA }, threadId: named }, botCtx('verifier'));
      expect((await attempt('group:grp-0a1b2c3d')).status).toBe('accepted');
      expect(errorOf(await attempt('group:grp-0b0b0b0b')).code).toBe('INVALID_ARGUMENT');
      expect(errorOf(await attempt(OTHER_DM)).code).toBe('INVALID_ARGUMENT');
      wakeThread = OTHER_DM;
      expect((await attempt(OTHER_DM)).status).toBe('accepted');
    } finally {
      setFactoryRoomPorts(() => null);
    }
  });

  it('with no thread named, records the PR its tasks check out (pull/<n>/head) over a subject wake\'s, not over a conversation\'s', async () => {
    const cases: Array<[string | null, string]> = [
      ['pr:o/r#12', 'pr:github.com/o/r#31'],
      [null, 'pr:github.com/o/r#31'],
      ['handoff:h-x', 'handoff:h-x'],
      [`dm:${BOT_ID}`, `dm:${BOT_ID}`],
    ];
    for (const [wakeThread, recorded] of cases) {
      const r = rig('verifier');
      r.setThread(wakeThread);
      const res = await r.call(
        { idempotencyKey: 'wake:w-1:1', titles: ['verify #31'], preset: 'verify', checkout: { sha: SHA, fetchRef: 'pull/31/head' } },
        botCtx('verifier'),
      );
      expect(res.status).toBe('accepted');
      await r.flush();
      expect((r.start.mock.calls[0][0] as FanOutRequest).threadId).toBe(recorded);
    }
  });

  it('records the handoff the task\'s subject belongs to (HandoffRouter.taskHandoff), not always the wake\'s', async () => {
    const PR31 = 'pr:github.com/o/r#31';
    const cases: Array<[string | null, Record<string, unknown>, Record<string, unknown>]> = [
      // A wake about PR #12 starting the worker for #31: its subject is #31's thread and PR.
      ['pr:o/r#12', { checkout: { sha: SHA, fetchRef: 'pull/31/head' } }, { threadId: PR31, pr: { number: 31, threadId: PR31 } }],
      // A handoff's own thread stays the task's, but the PR it checks out is still its subject.
      ['handoff:h-x', { checkout: { sha: SHA, fetchRef: 'pull/31/head' } }, { pr: { number: 31, threadId: PR31 } }],
      // A named PR thread names the PR too.
      ['pr:o/r#12', { checkout: { sha: SHA }, threadId: 'pr:o/r#31' }, { threadId: PR31, pr: { number: 31, threadId: PR31 } }],
      ['handoff:h-x', { checkout: { sha: SHA }, threadId: 'handoff:h-y' }, { threadId: 'handoff:h-y' }],
      ['pr:o/r#12', { checkout: { sha: SHA } }, {}],
      // General names no subject; the PR checked out still is one.
      ['pr:o/r#12', { checkout: { sha: SHA, fetchRef: 'pull/31/head' }, threadId: 'general' }, { pr: { number: 31, threadId: PR31 } }],
    ];
    for (const [wakeThread, extra, subject] of cases) {
      for (const answer of ['h-31', null]) {
        const r = rig('verifier');
        r.setThread(wakeThread);
        const taskHandoff = vi.fn(() => answer);
        r.port.taskHandoff = taskHandoff;
        expect((await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', ...extra }, botCtx('verifier'))).status).toBe('accepted');
        await r.flush();
        expect(taskHandoff).toHaveBeenCalledWith({ workspaceId: 'ws-bot', botId: BOT_ID }, subject, 'h-dispatch');
        const req = r.start.mock.calls[0][0] as FanOutRequest;
        if (answer) expect(req.handoffId).toBe(answer);
        else expect(req).not.toHaveProperty('handoffId');
      }
    }
  });

  it('the same wake key twice polls the first fan-out; a retried turn cannot start a second', async () => {
    const r = rig('verifier');
    const params = { idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', checkout: { sha: SHA } };
    expect((await r.call(params, botCtx('verifier'))).status).toBe('accepted');
    await r.flush();
    expect((await r.call(params, botCtx('verifier'))).status).toBe('completed');
    expect(r.start).toHaveBeenCalledTimes(1);
  });

  it('refuses a key that is not the running wake\'s, and any fan-out between wakes', async () => {
    const r = rig('verifier');
    const base = { titles: ['verify'], preset: 'verify', checkout: { sha: SHA } };
    expect(errorOf(await r.call({ ...base, idempotencyKey: 'fanout-1' }, botCtx('verifier'))).code).toBe('INVALID_ARGUMENT');
    expect(errorOf(await r.call({ ...base, idempotencyKey: 'wake:w-other:1' }, botCtx('verifier'))).code).toBe('INVALID_ARGUMENT');
    expect(errorOf(await r.call({ ...base, idempotencyKey: 'wake:w-1:99' }, botCtx('verifier'))).code).toBe('INVALID_ARGUMENT');
    r.setWake(null);
    expect(errorOf(await r.call({ ...base, idempotencyKey: 'wake:w-1:1' }, botCtx('verifier'))).code).toBe('FAILED_PRECONDITION');
    expect(r.start).not.toHaveBeenCalled();
  });

  it('refuses a preset that is no bot preset, a missing preset, and worktree:false; any bot may use every bot preset', async () => {
    const v = rig('verifier');
    expect(errorOf(await v.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'wizard' }, botCtx('verifier'))).code).toMatch(/NOT_AUTHORIZED|INVALID_ARGUMENT/);
    expect(errorOf(await v.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'] }, botCtx('verifier'))).code).toBe('NOT_AUTHORIZED');
    const lead = rig('lead');
    const res = errorOf(await lead.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'default' }, botCtx('lead')));
    expect(res).toMatchObject({ code: 'NOT_AUTHORIZED' });
    expect(res.message).toMatch(/worktree/);
    expect(v.start).not.toHaveBeenCalled();
    const moa = rig('moa');
    expect((await moa.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('moa'))).status).toBe('accepted');
  });

  it('checkout: bot + verify only, and a well-formed sha / fetchRef', async () => {
    const triage = rig('triage');
    expect(errorOf(await triage.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'repro', checkout: { sha: SHA } }, botCtx('triage'))).code)
      .toBe('INVALID_ARGUMENT');
    const v = rig('verifier');
    expect(errorOf(await v.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: 'abc' } }, botCtx('verifier'))).code)
      .toBe('INVALID_ARGUMENT');
    expect(errorOf(await v.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA, fetchRef: '+refs/heads/main:refs/heads/x' } }, botCtx('verifier'))).code)
      .toBe('INVALID_ARGUMENT');
    // A pane caller may not name a checkout at all.
    const pane = await v.call({ idempotencyKey: 'k', senderPtyId: 'pty-1', titles: ['x'], checkout: { sha: SHA } }, { origin: 'local' });
    expect(pane.ok).toBe(false);
  });

  it('checkout.fetchRef is the review head ref of the bot\'s host: pull/<n>/head on GitHub, merge-requests/<n>/head on GitLab', () => {
    const GL = 'gitlab.example.com/group/proj';
    expect(parseCheckout({ sha: SHA, fetchRef: 'merge-requests/12/head' }, GL)).toEqual({ sha: SHA, detached: true, fetchRef: 'merge-requests/12/head' });
    expect(parseCheckout({ sha: SHA, fetchRef: 'pull/12/head' }, 'github.com/o/r')).toEqual({ sha: SHA, detached: true, fetchRef: 'pull/12/head' });
    // The other host's ref style, and an unknown host, are refused.
    expect(parseCheckout({ sha: SHA, fetchRef: 'pull/12/head' }, GL)).toEqual({ error: expect.stringMatching(/merge-requests\/<number>\/head/) });
    expect(parseCheckout({ sha: SHA, fetchRef: 'merge-requests/12/head' }, 'github.com/o/r')).toEqual({ error: expect.stringMatching(/pull\/<number>\/head/) });
    expect(parseCheckout({ sha: SHA, fetchRef: 'merge-requests/12/head' })).toHaveProperty('error');
    for (const bad of ['merge-requests/0/head', 'merge-requests/12/merge', 'merge-requests/12/head:x', 'refs/merge-requests/12/head', 'merge-requests/1234567890/head', '+merge-requests/12/head']) {
      expect(parseCheckout({ sha: SHA, fetchRef: bad }, GL)).toHaveProperty('error');
    }
    expect(parseCheckout({ sha: SHA }, GL)).toEqual({ sha: SHA, detached: true });
  });

  it('a full worker slot (the bot\'s or the factory\'s) is reported as workers_full and held, not as an exhausted budget', async () => {
    const r = rig('verifier'); // maxConcurrentWorkers 1
    r.setOpen({ bot: 1, factory: 1 });
    const own = errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier')));
    expect(own.code).toBe('RESOURCE_EXHAUSTED');
    expect(own.message).toMatch(/not a budget limit/);
    expect(own.message).toMatch(/wakes you/);
    r.setOpen({ bot: 0, factory: 3 });
    expect(errorOf(await r.call({ idempotencyKey: 'wake:w-1:2', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'))).code).toBe('RESOURCE_EXHAUSTED');
    expect(r.port.exhausted).toEqual([]);
    expect(r.port.full.map(({ scope, running, limit }) => ({ scope, running, limit }))).toEqual([
      { scope: 'bot', running: 1, limit: 1 },
      { scope: 'factory', running: 3, limit: 3 },
    ]);
    // The request is held as the bot's tool arguments, with the wake's handoff.
    expect(r.port.full[0].request).toMatchObject({
      args: { titles: ['x'], preset: 'verify', checkout: { sha: SHA } },
      tainted: false,
      handoffId: 'h-dispatch',
    });
    expect(r.start).not.toHaveBeenCalled();
  });

  it('the wmux-wide live cap full of the owner\'s fan-outs holds the bot\'s request too, instead of a refusal that loses it', async () => {
    const r = rig('verifier');
    r.setLiveTasks(FANOUT_LIVE_TASK_CAP);
    const e = errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier')));
    expect(e.code).toBe('RESOURCE_EXHAUSTED');
    expect(e.message).toMatch(/all 8 tasks that can run at once across wmux are in use \(8 of 8/);
    expect(e.message).toMatch(/wakes you/);
    expect(r.port.full.map(({ scope, running, limit }) => ({ scope, running, limit }))).toEqual([{ scope: 'wmux', running: 8, limit: 8 }]);
    expect(r.port.full[0].request).toMatchObject({ args: { titles: ['x'], preset: 'verify' } });
    expect(r.start).not.toHaveBeenCalled();
    // One live slot frees: the same request starts.
    r.setLiveTasks(FANOUT_LIVE_TASK_CAP - 1);
    expect((await r.call({ idempotencyKey: 'wake:w-1:2', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'))).ok).toBe(true);
  });

  it('more tasks than the bot\'s slots hold: a batch-size refusal, reported as workers_full only while its slots are all in use', async () => {
    const r = rig('lead', { budget: { ...DEFAULT_BOT_BUDGETS.lead, maxConcurrentWorkers: 1 } }, { builtinPresets: true });
    const two = { titles: ['x', 'y'], prompt: 'build it', preset: 'default' };
    expect(errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', ...two }, botCtx('lead'))).message).toMatch(/start at most 1 task per fan-out/);
    expect(r.port.full).toEqual([]);
    r.setOpen({ bot: 1, factory: 1 });
    expect(errorOf(await r.call({ idempotencyKey: 'wake:w-1:2', ...two }, botCtx('lead'))).message).toMatch(/start at most 1 task per fan-out/);
    expect(r.port.full).toEqual([{ scope: 'bot', running: 1, limit: 1 }]);
    expect(r.port.exhausted).toEqual([]);
  });

  it('a bot with no worker slots (the first run\'s) starts nothing, holds nothing, and its card says why', async () => {
    const r = rig('lead', { budget: { ...DEFAULT_BOT_BUDGETS.lead, maxConcurrentWorkers: 0 } }, { builtinPresets: true });
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], prompt: 'write the README', preset: 'default' }, botCtx('lead'));
    expect(errorOf(res)).toMatchObject({ code: 'RESOURCE_EXHAUSTED', message: WORKERS_OFF_TEXT });
    await r.flush();
    expect(r.start).not.toHaveBeenCalled();
    expect(r.port.full).toEqual([{ scope: 'bot', running: 0, limit: 0, request: undefined }]);
    expect(r.port.seen.size).toBe(0);
  });

  it('worker hours used up stay a budget refusal, and nothing is held', async () => {
    const r = rig('verifier', { budget: { ...DEFAULT_BOT_BUDGETS.verifier, maxWorkerHoursPerDay: 0 } });
    expect(errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'))).code).toBe('RESOURCE_EXHAUSTED');
    expect(r.port.exhausted).toEqual(['worker_hours_day']);
    expect(r.port.full).toEqual([]);
  });

  it('reads the workers\' panes fresh before the factory-wide cap check (#2255)', async () => {
    const r = rig('verifier');
    // The last check saw three live workers; two have paused since.
    r.setOpen({ bot: 0, factory: 3 });
    r.port.refreshLiveness = async () => {
      r.setOpen({ bot: 0, factory: 1 });
    };
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    expect(res.status).toBe('accepted');
    expect(r.port.exhausted).toEqual([]);
  });

  it('a poll of a known key answers without waiting on the panes read (#2255)', async () => {
    const r = rig('verifier');
    const params = { idempotencyKey: 'wake:w-1:1', titles: ['verify'], preset: 'verify', checkout: { sha: SHA } };
    expect((await r.call(params, botCtx('verifier'))).status).toBe('accepted');
    await r.flush();
    const refresh = vi.fn(() => new Promise<void>(() => undefined));
    r.port.refreshLiveness = refresh;
    expect((await r.call(params, botCtx('verifier'))).status).toBe('completed');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a panes read that hangs delays a new fan-out by the bounded wait only (#2255)', async () => {
    const r = rig('verifier');
    r.port.refreshLiveness = () => new Promise<void>(() => undefined);
    const at = Date.now();
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    expect(res.status).toBe('accepted');
    expect(Date.now() - at).toBeLessThan(5_000);
  });

  it('a second concurrent start counts the first one still being started', async () => {
    const r = rig('verifier');
    const first = r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    const second = r.call({ idempotencyKey: 'wake:w-1:2', titles: ['y'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe('accepted');
    expect(errorOf(b).code).toBe('RESOURCE_EXHAUSTED');
  });

  it('a bot without a repository cannot fan out', async () => {
    const r = rig('verifier', { repo: undefined });
    expect(errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'))).code).toBe('FAILED_PRECONDITION');
  });

  it('refuses files its push could not read as meant, and takes braces', async () => {
    const r = rig('lead', {}, { builtinPresets: true });
    expect(errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x', 'y'], files: [['docs'], ['src/@(api|ui)/**']] }, botCtx('lead')))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('files[1]') });
    expect(r.start).not.toHaveBeenCalled();
    expect(await r.call({ idempotencyKey: 'wake:w-1:2', titles: ['x'], files: [['src/{api,ui}/**']], preset: 'default' }, botCtx('lead'))).toMatchObject({ status: 'accepted' });
  });

  it('refuses roles/agents instead of a preset, and dependsOn', async () => {
    const lead = rig('lead');
    expect(errorOf(await lead.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], agents: [{ agent: 'codex' }] }, botCtx('lead'))).code).toBe('NOT_AUTHORIZED');
    expect(errorOf(await lead.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], roles: ['Builder'] }, botCtx('lead'))).code).toBe('NOT_AUTHORIZED');
    const v = rig('verifier');
    expect(errorOf(await v.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], preset: 'verify', dependsOn: [[], [0]] }, botCtx('verifier'))).code)
      .toBe('INVALID_ARGUMENT');
    expect(lead.start).not.toHaveBeenCalled();
  });

  it('a key accepted before a restart answers "already ran" and starts nothing; accepted keys are recorded', async () => {
    const r = rig('verifier');
    r.port.seen.add(`ws-bot::bot::${BOT_ID}::wake:w-1:1`);
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    expect(res).toMatchObject({ ok: false, status: 'expired' });
    expect(r.start).not.toHaveBeenCalled();
    await r.call({ idempotencyKey: 'wake:w-1:2', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    expect(r.port.seen.has(`ws-bot::bot::${BOT_ID}::wake:w-1:2`)).toBe(true);
  });

  it('a bot disabled or its wake interrupted while the approval was up launches nothing', async () => {
    const r = rig('verifier');
    r.approve(); // hold the approval
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    expect(res.status).toBe('accepted');
    r.port.refusal = 'the bot was removed or disabled';
    await r.flush();
    r.approve(); // answer it
    await r.flush();
    expect(r.start).not.toHaveBeenCalled();
    expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'))).toMatchObject({ status: 'denied' });
  });

  it('the factory switched off refuses a new fan-out at the call, and a pending one at its launch', async () => {
    const r = rig('verifier');
    r.port.refusal = 'the agent factory is off';
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    expect(res).toMatchObject({ ok: false, error: { code: 'FAILED_PRECONDITION', message: expect.stringContaining('the agent factory is off') } });
    expect(r.start).not.toHaveBeenCalled();
    // Accepted while on, switched off while its approval was up.
    r.port.refusal = null;
    r.approve();
    expect((await r.call({ idempotencyKey: 'wake:w-1:2', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'))).status).toBe('accepted');
    r.port.refusal = 'the agent factory is off';
    await r.flush();
    r.approve();
    await r.flush();
    expect(r.start).not.toHaveBeenCalled();
  });

  it('the service asks the bot port again right before each worker spawns', async () => {
    const r = rig('verifier');
    await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier'));
    await r.flush();
    const req = r.start.mock.calls[0][0] as FanOutRequest;
    expect(req.mayLaunch?.()).toBeNull();
    r.port.refusal = 'the agent factory is off';
    expect(req.mayLaunch?.()).toBe('the agent factory is off');
  });

  it('botLaunchRefusal: off refuses whatever the bot and wake say; on, the bot and the wake decide', () => {
    const on: Pick<BotProfile, 'enabled' | 'parked'> = { enabled: true };
    expect(botLaunchRefusal(false, on, 'running')).toBe('the agent factory is off');
    expect(botLaunchRefusal(true, on, 'running')).toBeNull();
    expect(botLaunchRefusal(true, on, 'done')).toBeNull();
    expect(botLaunchRefusal(true, null, 'running')).toMatch(/removed or disabled/);
    expect(botLaunchRefusal(true, { enabled: true, parked: { reason: 'human', at: 1 } }, 'running')).toMatch(/parked/);
    expect(botLaunchRefusal(true, on, 'interrupted')).toMatch(/interrupted/);
    expect(botLaunchRefusal(true, on, null)).toMatch(/gone/);
  });

  describe('built-in role presets (worktask/botFanoutPresets.ts)', () => {
    it('a bot resolves its role preset from the built-ins, never the operator presets', async () => {
      const r = rig('verifier', {}, { builtinPresets: true });
      const res = await r.call(
        { idempotencyKey: 'wake:w-1:1', titles: ['verify #12'], prompt: 'PR #12 at this head', preset: 'verify', checkout: { sha: SHA } },
        botCtx('verifier'),
      );
      expect(res.status).toBe('accepted');
      await r.flush();
      const req = r.start.mock.calls[0][0] as FanOutRequest;
      // The preset's worker prompt goes first, the bot's own after it.
      expect(req.prompt.startsWith('# Verify worker')).toBe(true);
      expect(req.prompt).toContain(SHA);
      expect(req.prompt.endsWith('PR #12 at this head')).toBe(true);
      // Unattended whatever the operator's fan-out setting ('auto' in the rig).
      expect(req.workerPermissionMode).toBe('bypassPermissions');
      expect(req.agents).toEqual([{ agent: 'claude' }]);
      expect(req.preset).toBe('verify');
    });

    it('the lead\'s default preset is a worktree preset (an operator "default" never applies to a bot)', async () => {
      const lead = rig('lead', {}, { builtinPresets: true });
      const res = await lead.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], prompt: 'build it', preset: 'default' }, botCtx('lead'));
      expect(res.status).toBe('accepted');
      await lead.flush();
      const req = lead.start.mock.calls[0][0] as FanOutRequest;
      expect(req.worktree).toBeUndefined();
      expect(req.prompt.startsWith('# Task worker')).toBe(true);
      expect(req.checkout).toBeUndefined();
    });

    it('a bot without a repository runs a research task in a scratch folder under its own data folder', async () => {
      const r = rig('lead', { repo: undefined, template: 'researcher' }, { builtinPresets: true });
      const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['who else does this'], prompt: 'compare the competitors', preset: 'research' }, botCtx('lead'));
      expect(res.status).toBe('accepted');
      await r.flush();
      const req = r.start.mock.calls[0][0] as FanOutRequest;
      const root = nodePath.join(WMUX_DIR, 'factory', 'research', BOT_ID);
      expect(req).toMatchObject({ worktree: false, outputRoot: root, repoPath: root, preset: 'research' });
      expect(req.prompt.startsWith('# Research worker')).toBe(true);
      expect(req.prompt.endsWith('compare the competitors')).toBe(true);
      // No repository: no default branch to read, no git at all.
      expect(r.defaultBranchReads).toEqual([]);
      expect(git).not.toHaveBeenCalled();
    });

    it('every preset that changes code still needs the repository, and says research does not', async () => {
      const r = rig('lead', { repo: undefined }, { builtinPresets: true });
      for (const preset of ['default', 'repro', 'maintain']) {
        const err = errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], prompt: 'p', preset }, botCtx('lead')));
        expect(err.code).toBe('FAILED_PRECONDITION');
        expect(err.message).toMatch(/no repository[\s\S]*preset "research"/);
      }
      expect(r.start).not.toHaveBeenCalled();
    });

    it('a research task is tainted even from a clean wake (its worker reads the web)', async () => {
      const r = rig('lead', {}, { builtinPresets: true });
      r.setTainted(false);
      expect((await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['q'], prompt: 'q', preset: 'research' }, botCtx('lead'))).status).toBe('accepted');
      await r.flush();
      expect((r.start.mock.calls[0][0] as FanOutRequest).caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: true, guest: false });
    });

    it('a bot whose workers run on codex is told research needs claude workers', async () => {
      const r = rig('lead', { repo: undefined, workerAgent: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' } }, { builtinPresets: true });
      const err = errorOf(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['q'], prompt: 'q', preset: 'research' }, botCtx('lead')));
      expect(err.code).toBe('FAILED_PRECONDITION');
      expect(err.message).toMatch(/claude workers only[\s\S]*codex/);
      expect(r.start).not.toHaveBeenCalled();
    });

    it('a bot with a repository runs research outside it too', async () => {
      const r = rig('lead', {}, { builtinPresets: true });
      expect((await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['q'], prompt: 'q', preset: 'research' }, botCtx('lead'))).status).toBe('accepted');
      await r.flush();
      const req = r.start.mock.calls[0][0] as FanOutRequest;
      expect(req.worktree).toBe(false);
      expect(req.repoPath).not.toBe(REPO);
      expect(req.repoKey).toBeUndefined();
      expect(r.defaultBranchReads).toEqual([]);
    });

    it('every task runs on the engine the owner picked for the bot; the preset\'s own engine otherwise', async () => {
      const codex = rig('lead', { workerAgent: { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' } }, { builtinPresets: true });
      expect((await codex.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], prompt: 'build it', preset: 'default' }, botCtx('lead'))).status).toBe('accepted');
      await codex.flush();
      expect((codex.start.mock.calls[0][0] as FanOutRequest).agents).toEqual([
        { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
        { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
      ]);
      const plain = rig('lead', {}, { builtinPresets: true });
      expect((await plain.call({ idempotencyKey: 'wake:w-1:1', titles: ['a'], prompt: 'build it', preset: 'default' }, botCtx('lead'))).status).toBe('accepted');
      await plain.flush();
      expect((plain.start.mock.calls[0][0] as FanOutRequest).agents).toEqual([{ agent: 'claude' }]);
      // The bot still cannot name an engine itself.
      expect((await codex.call({ idempotencyKey: 'wake:w-1:2', titles: ['x'], agents: [{ agent: 'claude' }] }, botCtx('lead'))).status).not.toBe('accepted');
    });

    it('a model-only worker pick (the developer template\'s) puts every task on that model; research keeps working on it', async () => {
      const r = rig('lead', { workerAgent: { agent: 'claude', model: 'opus' } }, { builtinPresets: true });
      expect((await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], prompt: 'build it', preset: 'default' }, botCtx('lead'))).status).toBe('accepted');
      expect((await r.call({ idempotencyKey: 'wake:w-1:2', titles: ['q'], prompt: 'q', preset: 'research' }, botCtx('lead'))).status).toBe('accepted');
      await r.flush();
      expect((r.start.mock.calls[0][0] as FanOutRequest).agents).toEqual([{ agent: 'claude', model: 'opus' }, { agent: 'claude', model: 'opus' }]);
      expect((r.start.mock.calls[1][0] as FanOutRequest).agents).toEqual([{ agent: 'claude', model: 'opus' }]);
    });

    it('verify refuses a fan-out without a checkout; the other presets refuse one', async () => {
      const v = rig('verifier', {}, { builtinPresets: true });
      const err = errorOf(await v.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'verify' }, botCtx('verifier')));
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.message).toMatch(/checkout/);
      const t = rig('triage', {}, { builtinPresets: true });
      expect(errorOf(await t.call({ idempotencyKey: 'wake:w-1:1', titles: ['x'], preset: 'repro', checkout: { sha: SHA } }, botCtx('triage'))).code)
        .toBe('INVALID_ARGUMENT');
      expect(v.start).not.toHaveBeenCalled();
      expect(t.start).not.toHaveBeenCalled();
    });

    it('verify starts one worker per fan-out', async () => {
      const v = rig('verifier', {}, { builtinPresets: true });
      const err = errorOf(await v.call({ idempotencyKey: 'wake:w-1:1', titles: ['a', 'b'], preset: 'verify', checkout: { sha: SHA } }, botCtx('verifier')));
      expect(err.code).toBe('INVALID_ARGUMENT');
    });

    it('a task prompt that no longer fits with the worker prompt is refused', async () => {
      const lead = rig('lead', {}, { builtinPresets: true });
      const big = 'x'.repeat(8 * 1024 - 200);
      const err = errorOf(await lead.call({ idempotencyKey: 'wake:w-1:1', titles: ['a'], prompt: big, preset: 'default' }, botCtx('lead')));
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(lead.start).not.toHaveBeenCalled();
    });
  });
});

describe('bot worker count (gap 3)', () => {
  const row = (id: string, status: string, over: Record<string, unknown> = {}) =>
    ({ id, status, dispatch: { origin: { kind: 'bot', botId: BOT_ID }, preset: 'verify' }, ...over }) as Parameters<typeof countOpenBotWorkers>[0][number];

  it('a verify task done with its verdict recorded holds no worker slot; every other open bot task does', () => {
    const rows = [
      row('t-verdicted', 'review_requested'),
      row('t-waiting', 'review_requested'),
      row('t-working', 'working'),
      row('t-lead', 'review_requested', { dispatch: { origin: { kind: 'bot', botId: 'bot-other00' }, preset: 'default' } }),
      row('t-human', 'working', { dispatch: { origin: { kind: 'pane' } } }),
    ];
    const asked: string[][] = [];
    const counts = countOpenBotWorkers(rows, BOT_ID, (ids) => {
      asked.push([...ids]);
      return new Set(ids.filter((id) => id === 't-verdicted'));
    });
    // Only review_requested verify rows are looked up.
    expect(asked).toEqual([['t-verdicted', 't-waiting']]);
    expect(counts).toEqual({ bot: 2, factory: 3 });
  });

  it('reads verdicts from verdict.recorded facts, and counts as open when the log cannot be read', () => {
    const facts = [
      { kind: 'verdict.recorded', ref: { taskId: 't-1' } },
      { kind: 'task.done', ref: { taskId: 't-2' } },
    ];
    const log = {
      readWhere: (_after: number, match: (f: unknown) => boolean, limit: number) => ({ facts: facts.filter(match).slice(0, limit), lastSeq: 2 }),
    };
    expect([...verdictedTaskIds(['t-1', 't-2'], log)]).toEqual(['t-1']);
    expect(verdictedTaskIds(['t-1'], null).size).toBe(0);
    expect(verdictedTaskIds(['t-1'], { readWhere: () => { throw new Error('gone'); } }).size).toBe(0);
  });
});

describe('task.fanout.start — a bot hears whether its workers started (A2)', () => {
  it('accepted says "starting"; once the start settles the bot is told per task, in the thread it asked from', async () => {
    const r = rig('lead');
    r.setThread('general');
    const res = await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'));
    expect(res).toMatchObject({ ok: true, status: 'accepted', starting: true, note: BOT_FANOUT_STARTING_NOTE });
    await r.flush();
    expect(r.port.outcomes).toEqual([{
      workspaceId: 'ws-bot', threadId: 'general', key: 'ws-bot::bot::bot-0a1b2c3d::wake:w-1:1', tainted: false,
      tasks: [{ index: 0, title: 'fix it', taskId: 'task-0', started: true }],
    }]);
  });

  it('a task that got no workspace, or a fan-out that failed before its tasks, is told as could not start, in plain words', async () => {
    const r = rig('verifier');
    r.start.mockImplementationOnce(async (req: FanOutRequest) => ({
      ok: false, tasks: [{ index: 0, title: req.titles[0], ok: false, taskId: 'task-0', error: 'worktree add failed: branch already exists' }],
    }));
    await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['verify #1'], prompt: 'v', preset: 'repro' }, botCtx('verifier'));
    await r.flush();
    expect(r.port.outcomes[0].tasks).toEqual([{ index: 0, title: 'verify #1', taskId: 'task-0', started: false, reason: 'its worktree could not be created', detail: 'worktree add failed: branch already exists' }]);
    r.setWake('w-2');
    r.start.mockImplementationOnce(async () => ({ ok: false, error: 'fanout preflight failed: could not fetch pull/1/head', tasks: [] }));
    await r.call({ idempotencyKey: 'wake:w-2:1', titles: ['verify #1'], prompt: 'v', preset: 'repro' }, botCtx('verifier'));
    await r.flush();
    expect(r.port.outcomes[1].tasks).toEqual([{ index: 0, title: 'verify #1', started: false, reason: 'the code it was to check could not be fetched from the repository', detail: 'fanout preflight failed: could not fetch pull/1/head' }]);
  });

  it('a pane whose agent never came up is no started worker', async () => {
    const r = rig('lead');
    r.start.mockImplementationOnce(async (req: FanOutRequest) => ({
      ok: false, tasks: [{ index: 0, title: req.titles[0], ok: false, taskId: 'task-0', workspaceId: 'ws-task-0', launchFailed: true, error: 'the agent did not start in pane p-1' }],
    }));
    await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'));
    await r.flush();
    expect(r.port.outcomes[0].tasks).toEqual([{ index: 0, title: 'fix it', taskId: 'task-0', started: false, reason: 'its pane could not be opened', detail: 'the agent did not start in pane p-1' }]);
  });

  it('a fan-out the approval step stopped is told as could not start', async () => {
    const r = rig('lead');
    vi.mocked(sendToRenderer).mockImplementation(async () => ({ approved: false, outcome: 'declined' }));
    await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'));
    await r.flush();
    expect(r.start).not.toHaveBeenCalled();
    expect(r.port.outcomes[0].tasks).toEqual([{ index: 0, title: 'fix it', started: false, reason: 'the owner declined it' }]);
  });

  it('a bot that may not act now (stopped, parked, off) is not told', async () => {
    const r = rig('lead');
    expect(await r.call({ idempotencyKey: 'wake:w-1:1', titles: ['fix it'], prompt: 'fix', preset: 'repro' }, botCtx('lead'))).toMatchObject({ ok: true });
    r.port.refusal = 'the owner stopped this bot';
    await r.flush();
    expect(r.port.outcomes).toEqual([]);
  });
});

describe('workersHeldNote', () => {
  it('says a worker waiting for a slot has not started', () => {
    expect(workersHeldNote(0, 1, 1)).toBe(': 1 is waiting for an agent slot, not started');
    expect(workersHeldNote(1, 2, 1)).toBe(': 1 of your workers is open, 1 is starting, 1 is waiting for an agent slot, not started');
    expect(workersHeldNote(0, 0, 0)).toBe('');
  });
});

describe('a conversation that holds data from a signed-in task', () => {
  /** A library with one signed-in connection (`notion`) and one plain one (`shared`). */
  function signedInRig(): Rig {
    const lib = new ConnectorStore(nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wp2-signed-in-')), 'connectors.json'), { botIds: () => new Set([BOT_ID]) });
    lib.load();
    lib.save({ transport: 'http', remote: { url: 'https://x.dev/mcp', headers: {} }, secrets: [], tools: { mode: 'all', blocked: [] }, enabled: true, name: 'shared', scope: { kind: 'all' } });
    const notion = lib.save({ transport: 'http', remote: { url: 'https://mcp.notion.example/mcp', headers: {} }, secrets: [], tools: { mode: 'listed', allowed: ['read_page'] }, enabled: true, name: 'notion', scope: { kind: 'all' } });
    if (!notion.ok) throw new Error('not saved');
    const oauth: GatewayOAuth = { hasRecord: (id) => id === notion.connector.id, accessToken: async () => 'vendor-token', revision: () => 0, awaitingConsent: () => false, onRevision: () => () => undefined };
    return rig('lead', {}, {
      builtinPresets: true, connectors: () => lib, platform: 'darwin',
      gateway: {
        oauth: () => oauth, sandbox: async () => ({ ok: true }), conversationTainted: () => conversation.tainted,
        listTools: async () => ({ status: 'ready', toolCount: 1, toolNames: ['read_page'], readOnlyToolNames: ['read_page'], checkedAt: 1 }),
      },
    });
  }
  let conversation = { tainted: false, signedIn: false };
  const setConversation = (r: Rig, m: { tainted: boolean; signedIn: boolean }): void => {
    conversation = m;
    r.setConversation(m);
  };
  let n = 0;
  const ask = (r: Rig, args: Record<string, unknown>) => r.call({ idempotencyKey: `wake:w-1:${++n}`, titles: ['look'], prompt: 'look', ...args }, botCtx('lead'));
  beforeEach(() => {
    n = 0;
    conversation = { tainted: false, signedIn: false };
  });

  it('starts no code or research task: either would carry what it read out', async () => {
    const r = signedInRig();
    setConversation(r, { tainted: true, signedIn: true });
    for (const args of [{ preset: 'repro' }, { preset: 'research' }, { preset: 'research', connectors: ['shared'] }]) {
      const e = errorOf(await ask(r, args));
      expect(e.code).toBe('FAILED_PRECONDITION');
      expect(e.message).toMatch(/holds data from a signed-in task, so it can't start another task; reply to the owner in your 1:1 instead \(room_post with thread_id "dm:bot-/);
    }
    // A signed-in one is refused too: the conversation is tainted.
    expect(errorOf(await ask(r, { preset: 'research', connectors: ['notion'] })).message).toMatch(/conversation has taken in outside text/);
    // Full slots hold nothing for it either: the refusal comes first.
    r.setOpen({ bot: 3, factory: 3 });
    expect(errorOf(await ask(r, { preset: 'repro' })).code).toBe('FAILED_PRECONDITION');
    expect(r.start).not.toHaveBeenCalled();
    expect(r.port.full).toEqual([]);
  });

  it('a signed-in task\'s thread is the bot\'s 1:1, whatever thread asked or was named: its result card and its wake land there', async () => {
    const r = signedInRig();
    r.setTainted(false);
    const dm = `dm:${BOT_ID}`;
    const PR = 'pr:github.com/o/r#4';
    for (const [thread, named] of [['general', undefined], [PR, undefined], ['general', 'issue:github.com/o/r#7']] as const) {
      r.setThread(thread);
      expect(await ask(r, { preset: 'research', connectors: ['notion'], ...(named ? { threadId: named } : {}) })).toMatchObject({ ok: true });
    }
    // A plain research task from the same kind of wake keeps the asking thread.
    r.setThread(PR);
    expect(await ask(r, { preset: 'research' })).toMatchObject({ ok: true });
    await r.flush();
    expect((r.start.mock.calls as Array<[FanOutRequest]>).map(([req]) => req.threadId)).toEqual([dm, dm, dm, PR]);
  });

  it('a conversation that read a PR or an issue (tainted, not signed in) still starts code and research tasks, marked tainted', async () => {
    const r = signedInRig();
    r.setTainted(false);
    setConversation(r, { tainted: true, signedIn: false });
    expect(await ask(r, { preset: 'repro' })).toMatchObject({ ok: true });
    expect(await ask(r, { preset: 'research' })).toMatchObject({ ok: true });
    await r.flush();
    expect(r.start).toHaveBeenCalledTimes(2);
    // The conversation's mark counts as the wake's: both tasks are tainted.
    for (const [req] of r.start.mock.calls as Array<[FanOutRequest]>) expect(req.caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: true, guest: false });
  });

  it('a clean wake in a clean conversation tags its code task clean', async () => {
    const r = signedInRig();
    r.setTainted(false);
    expect(await ask(r, { preset: 'repro' })).toMatchObject({ ok: true });
    await r.flush();
    expect((r.start.mock.calls[0][0] as FanOutRequest).caller).toEqual({ kind: 'bot', botId: BOT_ID, tainted: false, guest: false });
  });

  it('a held signed-in fan-out keeps its asking wake\'s own mark and kind, so its retry runs; a held research one keeps its tainted retry', async () => {
    const taint = new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake: () => null });
    const r = signedInRig();
    r.setOpen({ bot: 3, factory: 3 });
    r.setTainted(false);
    r.setWakeKind('human');
    expect(errorOf(await ask(r, { preset: 'research', connectors: ['notion'] })).code).toBe('RESOURCE_EXHAUSTED');
    const gateway = r.port.full[0].request!;
    expect(gateway).toMatchObject({ args: { connectors: ['notion'], preset: 'research' }, tainted: false, wakeKind: 'human' });
    expect(errorOf(await ask(r, { preset: 'research' })).code).toBe('RESOURCE_EXHAUSTED');
    const research = r.port.full[1].request!;
    expect(research.tainted).toBe(true);
    expect(research).not.toHaveProperty('wakeKind');
    // A slot frees: each retry runs in a held_fanout wake marked as it was held.
    r.setOpen({ bot: 0, factory: 0 });
    const held = (h: HeldFanoutRequest): WakeReason => ({ kind: 'held_fanout', heldId: 'h', heldAt: 1, titles: h.args.titles, args: h.args, tainted: h.tainted, ...(h.wakeKind ? { wakeKind: h.wakeKind } : {}) });
    r.setTainted(taint.reasonTainted(held(gateway)));
    expect(await ask(r, { preset: 'research', connectors: ['notion'] })).toMatchObject({ ok: true });
    await r.flush();
    // Its retry reports in the bot's 1:1 too.
    expect(r.start.mock.calls[0][0] as FanOutRequest).toMatchObject({ gatewayConnectors: ['notion'], threadId: `dm:${BOT_ID}` });
    expect(taint.reasonTainted(held(research))).toBe(true);
  });
});
