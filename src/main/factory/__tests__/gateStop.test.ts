// A task whose gate failed the same way twice waits for the owner: the real
// ledger, gate step, question router, room and work items; the gate's runs
// and the bot's calls are scripted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import type { BotBinding, BotProfile } from '../../../shared/bot';
import type { FactDraft } from '../../../shared/facts';
import type { LedgerDispatch, LedgerEntry, LedgerGateResult } from '../../../shared/ledger';
import type { WakeItem } from '../../../shared/wake';
import { raiseThreadDecisionIfFree, resolveThreadDecision } from '../../deck/deckDecisionStore';
import { BotWorkItemStore, botAdd, botLink, botUpdate, itemOfTask, reconcileAsks } from '../botWorkItems';
import { TRY_AGAIN, gateStopQuestion, gateStopRefusal, liftGateStop, settleGateStops, stopOnSameFailure, type GateStopPorts } from '../gateStop';
import { HANDOFF_STORE_LIMITS, HandoffRouter, deckDecisionPort, setHandoffRouter } from '../handoffRouter';
import { RoomWriter } from '../roomWriter';
import { installTaskGate } from '../taskGate';
import { WakeTaint } from '../wakeTaint';
import { WorkerMessageLimiter, deliverWorkerMessage } from '../workerMessage';

const BOT = 'bot-0000000a';
const TASK = 'wtask-a1';
const profile = { id: BOT, workspaceId: 'ws-1', role: 'lead', name: 'Dev', enabled: true, repo: { repoKey: 'github.com/a/b', repoPath: '/repo' } } as unknown as BotProfile;
const binding: BotBinding = { workspaceId: 'ws-1', botId: BOT, role: 'lead' };
const system = { kind: 'system' as const, workspaceId: 'ws-daemon' };

let dir = '';
let ledger: TaskLedger;
let rooms: RoomWriter;
let router: HandoffRouter;
let items: BotWorkItemStore;
let ports: GateStopPorts;
let wakes: Array<Pick<WakeItem, 'reason'>>;
let logs: string[];
let told: Array<string | undefined>;
let facts: FactDraft[];
let off: () => void;
let now = 0;
let next: LedgerGateResult;

const newRouter = (): HandoffRouter => new HandoffRouter({
  file: path.join(dir, 'handoffs.jsonl'), decisions: deckDecisionPort(dir), rooms: () => rooms, now: () => ++now, log: () => undefined,
  ports: () => ({
    factLog: { append: (d) => { facts.push(d); return null; }, subscribe: () => () => undefined, readSince: () => ({ facts: [], cursor: null }) },
    bots: { listEnabled: () => [profile], get: (id: string) => (id === BOT ? profile : null) },
    wakes: { enqueue: (w) => { wakes.push(w as WakeItem); return { id: `w-${wakes.length}`, ...w, enqueuedAt: now, attempts: 0, state: 'queued' } as WakeItem; } },
  }),
  stopAnswered: (taskId, askId) => void liftGateStop(taskId, askId, ports),
});

