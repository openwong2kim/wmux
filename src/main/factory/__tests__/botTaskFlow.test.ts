// One code task of a bot from the owner's message to the card the owner reads,
// and the same task when its gate fails twice: the room, wake queue, fan-out,
// ledger, gate step, question router and the chat's own fold in a row. The
// bot's model, its worker and the gate's run are scripted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { placeReports, reportView } from '../../../renderer/components/Bots/botsReport';
import { splitThreads } from '../../../renderer/components/Bots/botsTimeline';
import type { BotBinding, BotProfile } from '../../../shared/bot';
import type { BotTaskView } from '../../../shared/botTask';
import type { Fact, FactDraft } from '../../../shared/facts';
import type { LedgerEntry, LedgerGateResult } from '../../../shared/ledger';
import { dmThreadId, type RoomCard, type ThreadId } from '../../../shared/room';
import type { RpcContext } from '../../../shared/rpc';
import type { WakeItem } from '../../../shared/wake';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { registerLedgerRpc } from '../../pipe/handlers/ledger.rpc';
import { handleRoomPost, handleRoomResolve, postTurnText, type RoomHandlerDeps } from '../../pipe/handlers/room.rpc';
import { setBotRuntime, type BotRuntime } from '../BotRuntime';
import { botTaskView } from '../botTasks';
import { __resetConversationMarksForTesting, startConversation } from '../conversationMarks';
import { factFromLedgerTransition } from '../factIngest';
import { runningWakeOf, writeCancelledReport } from '../factoryWiring';
import { gateStopRefusal, liftGateStop, stopOnSameFailure, type GateStopPorts } from '../gateStop';
import { HandoffRouter, deckDecisionPort, setHandoffRouter } from '../handoffRouter';
import { RoomWriter, setRoomWriter, writeFactCards, type FactoryRoomPorts } from '../roomWriter';
import { completeCheckedTask, installTaskGate } from '../taskGate';
import { persisterWritesSettled } from '../versionedFile';
import { WakeQueue, currentWakeThread, setWakeQueue, wakeQueuePath } from '../wakeQueue';
import { WorkerMessageLimiter, deliverWorkerMessage } from '../workerMessage';
import { ReclaimedWorkers, reclaimWorker, resumeWorker, type WorkerResumePorts, type WorkerSessionInfo } from '../workerReclaim';
import { TASK_ID, TASK_WORKSPACE, botTaskRig, type BotTaskRig } from './botTaskRig';

vi.mock('../../pipe/handlers/_bridge', () => ({ sendToRenderer: vi.fn(async () => ({ approved: true, outcome: 'auto' })) }));
vi.mock('../../git/git', () => ({ git: vi.fn(async () => ({ stdout: '/repo\n', stderr: '', code: 0 })) }));
vi.mock('../../ipc/handlers/metadata.handler', () => ({
  getLastBroadcastAgentStatus: () => undefined, hasOutstandingRunningClaim: () => false, broadcastMetadataUpdate: () => undefined,
}));

// A whole flow with its real file writes, longer than the unit lane's 5 s on a slow machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const BOT = 'bot-0000000a';
const WS = 'ws-1';
const DM = dmThreadId(BOT);
const profile = {
  version: 1, id: BOT, workspaceId: WS, role: 'lead', name: 'Dev', engine: { kind: 'claude-sdk' }, triggers: [], enabled: true, createdAt: 1, updatedAt: 1,
  budget: { maxTurnsPerHour: 9, maxTurnsPerDay: 9, maxConcurrentWorkers: 2, maxWorkerHoursPerDay: 9, turnTimeoutMs: 1 },
  repo: { repoKey: 'github.com/a/b', repoPath: '/repo' },
} as unknown as BotProfile;
const binding: BotBinding = { workspaceId: WS, botId: BOT, role: 'lead' };
const OPERATOR: RpcContext = { origin: 'local', operator: true, firstParty: true };
const AS_BOT: RpcContext = { origin: 'local', commanderWorkspace: WS, bot: binding };
const UUID = '2eca904b-b4cc-4243-81d3-67a121351892';

