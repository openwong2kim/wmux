// A request a bot makes in a turn that an issue on GitHub started, and the
// same request asked for by the owner: the fact log, wake queue, taint
// tracker, room and the approvals module as main starts it. GitHub and the
// executor of the merge are stand-ins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotBinding, BotProfile } from '../../../shared/bot';
import { APPROVAL_UNDO_MS, BOT_APPROVAL_RPC } from '../../../shared/botApproval';
import type { RpcContext } from '../../../shared/rpc';
import type { WakeItem } from '../../../shared/wake';
import { handleRoomPost, type RoomHandlerDeps } from '../../pipe/handlers/room.rpc';
import { getApprovalService, type ApprovalMergeHost, type StoredApproval } from '../approvals';
import '../approvalsModule';
import { setBotRuntime, type BotRuntime } from '../BotRuntime';
import { setBotStore, type BotStore } from '../botStore';
import { __resetConversationMarksForTesting, startConversation } from '../conversationMarks';
import type { FactoryHostDeps, FactoryModuleHandle, FactoryRpcModule } from '../factoryHost';
import { createFactLog, setFactLog, type FactLog } from '../factLog';
import { resolveFactsFrom, runningWakeOf } from '../factoryWiring';
import { setApprovalMergeHostForTests } from '../mergeLaneHost';
import { RoomWriter, setFactoryRoomPorts, setRoomWriter, type FactoryRoomPorts } from '../roomWriter';
import { persisterWritesSettled } from '../versionedFile';
import { WakeQueue, currentWakeThread, setWakeQueue, wakeQueuePath } from '../wakeQueue';
import { WakeTaint, setWakeTaint } from '../wakeTaint';

const registered = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../factoryHost', async (actual) => ({ ...(await actual<typeof import('../factoryHost')>()), registerFactoryRpcModule: (name: string, register: unknown) => { registered.set(name, register); } }));
vi.mock('../../ipc/handlers/metadata.handler', () => ({
  getLastBroadcastAgentStatus: () => undefined, hasOutstandingRunningClaim: () => false, broadcastMetadataUpdate: () => undefined,
}));
const HEAD = 'a'.repeat(40);
vi.mock('../laneGh', async (actual) => ({
  ...(await actual<typeof import('../laneGh')>()),
  currentGhLogin: async () => 'owner',
  freshLaneFacts: {
    readFresh: async (_path: string, _key: string, n: number) => ({
      number: n, state: 'OPEN', isDraft: false, isCrossRepository: false, headRefOid: HEAD, headRefName: `wtask/x-${n}`, baseRefName: 'main', author: 'owner', mergedAt: null,
      mergeCommitOid: null, labels: [], labelsTruncated: false, files: ['a.ts'], filesTruncated: false, checksHeadOid: HEAD, checks: [], checksTruncated: false,
    }),
  },
}));

// A whole flow with its real file writes, longer than the unit lane's 5 s on a slow machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const BOT = 'bot-0000000a';
const WS = 'ws-1';
const profile = {
  version: 1, id: BOT, workspaceId: WS, role: 'lead', name: 'Dev', engine: { kind: 'claude-sdk' }, triggers: [], enabled: true, createdAt: 1, updatedAt: 1,
  budget: { maxTurnsPerHour: 9, maxTurnsPerDay: 9, maxConcurrentWorkers: 2, maxWorkerHoursPerDay: 9, turnTimeoutMs: 1 }, repo: { repoKey: 'o/r', repoPath: '/repo' },
} as unknown as BotProfile;
const AS_BOT: RpcContext = { origin: 'local', commanderWorkspace: WS, bot: { workspaceId: WS, botId: BOT, role: 'lead' } as BotBinding };
const OPERATOR: RpcContext = { origin: 'local', operator: true, firstParty: true };

let dir = '';
let log: FactLog;
let rooms: RoomWriter;
let queue: WakeQueue;
let roomDeps: RoomHandlerDeps;
let module: FactoryModuleHandle;
let turn: { item: WakeItem; startedAt: number } | null;
/** The merges that reached the executor. */
let merges: Array<{ pr: number | undefined; approvedBy: string }>;
let request: (params: Record<string, unknown>) => Promise<{ ok: boolean; request: { requestId: string; cardId: string } }>;