async function start(dispatch: Partial<LedgerDispatch> = {}): Promise<void> {
  await ledger.register({ id: TASK, taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-1', title: 'Fix the README', dispatch: { origin: { kind: 'bot', botId: BOT, tainted: false, guest: false }, preset: 'default', ...dispatch } });
}
const row = (): LedgerEntry => ledger.get(TASK) as LedgerEntry;
async function move(status: string): Promise<void> {
  const r = await ledger.update({ id: TASK, status, actor: system, expectedRev: row().rev });
  if (!r.ok) throw new Error(r.message);
}
const eventually = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 10_000 });
const lifted = (): Promise<void> => eventually(() => expect(row().sameFailure).toBeUndefined());
const gated = (): number => wakes.filter((w) => w.reason.kind === 'facts').length;
let commit = 0;
/** The worker reports a new commit, and its gate fails with `tail`. */
async function fails(tail: string, over: Partial<LedgerGateResult> = {}): Promise<void> {
  commit += 1;
  next = { exitCode: 1, tail, at: ++now, command: 'npm test', headSha: commit.toString(16).padStart(40, '0'), ...over };
  if (row().status !== 'working') await move('working');
  const before = gated();
  await move('review_requested');
  // The bot is woken last, once the task is stopped or not.
  await eventually(() => expect(gated()).toBe(before + 1));
}
const questions = () => rooms.read('ws-1', { threadId: `task:${TASK}`, limit: 50 }).cards.filter((c) => c.kind === 'question');
const open = () => questions().filter((c) => c.state === 'open');
const answers = () => wakes.filter((w) => w.reason.kind === 'handoff');
/** The bot tries to send its worker on, the way it does after a red gate. */
async function sendOn(guestOfWake: () => boolean = () => false) {
  if (row().status === 'review_requested') await move('working');
  const submit = vi.fn(async () => true);
  return deliverWorkerMessage({
    row: (id) => ledger.get(id), livePane: async () => 'pty-1', submit, botName: () => 'Dev', senderTainted: () => false,
    senderConversationTainted: () => false, senderSignedIn: () => false, senderWakeId: () => 'w-1', guestOfWake, askWords: () => null,
  }, new WorkerMessageLimiter(), BOT, { taskId: TASK, text: 'try again' });
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-gate-stop-'));
  now = 1_000_000_000_000;
  commit = 0;
  wakes = [];
  logs = [];
  told = [];
  facts = [];
  await boot();
});
/** What main does at a start, in its order, on the files that are there. */
async function boot(): Promise<void> {
  ledger = new TaskLedger({ dir: path.join(dir, 'ledger') });
  rooms = new RoomWriter({ dir: path.join(dir, 'rooms'), now: () => ++now, log: () => undefined });
  router = newRouter();
  setHandoffRouter(router);
  items = new BotWorkItemStore(dir);
  ports = { ledger: () => ledger, questions: () => router, bot: (id) => (id === BOT ? profile : null), items: () => items, log: (m) => logs.push(m), changed: (botId) => told.push(botId) };
  await router.start();
  await settleGateStops(ports);
  off = installTaskGate({
    openRows: () => ledger.list({ openOnly: true }), onTransition: (fn) => ledger.onTransition(fn), ledgerRow: (id) => ledger.get(id), bot: () => profile,
    worktreeOf: async () => '/wt', baseRef: async () => 'origin/main', complete: async () => ({ entry: null, why: 'not here' }),
    runGate: async ({ taskId }) => {
      const recorded = (await ledger.recordGate(taskId, next, system)).ok;
      return { ok: true, status: 'completed', taskId, result: next, recorded };
    },
    wake: (w) => wakes.push(w as unknown as WakeItem), stopRepeated: (id) => stopOnSameFailure(id, ports),
  });
}
/** The app quits and starts again: new instances of every store on the same
 *  files. What a test made the old ones fail at is what the quit lost. */