let dir = '';
let worktree = '';
let ledger: TaskLedger;
let rooms: RoomWriter;
let queue: WakeQueue;
let router: HandoffRouter;
let roomDeps: RoomHandlerDeps;
let rig: BotTaskRig;
let offs: Array<() => void>;
let gateWakes: number;
let next: LedgerGateResult;
let turn: { item: WakeItem; startedAt: number } | null;
/** Each write of a stop: how many questions the owner could see then. */
let openAtStop: number[];
let ledgerRpc: (params: Record<string, unknown>, ctx?: unknown) => Promise<{ ok: boolean }>;

const row = (): LedgerEntry => ledger.get(TASK_ID) as LedgerEntry;
/** The task as the window gets it from main. */
const taskNow = (): BotTaskView => {
  const view = botTaskView(row(), null);
  if (!view) throw new Error('no view of the task');
  return view;
};
const cardsIn = (threadId: ThreadId): RoomCard[] => rooms.read(WS, { threadId, limit: 100 }).cards;
const openQuestions = (): RoomCard[] => cardsIn(`task:${TASK_ID}`).filter((c) => c.kind === 'question' && c.state === 'open');
const eventually = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 10_000 });

/** The bot takes up its oldest wake. */
function beginTurn(): NonNullable<typeof turn> {
  const item = queue.next(BOT);
  if (!item) throw new Error('no wake waits');
  const running = queue.start(item.id) as WakeItem;
  turn = { item: running, startedAt: Date.now() };
  return turn;
}
function endTurn(): void {
  if (turn) queue.finish(turn.item.id);
  turn = null;
}
/** The worker writes its own row, as its pane does. */
async function workerReports(status: string, summary?: string): Promise<void> {
  const r = await ledgerRpc({ senderPtyId: 'pty-worker', status, expectedRev: row().rev, ...(summary ? { summary } : {}) }, { origin: 'local' });
  if (!r.ok) throw new Error(JSON.stringify(r));
}
/** It reports a commit, whose gate ends with `exitCode`. */
async function gated(n: number, exitCode: number, tail: string, summary?: string): Promise<void> {
  next = { exitCode, tail, at: 1_000 + n, command: 'npm test', headSha: n.toString(16).padStart(40, '0') };
  if (row().status !== 'working') await workerReports('working');
  const before = gateWakes;
  await workerReports('review_requested', summary);
  await eventually(() => expect(gateWakes).toBe(before + 1));
}
/** The 1:1 as the chat draws it. */
function chat(): ReturnType<typeof placeReports> & { cards: RoomCard[] } {
  const cards = cardsIn(DM);
  const parts = splitThreads(cards, () => false);
  return { cards, ...placeReports(parts.main, { cards, threads: parts.threads, work: parts.work }) };
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-flow-'));
  worktree = path.join(dir, 'wt');
  fs.mkdirSync(worktree);
  offs = [];
  gateWakes = 0;
  openAtStop = [];
  turn = null;
  ledger = new TaskLedger({ dir: path.join(dir, 'ledger') });
  setTaskLedgerForTests(ledger);
  rooms = new RoomWriter({ dir: path.join(dir, 'rooms'), log: () => undefined });
  setRoomWriter(rooms);
  queue = new WakeQueue(wakeQueuePath(dir), { isBotEnabled: () => true });
  setWakeQueue(queue);
  setBotRuntime({
    currentTurn: () => (turn ? { startedAt: turn.startedAt, wakeId: turn.item.id } : null), currentMessage: () => turn?.item ?? null,
  } as unknown as BotRuntime);
  startConversation(BOT, { tainted: false, signedIn: false });
  const bots = { listEnabled: () => [profile], get: (id: string) => (id === BOT ? profile : null) };
  let facts = 0;
  const subscribers = new Set<(f: Fact) => void>();
  const append = (d: FactDraft): Fact => {
    facts += 1;
    const fact = { ...d, id: `f-${facts}`, seq: facts, dedupeKey: `k-${facts}` } as Fact;
    for (const fn of subscribers) fn(fact);
    return fact;
  };
  const factLog = {
    append,
    subscribe: (fn: (f: Fact) => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    readSince: () => ({ facts: [], cursor: null }),
  };
  const ports: Partial<FactoryRoomPorts> = { factLog, wakes: queue, bots, currentWake: runningWakeOf, currentWakeThread };
  roomDeps = { writer: () => rooms, ports: () => ports, wmuxDir: () => dir };
  // As the rooms module does: each fact becomes the lines it stands for.
  factLog.subscribe((f) => { writeFactCards(rooms, f, bots, (id) => router.get(id), (id) => ledger.get(id)); });
  offs.push(ledger.onTransition((t) => { const d = factFromLedgerTransition(t); if (d) append(d); }));
  offs.push(ledger.onTransition((t) => writeCancelledReport(rooms, t, bots)));

  const stop: GateStopPorts = {
    ledger: () => ({
      get: (id) => ledger.get(id),
      list: (filter) => ledger.list(filter),
      changeSameFailure: (id, change) => ledger.changeSameFailure(id, (kept) => {
        const to = change(kept);
        if (to?.stopped) openAtStop.push(openQuestions().length);
        return to;
      }),
    }),
    questions: () => router, bot: bots.get, items: () => null, log: (m) => { throw new Error(m); },
  };
  router = new HandoffRouter({
    file: path.join(dir, 'handoffs.jsonl'), decisions: deckDecisionPort(dir), rooms: () => rooms, log: () => undefined, ports: () => ports,
    stopAnswered: (taskId, askId) => void liftGateStop(taskId, askId, stop),
  });
  setHandoffRouter(router);
  await router.start();
  offs.push(installTaskGate({
    onTransition: (fn) => ledger.onTransition(fn), ledgerRow: (id) => ledger.get(id), bot: () => profile,
    worktreeOf: async () => worktree, baseRef: async () => 'origin/main', complete: (id) => completeCheckedTask(ledger, id),
    runGate: async ({ taskId }) => ({ ok: true, status: 'completed', taskId, result: next, recorded: (await ledger.recordGate(taskId, next, { kind: 'system', workspaceId: 'ws-daemon' })).ok }),
    wake: () => { gateWakes += 1; }, stopRepeated: (id) => stopOnSameFailure(id, stop),
    note: (workspaceId, threadId, title, body, key, notice) => {
      rooms.append({ workspaceId, threadId, kind: 'fact', actor: { kind: 'system' }, title, body, ...(notice ? { notice } : {}) }, { clientPostId: key });
    },
  }));
  registerLedgerRpc({ register: (m: string, h: typeof ledgerRpc) => { if (m === 'ledger.update') ledgerRpc = h; } } as never, () => null, {
    getLedger: () => ledger, resolveCallerWorkspace: async (pty) => (pty === 'pty-worker' ? TASK_WORKSPACE : null), guestWake: () => false,
  });
  rig = botTaskRig({
    dir, ledger, profile, baseOid: 'b'.repeat(40), wakeId: () => turn?.item.id ?? null, thread: () => currentWakeThread(BOT),
    plan: { repoRoot: '/repo', repoHash: 'h', taskSlug: 'one', worktreePath: worktree, branch: 'wtask/one', metaDir: path.join(dir, 'meta') },
  });
});
afterEach(async () => {
  for (const off of offs) off();
  router.dispose();
  setHandoffRouter(null);
  await router.reconcile();
  await ledger.flush();
  await queue.flush();
  await persisterWritesSettled();
  setBotRuntime(null);
  setWakeQueue(null);
  setRoomWriter(null);
  setTaskLedgerForTests(null);
  __resetConversationMarksForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The owner asks, the bot says it back and starts the work. */
async function startWork(doneMeans: string[]): Promise<NonNullable<typeof turn>> {
  expect(await handleRoomPost({ workspaceId: WS, threadId: DM, title: 'The save button does nothing. Fix it.' }, OPERATOR, roomDeps)).toMatchObject({ ok: true });
  const working = beginTurn();
  expect(await handleRoomPost({ kind: 'status', title: 'I will make the save button save, and change nothing else.', readBack: true }, AS_BOT, roomDeps)).toMatchObject({ ok: true });
  await rig.start({ titles: ['Fix the save button'], prompt: 'Fix it', doneMeans: [doneMeans.join('\n')] });
  return working;
}

describe('said back, worked on, reported on one card', () => {
  const DONE = ['Save writes the file', 'A new test fails without the change'];
  const ANSWERS = 'https://example.test/pr/1 fixed. Save writes the file: yes, by hand. A new test fails without the change: yes, save.test.ts.';

  it('the lines the bot named reach the worker and the owner\'s card, and a failed round and a passed one are one card', async () => {
    const working = await startWork(DONE);
    const prompt = fs.readFileSync(path.join(dir, 'meta', 'prompt.md'), 'utf8');
    for (const line of DONE) expect(prompt).toContain(`- ${line}\n`);
    await postTurnText(profile, working.item, 'A worker is on it.', working.startedAt, roomDeps);
    endTurn();

    await gated(1, 1, 'expected 1 to be 2', 'I think it works now.');
    const failed = chat();
    expect(failed.reports.size).toBe(1);
    const [red] = failed.reports.values();
    expect(reportView(red, taskNow())).toMatchObject({
      head: 'checkFailed', says: { text: 'I think it works now.', by: 'worker' }, check: { state: 'failed', exit: 1, command: 'npm test' },
    });

    await gated(2, 0, 'ok', ANSWERS);
    await eventually(() => expect(row().status).toBe('completed'));
    const { cards, main, reports } = chat();
    // Main wrote several lines about the task; the chat shows one card, after
    // what the bot said itself, which stays as it was said.
    expect(cards.filter((c) => c.actor.kind === 'system').length).toBeGreaterThan(3);
    expect(reports.size).toBe(1);
    expect(main.map((c) => (reports.has(c.id) ? 'the report' : `${c.actor.kind}: ${c.title}`))).toEqual([
      'human: The save button does nothing. Fix it.',
      'bot: I will make the save button save, and change nothing else.',
      'bot: A worker is on it.',
      'the report',
    ]);
    const [report] = reports.values();
    const task = taskNow();
    expect(task.criteria).toEqual(DONE);
    const want = { says: { text: ANSWERS, by: 'worker' }, check: { state: 'passed', command: 'npm test', sha: next.headSha } };
    expect(reportView(report, task)).toMatchObject({ ...want, head: 'checked', stored: false });
    // Once main holds the task no more, its stored lines say the same.
    expect(reportView(report, undefined)).toMatchObject({ ...want, head: 'checked', stored: true });
  });

  it.each([
    ['with words of its own', 'The owner fixed it by hand.', { text: 'The owner fixed it by hand.', by: 'bot' }],
    ['without a word', undefined, { text: 'I think it works now.', by: 'worker' }],
  ] as const)('a reported task its bot cancels %s reads so on that one card, also once its row is gone; its line wakes nobody', async (_how, summary, says) => {
    await startWork(DONE);
    endTurn();
    await gated(1, 1, 'expected 1 to be 2', 'I think it works now.');
    const wakes = queue.list({ botId: BOT }).length;
    expect(await ledgerRpc({ taskId: TASK_ID, status: 'cancelled', expectedRev: row().rev, ...(summary ? { summary } : {}) }, AS_BOT)).toMatchObject({ ok: true });
    const { reports, main } = chat();
    expect(reports.size).toBe(1);
    expect(main).toHaveLength(3);
    const [report] = reports.values();
    for (const task of [taskNow(), undefined]) expect(reportView(report, task)).toMatchObject({ head: 'cancelled', says });
    expect(queue.list({ botId: BOT })).toHaveLength(wakes);
  });
});

describe('the same gate failure twice', () => {
  /** The bot sends its worker on, by a message to the open pane. */
  const message = async () => {
    if (row().status === 'review_requested') await workerReports('working');
    return deliverWorkerMessage({
      row: (id) => ledger.get(id), livePane: async () => 'pty-worker', submit: async () => true, botName: () => 'Dev',
      senderTainted: () => false, senderWakeId: () => 'w-1', guestOfWake: () => false, askWords: () => null,
    }, new WorkerMessageLimiter(), BOT, { taskId: TASK_ID, text: 'try again' });
  };
  /** A worker whose agent was stopped after its report. */
  async function stoppedWorker(): Promise<WorkerResumePorts> {
    const session = (over: Partial<WorkerSessionInfo>): WorkerSessionInfo => ({
      id: 'daemon-1', pid: 10, spawnCwd: worktree, agentProcessAlive: true, resumeBinding: { agent: 'claude', sessionId: UUID, cwd: worktree, permissionMode: 'bypassPermissions' }, ...over,
    });
    const store = ReclaimedWorkers.at(dir);
    await reclaimWorker({
      onTransition: () => () => undefined, store, worktreeOf: async () => worktree, listSessions: async () => [session({})], stopAgent: async () => ({ ok: true, stopped: true }),
      note: () => undefined, now: () => 5_000, log: () => undefined, row: () => row(), turnEnded: () => true,
    }, row(), 'reported');
    return {
      store, listSessions: async () => [session({ agentProcessAlive: false, commandRunning: false })], typeLine: () => true, now: () => 9_000,
      gatewayTask: () => false, senderSignedIn: () => false, gateStopped: (id) => gateStopRefusal(ledger.get(id)),
    };
  }

  it('the question is up before the stop is written; then no way to send the worker on works until the owner answers on the card', async () => {
    await startWork(['Save writes the file']);
    endTurn();
    await gated(1, 1, 'expected 1 to be 2\nran in 12ms');
    expect(openAtStop).toEqual([]);
    await gated(2, 1, 'expected 1 to be 2\nran in 90ms');
    expect(openAtStop).toEqual([1]);
    expect(row().sameFailure).toMatchObject({ times: 2, stopped: true });

    // The owner's report says so, and names the question that is open.
    const [question] = openQuestions();
    const task = taskNow();
    const [report] = chat().reports.values();
    expect(reportView(report, task).head).toBe('sameFailure');
    expect(task.sameFailure).toEqual({ askId: question.refs?.handoffId });

    const resume = await stoppedWorker();
    const asBot = { kind: 'bot' as const, botId: BOT };
    const refused = { ok: false, code: 'not_now', message: expect.stringContaining('until the owner answers') };
    expect(await resumeWorker(resume, TASK_ID, asBot)).toMatchObject(refused);
    expect(await message()).toMatchObject(refused);

    expect(await handleRoomResolve({ workspaceId: WS, cardId: question.id, resolution: 'Use the other parser' }, OPERATOR, roomDeps)).toMatchObject({ ok: true, card: { state: 'resolved' } });
    await eventually(() => expect(row().sameFailure).toBeUndefined());
    const { reason } = beginTurn().item;
    expect(reason.kind).toBe('handoff');
    expect(router.get((reason as { handoffId: string }).handoffId)?.payload.body).toBe('Use the other parser');
    expect(await message()).toMatchObject({ ok: true });
    expect(await resumeWorker(resume, TASK_ID, asBot)).toMatchObject({ ok: true });
  });
});