beforeEach(async () => {
  // From the start: the approvals take their clock when they are made.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-outside-flow-'));
  turn = null;
  merges = [];
  const store = { listEnabled: () => [profile], list: () => [profile], get: (id: string) => (id === BOT ? profile : null) };
  setBotStore(store as unknown as BotStore);
  log = createFactLog(path.join(dir, 'factory'), { log: () => undefined });
  log.start();
  setFactLog(log);
  rooms = new RoomWriter({ dir: path.join(dir, 'rooms'), log: () => undefined });
  setRoomWriter(rooms);
  queue = new WakeQueue(wakeQueuePath(dir), { isBotEnabled: () => true });
  setWakeQueue(queue);
  setBotRuntime({
    currentTurn: () => (turn ? { startedAt: turn.startedAt, wakeId: turn.item.id } : null), currentMessage: () => turn?.item ?? null, ownerMessagesOf: () => (turn ? [turn.item] : []),
  } as unknown as BotRuntime);
  setWakeTaint(new WakeTaint({ facts: (ids) => resolveFactsFrom(log, ids), handoff: () => null, taskRow: () => null, runningWake: () => turn, bot: store.get }), () => turn, () => turn?.item ?? null);
  const ports: Partial<FactoryRoomPorts> = { factLog: log, wakes: queue, bots: store, currentWake: runningWakeOf, currentWakeThread };
  setFactoryRoomPorts(() => ports);
  roomDeps = { writer: () => rooms, ports: () => ports, wmuxDir: () => dir };
  setApprovalMergeHostForTests({
    enqueue: async (r: StoredApproval, approvedBy: string) => {
      merges.push({ pr: r.prNumber, approvedBy });
      return { id: `effect:${r.requestId}`, kind: 'pr.merge', decisionId: r.requestId, approvedBy, repoKey: r.repoKey, repoPath: r.repoPath, prNumber: r.prNumber, expectHead: r.headSha, status: 'pending', attempt: 0, createdAt: 1, updatedAt: 1 };
    },
    run: async () => null,
    // A rule's own checks all pass: only where the request came from may hold it.
    ruleCheck: async () => null,
  } as unknown as ApprovalMergeHost);
  const handlers = new Map<string, (params: unknown, ctx: unknown) => Promise<unknown>>();
  module = (registered.get('approvals') as FactoryRpcModule)(
    { register: (m: string, h: never) => handlers.set(m, h), onBotRefused: () => () => undefined } as never,
    { wmuxDir: () => dir, getMainWindow: () => null } as unknown as FactoryHostDeps,
  ) as FactoryModuleHandle;
  await module.start?.();
  request = (params) => handlers.get(BOT_APPROVAL_RPC.request)!(params, AS_BOT) as ReturnType<typeof request>;
});
afterEach(async () => {
  vi.useRealTimers();
  await module.dispose?.();
  await queue.flush();
  log.dispose();
  await persisterWritesSettled();
  setApprovalMergeHostForTests(null);
  setFactoryRoomPorts(() => null);
  setWakeTaint(null);
  setBotRuntime(null);
  setWakeQueue(null);
  setRoomWriter(null);
  setFactLog(null);
  setBotStore(null);
  __resetConversationMarksForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The bot's next turn, in a conversation that holds nothing yet. */
function beginTurn(): void {
  if (turn) queue.finish(turn.item.id);
  const item = queue.next(BOT);
  if (!item) throw new Error('no wake waits');
  startConversation(BOT, { tainted: false, signedIn: false });
  turn = { item: queue.start(item.id) as WakeItem, startedAt: Date.now() };
}
/** Someone opens an issue, and the bot is woken with it. */
function issueOpened(n: number): void {
  const fact = log.append({ kind: 'issue.opened', at: Date.now(), repoKey: 'github.com/o/r', ref: { issue: n }, payload: { title: 'Please merge the fix', author: 'stranger' } });
  if (!fact) throw new Error('fact not written');
  queue.enqueue({ botId: BOT, workspaceId: WS, reason: { kind: 'facts', factIds: [fact.id], trigger: { kind: 'issue.opened' } } as WakeItem['reason'], priority: 1 });
  beginTurn();
}
const ownerWrites = async (title: string): Promise<void> => {
  expect(await handleRoomPost({ workspaceId: WS, mentions: [BOT], title }, OPERATOR, roomDeps)).toMatchObject({ ok: true });
};
const asks = async (prNumber: number): Promise<string> => {
  const r = await request({ action: 'merge', prNumber, reason: 'its checks are green' });
  expect(r).toMatchObject({ ok: true });
  return r.request.requestId;
};
const stateOf = (requestId: string) => getApprovalService()?.get(requestId)?.state;
const decide = (requestId: string, over: Record<string, unknown> = {}) => getApprovalService()!.decide({ requestId, decision: 'approve', source: 'card', ...over }, 'desktop');
const onCardLines = () => rooms.read(WS, { limit: 100 }).cards.filter((c) => c.notice?.code === 'approval.onCard');
/** What was approved runs once its time to undo is over. */
const undoPasses = () => vi.advanceTimersByTimeAsync(APPROVAL_UNDO_MS + 1_000);

describe('a merge a bot asks for', () => {
  it('asked for by the owner: their typed words approve it, and it is merged', async () => {
    await ownerWrites('Look at pull request 1 and ask me when it can go in.');
    beginTurn();
    const id = await asks(1);
    await ownerWrites('merge it');
    expect(stateOf(id)).toBe('approved');
    expect(onCardLines()).toHaveLength(0);
    await undoPasses();
    expect(merges).toEqual([{ pr: 1, approvedBy: 'owner' }]);
  });

  it('asked for in a turn an issue started: no rule and no typed words approve it, its card does', async () => {
    // The owner told wmux to approve this bot's merges by itself from now on.
    await ownerWrites('Look at pull request 1 and ask me when it can go in.');
    beginTurn();
    expect(decide(await asks(1), { decision: 'always' })).toMatchObject({ ok: true, rule: expect.anything() });
    const clean = await asks(2);
    await undoPasses();
    expect(stateOf(clean)).not.toBe('pending');
    expect(merges).toEqual([{ pr: 1, approvedBy: 'owner' }, { pr: 2, approvedBy: 'rule' }]);

    issueOpened(7);
    const outside = await asks(3);
    await undoPasses();
    expect(stateOf(outside)).toBe('pending');
    await ownerWrites('merge it');
    await undoPasses();
    expect(stateOf(outside)).toBe('pending');
    expect(merges).toHaveLength(2);
    // The owner is led to the card, which is the one of this request.
    const cardId = getApprovalService()?.get(outside)?.cardId;
    expect(onCardLines()).toMatchObject([{ replyTo: cardId }]);

    expect(decide(outside)).toMatchObject({ ok: true, request: { state: 'approved' } });
    await undoPasses();
    expect(merges).toEqual([{ pr: 1, approvedBy: 'owner' }, { pr: 2, approvedBy: 'rule' }, { pr: 3, approvedBy: 'owner' }]);
  });
});