async function restart(): Promise<void> {
  off();
  router.dispose();
  const before = gated();
  await boot();
  // A report found open wakes its bot again, after what was left is settled.
  if (row().status === 'review_requested') await eventually(() => expect(gated()).toBe(before + 1));
}
const quit = () => new Error('quit');
const askOpen = (id: string): boolean => ['queued', 'delivered'].includes(router.get(id)?.status ?? '');
/** A work item linked to the task. */
async function linked(): Promise<void> {
  await items.mutate(BOT, 'bot', (f, at) => botAdd(f, { title: 'README work' }, 'working', at));
  await items.mutate(BOT, 'bot', (f, at) => botLink(f, 1, { kind: 'task', id: TASK }, at));
}
const item = () => itemOfTask(items.read(BOT), TASK);
const closeDone = () => items.mutate(BOT, 'bot', (f, at) => botUpdate(f, 1, {}, 'done', askOpen, at));
afterEach(async () => {
  off();
  router.dispose();
  setHandoffRouter(null);
  await router.reconcile();
  await ledger.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the same gate failure twice', () => {
  it('asks the owner once, refuses the bot, moves the work item, and starts again with the answer', async () => {
    await start();
    await items.mutate(BOT, 'bot', (f, at) => botAdd(f, { title: 'README work' }, 'working', at));
    await items.mutate(BOT, 'bot', (f, at) => botLink(f, 1, { kind: 'task', id: TASK }, at));
    await fails('expected 3 to be 4\nran in 12ms');
    expect(questions()).toHaveLength(0);
    expect(await sendOn()).toMatchObject({ ok: true });

    await fails('expected 3 to be 4\nran in 90ms');
    expect(open()).toHaveLength(1);
    const card = open()[0];
    expect(card).toMatchObject({ actor: { kind: 'bot', botId: BOT }, refs: { taskId: TASK } });
    expect(card.title).toContain('Fix the README');
    expect(card.notice).toEqual({ code: 'gate.stopped', args: { title: 'Fix the README', command: 'npm test', times: 2, exit: 1, item: 1 } });
    expect(card.body).toContain('`npm test`');
    expect(card.body).toContain('expected 3 to be 4');
    expect(card.body).toContain('work item #1)');
    expect(card.body).not.toContain('README work');
    expect(card.body).toContain('Answer, and the bot may try again.');
    const askId = row().sameFailure?.askId as string;
    expect(row().sameFailure).toMatchObject({ times: 2, stopped: true, askId });
    await eventually(() => expect(told).toEqual([BOT]));
    told = [];
    const item = itemOfTask(items.read(BOT), TASK);
    expect(item).toMatchObject({ status: 'needs_you', links: [{ kind: 'task', id: TASK }, { kind: 'ask', id: askId }] });

    // A second try gets the refusal, not a second card.
    const no = await sendOn();
    expect(no).toMatchObject({ ok: false, code: 'not_now' });
    expect(!no.ok && no.message).toContain('do not start a new task for the same work');
    expect(await sendOn()).toMatchObject({ ok: false });
    // The worker reported again without the bot: still one card.
    await fails('expected 3 to be 4\nran in 5ms');
    expect(questions()).toHaveLength(1);
    expect(row().sameFailure).toMatchObject({ times: 3, stopped: true, askId });

    expect(await router.answer(askId, 'use the other parser')).toMatchObject({ ok: true });
    await lifted();
    await eventually(() => expect(told.at(-1)).toBe(BOT));
    expect(open()).toHaveLength(0);
    // The answer is an ordinary wake with the owner's words, of a kind that
    // may write to the worker.
    expect(answers()).toHaveLength(1);
    const answer = router.get((answers()[0].reason as { handoffId: string }).handoffId);
    expect(answer).toMatchObject({ kind: 'answer', payload: { body: 'use the other parser', refs: { taskId: TASK } } });
    const taint = new WakeTaint({ handoff: (id: string) => router.get(id), fact: () => null, taskRow: (id: string) => ledger.get(id), runningWake: () => null } as unknown as ConstructorParameters<typeof WakeTaint>[0]);
    expect(taint.handoffGuest(answer?.id ?? '')).toBe(false);
    expect(taint.handoffTainted(answer?.id ?? '')).toBe(false);
    expect(await sendOn(() => taint.handoffGuest(answer?.id ?? '') !== false)).toMatchObject({ ok: true });
    const file = items.read(BOT);
    expect(file && reconcileAsks(file, (id) => ['queued', 'delivered'].includes(router.get(id)?.status ?? ''), 1)).toBe(true);

    // The count starts again: one more is not a stop, the second is.
    await fails('expected 3 to be 4\nran in 7ms');
    expect(open()).toHaveLength(0);
    await fails('expected 3 to be 4\nran in 8ms');
    expect(open()).toHaveLength(1);
  });

  it('one press answers it: a choice beside the text field, on no card text, and typed words override nothing', async () => {
    await start();
    await fails('x');
    await fails('x');
    expect(deckDecisionPort(dir).inThread('ws-1', `task:${TASK}`)?.options).toEqual([TRY_AGAIN]);
    expect(open()[0].body).not.toContain('Options:');
    await router.answer(row().sameFailure?.askId ?? '', TRY_AGAIN);
    await lifted();
    expect(router.get((answers()[0].reason as { handoffId: string }).handoffId)?.payload.body).toBe(TRY_AGAIN);
    // Typed in the thread, the same words wake the bot as well.
    await fails('x');
    await fails('x');
    await router.closeAnsweredInChat(BOT, { reason: { kind: 'human', messageId: 'm', text: 'try again' }, threadId: `task:${TASK}`, workspaceId: 'ws-1', enqueuedAt: now + 10 } as unknown as WakeItem);
    await lifted();
    expect(answers()).toHaveLength(2);
    await fails('x');
    await fails('x');
    await router.answer(row().sameFailure?.askId ?? '', 'use the other parser');
    await lifted();
    expect(facts.filter((f) => f.kind === 'human.correction')).toEqual([]);
  });

  it('a task that is over, also since it was asked about, gets no question and no stop', async () => {
    await start();
    const live = ports;
    ports = { ...live, questions: () => null };
    await fails('x');
    await fails('x');
    // It fails while the owner is being asked.
    const ask = async (...a: Parameters<HandoffRouter['askAboutStop']>): Promise<string | null> => {
      const id = await router.askAboutStop(...a);
      expect(open()).toHaveLength(1);
      await move('failed');
      return id;
    };
    await stopOnSameFailure(TASK, { ...live, questions: () => ({ askAboutStop: ask, closeStopQuestion: (...a) => router.closeStopQuestion(...a), get: (id) => router.get(id), askedAbout: () => router.askedAbout() }) });
    expect(open()).toHaveLength(0);
    expect(row().sameFailure?.stopped).toBeUndefined();
    await stopOnSameFailure(TASK, live);
    expect(questions()).toHaveLength(1);
    expect(row().sameFailure?.stopped).toBeUndefined();
    // Taken up again (factoryWiring.ts), the owner is asked before another round.
    await move('working');
    await stopOnSameFailure(TASK, live);
    expect(open()).toHaveLength(1);
    expect(row().sameFailure?.stopped).toBe(true);
  });

  it('a stop overtaken by a newer failure closes its own question only', async () => {
    await start();
    const live = ports;
    ports = { ...live, questions: () => null };
    await fails('x');
    await fails('x');
    const closed = vi.fn((...a: Parameters<HandoffRouter['closeStopQuestion']>) => router.closeStopQuestion(...a));
    let old: string | null = null;
    const ask = async (...a: Parameters<HandoffRouter['askAboutStop']>): Promise<string | null> => {
      old = await router.askAboutStop(...a);
      ports = live;
      await fails('x');
      return old;
    };
    await stopOnSameFailure(TASK, { ...live, questions: () => ({ askAboutStop: ask, closeStopQuestion: closed, get: (id) => router.get(id), askedAbout: () => router.askedAbout() }) });
    expect(closed).toHaveBeenCalledWith(TASK, old);
    expect(open()).toHaveLength(1);
    expect(row().sameFailure).toMatchObject({ times: 3, stopped: true, askId: open()[0].refs?.handoffId });
    expect(row().sameFailure?.askId).not.toBe(old);
  });

  it('no card, no stop: the bot goes on, and the next failure asks again', async () => {
    await start();
    await fails('x');
    const append = vi.spyOn(rooms, 'append').mockReturnValue(null);
    await fails('x');
    append.mockRestore();
    expect(questions()).toHaveLength(0);
    expect(deckDecisionPort(dir).inThread('ws-1', `task:${TASK}`)).toBeNull();
    expect(row().sameFailure?.stopped).toBeUndefined();
    expect(await sendOn()).toMatchObject({ ok: true });
    await fails('x');
    expect(open()).toHaveLength(1);
    expect(row().sameFailure?.stopped).toBe(true);
  });

  it('a question a quit left without its card gets one before the task is stopped on it', async () => {
    await start();
    await fails('x');
    // The quit: stored, never raised.
    const raise = vi.spyOn(router as unknown as { tryRaise: () => Promise<unknown> }, 'tryRaise').mockRejectedValueOnce(new Error('quit'));
    await fails('x');
    raise.mockRestore();
    expect(questions()).toHaveLength(0);
    expect(row().sameFailure?.stopped).toBeUndefined();
    await stopOnSameFailure(TASK, ports);
    expect(open()).toHaveLength(1);
    expect(row().sameFailure).toMatchObject({ stopped: true, askId: open()[0].refs?.handoffId });
  });

  it('a dismissed question counts as an answer', async () => {
    await start();
    await fails('x');
    await fails('x');
    const d = deckDecisionPort(dir).inThread('ws-1', `task:${TASK}`);
    await resolveThreadDecision('ws-1', d?.id ?? '', '', { resolvedBy: 'human', dismissed: true }, dir);
    await router.reconcile();
    await lifted();
    expect(await sendOn()).toMatchObject({ ok: true });
  });

  it('a task from the bot\'s 1:1 is asked about in its own thread; words there answer it and wake the bot, words in the 1:1 do not', async () => {
    await start({ threadId: `dm:${BOT}` });
    await fails('x');
    await fails('x');
    const said = (threadId: string) => ({ reason: { kind: 'human', messageId: 'm', text: 'use the other parser' }, threadId, workspaceId: 'ws-1', enqueuedAt: now + 10 }) as unknown as WakeItem;
    await router.closeAnsweredInChat(BOT, said(`dm:${BOT}`));
    expect(row().sameFailure?.stopped).toBe(true);
    await router.closeAnsweredInChat(BOT, said(`task:${TASK}`));
    await lifted();
    expect(answers()).toHaveLength(1);
  });

  it('the bot cannot close, replace or outlast the question, also after a restart', async () => {
    await start();
    await fails('x');
    await fails('x');
    const askId = row().sameFailure?.askId as string;
    expect(await router.closeOwnQuestion(binding, open()[0].id)).toMatchObject({ ok: false, code: 'invalid' });
    router.dispose();
    router = newRouter();
    setHandoffRouter(router);
    await router.start();
    expect(await router.closeOwnQuestion(binding, open()[0].id)).toMatchObject({ ok: false, code: 'invalid' });
    expect(await router.askPerson(binding, { title: 'Another thing', body: '', threadId: `dm:${BOT}` })).toMatchObject({ ok: true, status: 'delivered' });
    expect(await router.askPerson(binding, { title: 'May I skip it?', body: '', threadId: `task:${TASK}` })).toMatchObject({ ok: true, status: 'queued' });
    await router.closeTaskQuestions(TASK);
    await router.closeThreadQuestions('ws-1', `task:${TASK}`);
    expect(router.get(askId)?.status).toBe('delivered');
    expect(await sendOn()).toMatchObject({ ok: false, code: 'not_now' });
  });

  it('the question stays open as long as the task is stopped, and the owner\'s resume ends both', async () => {
    await start();
    await fails('x');
    await fails('x');
    now += 8 * 24 * 3600_000;
    await router.reconcile();
    expect(open()).toHaveLength(1);
    expect(await sendOn()).toMatchObject({ ok: false, code: 'not_now' });
    await liftGateStop(TASK, undefined, ports);
    expect(open()).toHaveLength(0);
    expect(await sendOn()).toMatchObject({ ok: true });
  });

  it('a stopped task with no question open is asked about again', async () => {
    await start();
    await fails('x');
    await fails('x');
    await router.closeStopQuestion(TASK);
    expect(open()).toHaveLength(0);
    await stopOnSameFailure(TASK, ports);
    expect(open()).toHaveLength(1);
    expect(router.get(row().sameFailure?.askId ?? '')?.status).toBe('delivered');
  });

  it('takes the place of the bot\'s own question in the thread, and stops nothing behind another decision there', async () => {
    await start();
    expect(await router.askPerson(binding, { title: 'Which parser?', body: '', threadId: `task:${TASK}` })).toMatchObject({ ok: true });
    await fails('x');
    await fails('x');
    expect(open().map((c) => c.title)).toEqual([expect.stringContaining('Same failure twice')]);
    await liftGateStop(TASK, undefined, ports);
    await raiseThreadDecisionIfFree('ws-1', `task:${TASK}`, { question: 'Something else' }, dir);
    await fails('x');
    await fails('x');
    expect(open()).toHaveLength(0);
    expect(row().sameFailure?.stopped).toBeUndefined();
    expect(await sendOn()).toMatchObject({ ok: true });
  });

  it('a pass that does not complete the task closes the question too', async () => {
    await start();
    await fails('x');
    await fails('x');
    await fails('ok', { exitCode: 0 });
    expect(open()).toHaveLength(0);
    expect(row()).toMatchObject({ status: 'review_requested' });
    expect(row().sameFailure).toBeUndefined();
  });

  it('another failure drops the stop and closes the question', async () => {
    await start();
    await fails('x');
    await fails('x');
    await fails('y');
    expect(open()).toHaveLength(0);
    expect(row().sameFailure).toMatchObject({ times: 1 });
    expect(row().sameFailure?.stopped).toBeUndefined();
    expect(answers()).toHaveLength(0);
  });

  it('what cannot be asked is not stopped, and is tried again', async () => {
    await start();
    for (let i = 0; i < HANDOFF_STORE_LIMITS.OPEN_ASKS_PER_WORKSPACE; i += 1) await router.askPerson(binding, { title: `q${i}`, body: '', threadId: `task:other-${i}` });
    await fails('x');
    await fails('x');
    expect(row().sameFailure).toMatchObject({ times: 2 });
    expect(row().sameFailure?.stopped).toBeUndefined();
    expect(logs.join('\n')).toContain('could not be asked');
    expect(await sendOn()).toMatchObject({ ok: true });
    await router.closeTaskQuestions('none');
    await router.closeThreadQuestions('ws-1', 'task:other-0');
    await fails('x');
    expect(row().sameFailure).toMatchObject({ times: 3, stopped: true });
  });

  it('a row that cannot be written leaves no question behind', async () => {
    await start();
    await fails('x');
    vi.spyOn(ledger, 'changeSameFailure').mockRejectedValue(new Error('disk'));
    await fails('x');
    expect(open()).toHaveLength(0);
    expect(await sendOn()).toMatchObject({ ok: true });
  });

  it('an answer whose write was lost still stops nothing, and the count starts again', async () => {
    await start();
    await fails('x');
    await fails('x');
    const lost = vi.spyOn(ledger, 'changeSameFailure').mockRejectedValue(new Error('disk'));
    await router.answer(row().sameFailure?.askId ?? '', 'go on');
    await eventually(() => expect(logs.join('\n')).toContain('not lifted'));
    lost.mockRestore();
    expect(row().sameFailure?.stopped).toBe(true);
    expect(await sendOn()).toMatchObject({ ok: true });
    await fails('x');
    expect(row().sameFailure).toMatchObject({ times: 1 });
    expect(await sendOn()).toMatchObject({ ok: true });
    await fails('x');
    expect(open()).toHaveLength(1);
  });

  it.each([
    ['connection', { connectors: ['mail'], gatewayConnectors: ['mail'] }],
    ['browser', { browser: { source: 'owner_chrome', signedIn: true } }],
  ] as Array<[string, Partial<LedgerDispatch>]>)('the card of a task with a signed-in %s holds the command and none of the output', async (_what, dispatch) => {
    await start(dispatch);
    await fails('the secret figure is 42');
    await fails('the secret figure is 42');
    const card = rooms.find('ws-1', (c) => c.kind === 'question', { guests: true });
    expect(card?.body).toContain('`npm test`');
    expect(`${card?.title}${card?.body}`).not.toContain('secret figure');
  });
});

describe('a quit and a new start', () => {
  it('while the question waits: one question, the same stop, and an item that cannot be closed', async () => {
    await start();
    await linked();
    await fails('x');
    await fails('x');
    const askId = row().sameFailure?.askId;
    const before = item();
    await restart();
    expect(open().map((c) => c.refs?.handoffId)).toEqual([askId]);
    expect(questions()).toHaveLength(1);
    expect(row().sameFailure).toMatchObject({ times: 2, stopped: true, askId });
    expect(item()).toEqual(before);
    expect(await closeDone()).toMatchObject({ ok: false, code: 'open_question' });
    expect(await sendOn()).toMatchObject({ ok: false, code: 'not_now' });
    await router.answer(askId ?? '', 'use the other parser');
    await lifted();
    expect(answers()).toHaveLength(1);
    expect(await closeDone()).toMatchObject({ ok: true });
  });

  it.each(['review_requested', 'working'] as const)('between the stop and its work item (%s): the item waits on the question, once', async (status) => {
    await start();
    await linked();
    await fails('x');
    vi.spyOn(items, 'mutate').mockRejectedValue(quit());
    await fails('x');
    expect(row().sameFailure?.stopped).toBe(true);
    expect(item()).toMatchObject({ status: 'working' });
    if (status === 'working') await move('working');
    await restart();
    expect(item()).toMatchObject({ status: 'needs_you', links: [{ kind: 'task', id: TASK }, { kind: 'ask', id: row().sameFailure?.askId }] });
    expect(await closeDone()).toMatchObject({ ok: false, code: 'open_question' });
    // The next failure of a stopped task writes the item no second time.
    const revision = item()?.revision;
    await fails('x');
    expect(item()?.revision).toBe(revision);
  });

  it('a work items file that cannot be read is said, and the item follows at a later start', async () => {
    await start();
    await linked();
    await fails('x');
    vi.spyOn(items, 'read').mockReturnValue(null);
    await fails('x');
    expect(logs.join('\n')).toContain('work items file cannot be read');
    await restart();
    expect(item()).toMatchObject({ status: 'needs_you' });
  });

  it('after the first failure, and after the second before the owner is asked', async () => {
    await start();
    await fails('x');
    await restart();
    expect(row().sameFailure).toMatchObject({ times: 1 });
    expect(questions()).toHaveLength(0);
    ports = { ...ports, questions: () => null };
    await fails('x');
    expect(row().sameFailure?.stopped).toBeUndefined();
    await restart();
    expect(open()).toHaveLength(1);
    expect(row().sameFailure).toMatchObject({ times: 2, stopped: true, askId: open()[0].refs?.handoffId });
  });

  it.each(['review_requested', 'working'] as const)('after the question, before the stop (%s): stopped on that question', async (status) => {
    await start();
    await linked();
    await fails('x');
    vi.spyOn(ledger, 'changeSameFailure').mockRejectedValue(quit());
    vi.spyOn(router, 'closeStopQuestion').mockRejectedValue(quit());
    await fails('x');
    expect(open()).toHaveLength(1);
    expect(row().sameFailure?.stopped).toBeUndefined();
    if (status === 'working') await move('working');
    await restart();
    expect(questions()).toHaveLength(1);
    expect(row().sameFailure).toMatchObject({ stopped: true, askId: open()[0].refs?.handoffId });
    expect(item()).toMatchObject({ status: 'needs_you' });
  });

  it('after the answer to a question whose stop was never written: the count starts again', async () => {
    await start();
    await fails('x');
    vi.spyOn(ledger, 'changeSameFailure').mockRejectedValue(quit());
    vi.spyOn(router, 'closeStopQuestion').mockRejectedValue(quit());
    await fails('x');
    await move('working');
    // Answered on disk, not taken in yet.
    router.dispose();
    await resolveThreadDecision('ws-1', deckDecisionPort(dir).inThread('ws-1', `task:${TASK}`)?.id ?? '', 'go on', { resolvedBy: 'human' }, dir);
    await restart();
    await lifted();
    expect(answers()).toHaveLength(1);
    await fails('x');
    expect(open()).toHaveLength(0);
  });

  it('a full work item keeps the open question it has, and one that is closed gives way', async () => {
    await start();
    await linked();
    for (let i = 0; i < 6; i += 1) await items.mutate(BOT, 'bot', (f, at) => botLink(f, 1, { kind: 'task', id: `wtask-${i}` }, at));
    const other = await router.askPerson(binding, { title: 'Which parser?', body: '', threadId: `dm:${BOT}` });
    if (!other.ok) throw new Error('ask failed');
    await items.mutate(BOT, 'bot', (f, at) => botLink(f, 1, { kind: 'ask', id: other.handoffId }, at));
    await fails('x');
    await fails('x');
    const asks = () => item()?.links.filter((l) => l.kind === 'ask').map((l) => l.id);
    expect(asks()).toEqual([other.handoffId]);
    await router.answer(other.handoffId, 'the second');
    await restart();
    expect(asks()).toEqual([row().sameFailure?.askId]);
    expect(item()).toMatchObject({ status: 'needs_you' });
  });

  it.each(['review_requested', 'working'] as const)('after the answer, before the row says so (%s): the count starts again from none', async (status) => {
    await start();
    await linked();
    await fails('x');
    await fails('x');
    vi.spyOn(ledger, 'changeSameFailure').mockRejectedValue(quit());
    await router.answer(row().sameFailure?.askId ?? '', 'go on');
    await eventually(() => expect(logs.join('\n')).toContain('not lifted'));
    if (status === 'working') await move('working');
    await restart();
    expect(row().sameFailure).toBeUndefined();
    expect(answers()).toHaveLength(1);
    expect(await sendOn()).toMatchObject({ ok: true });
    await fails('x');
    expect(open()).toHaveLength(0);
    await fails('x');
    expect(open()).toHaveLength(1);
  });

  it('a failed task taken up again after a lost answer is not stopped by one more failure', async () => {
    await start();
    await fails('x');
    await fails('x');
    vi.spyOn(ledger, 'changeSameFailure').mockRejectedValue(quit());
    await router.answer(row().sameFailure?.askId ?? '', 'go on');
    await eventually(() => expect(logs.join('\n')).toContain('not lifted'));
    await move('failed');
    await restart();
    // As factoryWiring.ts does when the task is taken up again.
    await move('working');
    await stopOnSameFailure(TASK, ports);
    expect(row().sameFailure).toBeUndefined();
    await fails('x');
    expect(open()).toHaveLength(0);
  });

  it('between the owner\'s words in the thread and the closing of the question: they answer it once', async () => {
    await start();
    await fails('x');
    await fails('x');
    const askId = row().sameFailure?.askId ?? '';
    const own = router as unknown as { put: (h: { id: string }) => boolean };
    const put = own.put.bind(router);
    vi.spyOn(own, 'put').mockImplementation((h) => h.id !== askId && put(h));
    await router.closeAnsweredInChat(BOT, { reason: { kind: 'human', messageId: 'm', text: 'use the other parser' }, threadId: `task:${TASK}`, workspaceId: 'ws-1', enqueuedAt: now + 10 } as unknown as WakeItem);
    expect(router.get(askId)?.status).toBe('delivered');
    await restart();
    expect(router.get(askId)?.status).toBe('answered');
    await lifted();
    expect(open()).toHaveLength(0);
    expect(deckDecisionPort(dir).inThread('ws-1', `task:${TASK}`)).toBeNull();
    expect(answers()).toHaveLength(1);
    expect(router.get((answers()[0].reason as { handoffId: string }).handoffId)?.payload.body).toBe('use the other parser');
  });

  it.each([
    ['the task ended', () => move('failed')],
    ['the owner resumed the worker', async () => { await move('working'); await ledger.changeSameFailure(TASK, () => null); }],
  ] as Array<[string, () => Promise<unknown>]>)('after %s, before its question closed: closed at the start', async (_what, end) => {
    await start();
    await fails('x');
    await fails('x');
    await end();
    expect(open()).toHaveLength(1);
    await restart();
    expect(open()).toHaveLength(0);
    expect(answers()).toHaveLength(0);
  });

  it('a question whose task is not in the ledger stays open', async () => {
    await start();
    await fails('x');
    await fails('x');
    await settleGateStops({ ...ports, ledger: () => ({ get: () => null, list: () => [], changeSameFailure: async () => false }) });
    expect(open()).toHaveLength(1);
  });
});

describe('the card', () => {
  const at = (tail: string, over: Partial<LedgerEntry> = {}): string => gateStopQuestion({ id: TASK, title: 'T', gate: { exitCode: 2, tail, at: 1, command: 'npm test' }, sameFailure: { key: 'k', headSha: 'a', times: 2, at: 1 }, dispatch: { origin: { kind: 'bot', botId: BOT } }, ...over } as LedgerEntry, null).body;

  it('masks secrets, keeps the end, and its fence holds what the output prints', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const body = at(`first\n${'line\n'.repeat(60)}\x1b[31mtoken ${token}\x1b[0m\n\`\`\`\nlast`);
    expect(body).not.toContain(token);
    expect(body).not.toContain('first');
    expect(body).not.toContain('\x1b');
    expect(body).toContain('````\n');
    expect(body.trimEnd().endsWith('last\n````')).toBe(true);
    expect(at('x'.repeat(8_000)).length).toBeLessThan(2_200);
  });

  it('says why to the bot only while the question waits', () => {
    const stopped = { sameFailure: { key: 'k', headSha: 'a', times: 2, at: 1, stopped: true as const, askId: 'h' } };
    expect(gateStopRefusal(stopped, () => 'delivered')).toContain('2 commits');
    expect(gateStopRefusal(stopped, () => 'expired')).not.toBeNull();
    expect(gateStopRefusal(stopped, () => 'answered')).toBeNull();
    expect(gateStopRefusal({ sameFailure: { key: 'k', headSha: 'a', times: 2, at: 1 } }, () => undefined)).toBeNull();
    expect(gateStopRefusal(null)).toBeNull();
  });
});
