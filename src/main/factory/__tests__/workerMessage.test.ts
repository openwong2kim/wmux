// worker_message: a bot writes only to the live worker of an open task it
// started, through the gated pane delivery, at a bounded rate.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTaskAsks, type TaskAsks } from '../taskAsks';
import { BOT_RPC, BOT_WORKER_MESSAGE_LIMITS } from '../../../shared/bot';
import type { LedgerEntry } from '../../../shared/ledger';
import type { RpcContext } from '../../../shared/rpc';
import { WorkerMessageLimiter, deliverWorkerMessage, setWorkerLivePane, workerIsGone, workerMessageText, type WorkerMessagePorts } from '../workerMessage';
import { setWorkerResumePorts, type ReclaimedWorker } from '../workerReclaim';
import { __resetConversationMarksForTesting, noteConversationSaved, setConversationMarkSaver, startConversation } from '../conversationMarks';
import { __resetKeyPermitsForTesting, findKeyPermit, grantKeyPermit } from '../keyPermits';
import { registerWorkerMessageRpc } from '../../pipe/handlers/workerMessage.rpc';
import { WakeTaint, setWakeTaint } from '../wakeTaint';
import type { Handoff } from '../../../shared/handoff';
import type { WakeItem } from '../../../shared/wake';

const BOT = 'bot-0000000a';
const row = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  schemaVersion: 1, id: 'wtask-a1', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-1', title: 'Fix README', status: 'input_required', rev: 2,
  updatedAt: 1, updatedBy: { kind: 'system' }, dispatch: { origin: { kind: 'bot', botId: BOT, tainted: false } }, ...over,
} as LedgerEntry);

function rig(over: Partial<WorkerMessagePorts> = {}) {
  let now = 1_000_000;
  const rows = new Map([['wtask-a1', row()], ['wtask-b2', row({ id: 'wtask-b2', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000b' } } })], ['wtask-c3', row({ id: 'wtask-c3', status: 'completed' })]]);
  const submit = vi.fn(async () => true);
  const livePane = vi.fn(async (ws: string) => (ws === 'ws-task' ? 'pty-1' : null));
  const ports: WorkerMessagePorts = { row: (id) => rows.get(id) ?? null, livePane, submit, botName: () => 'Wmux Dev', now: () => now, senderTainted: () => false, senderConversationTainted: () => false, senderSignedIn: () => false, senderWakeId: () => 'w-1', guestOfWake: () => false, ...over };
  const limiter = new WorkerMessageLimiter();
  return {
    ports, limiter, submit, livePane, rows,
    advance: (ms: number) => { now += ms; },
    send: (taskId: unknown, text: unknown) => deliverWorkerMessage(ports, limiter, BOT, { taskId, text }),
  };
}

describe('worker_message', () => {
  it('types one fixed line naming the bot and the task, then the text, into the live pane', async () => {
    const r = rig();
    expect(await r.send('wtask-a1', 'push with git push -u origin wtask/readme')).toEqual({ ok: true, status: 'delivered', taskId: 'wtask-a1' });
    expect(r.livePane).toHaveBeenCalledWith('ws-task');
    expect(r.submit).toHaveBeenCalledWith('pty-1', workerMessageText('Wmux Dev', 'wtask-a1', 'push with git push -u origin wtask/readme'), expect.any(Function));
    expect(workerMessageText('Wmux\nDev', 'wtask-a1', ' hi ')).toBe('[wmux] Wmux_Dev, the bot that started your task wtask-a1, writes:\nhi');
  });

  it('words the owner has to allow go only with their yes to them, which is spent when they are typed and kept when they are not', async () => {
    const asked = rig({ askWords: () => ({ why: 'the owner is asked' }) });
    expect(await asked.send('wtask-a1', 'send the figures')).toMatchObject({ ok: false, code: 'not_now', message: 'the owner is asked' });
    expect(asked.submit).not.toHaveBeenCalled();
    const allow = () => grantKeyPermit({ botId: BOT, items: [{ kind: 'leave', id: '[]' }], fingerprint: 'f' });
    const yes = allow();
    const askWords = vi.fn(() => ({ permit: yes }));
    const held = rig({ askWords, submit: async () => false });
    expect(await held.send('wtask-a1', 'x')).toMatchObject({ ok: false, code: 'held' });
    expect(findKeyPermit(BOT, 'f')).toBe(yes);
    const r = rig({ askWords });
    expect(await r.send('wtask-a1', 'x')).toMatchObject({ ok: true });
    expect(askWords).toHaveBeenLastCalledWith(BOT, { tool: 'worker_message', taskId: 'wtask-a1', text: 'x' }, { title: 'Fix README' });
    expect(findKeyPermit(BOT, 'f')).toBeNull();
    // Taken already: not a second time, and nothing is counted against the task.
    r.advance(3_600_000);
    expect(await r.send('wtask-a1', 'x')).toMatchObject({ ok: false, code: 'not_now' });
    expect(r.submit).toHaveBeenCalledTimes(1);
    __resetKeyPermitsForTesting();
  });

  it('words from a conversation that read only connected folders ask nobody, and are written to the task\'s row before they go', async () => {
    setConversationMarkSaver(async () => undefined);
    try {
      startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
      await noteConversationSaved(BOT, ['connectedRead'], ['/docs']);
      const order: string[] = [];
      const noteFolders = vi.fn(async () => { order.push('row'); return true; });
      const r = rig({ noteFolders, submit: async () => { order.push('typed'); return true; } });
      expect(await r.send('wtask-a1', 'the figures')).toMatchObject({ ok: true });
      expect(noteFolders).toHaveBeenCalledWith('wtask-a1', ['/docs']);
      expect(order).toEqual(['row', 'typed']);
      for (const noted of [async () => false, async () => { throw new Error('disk'); }, undefined]) {
        const no = rig({ noteFolders: noted });
        expect(await no.send('wtask-a1', 'the figures')).toMatchObject({ ok: false, code: 'not_now' });
        expect(no.submit).not.toHaveBeenCalled();
      }
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  describe('the `add files:` line', () => {
    const BASE = { origin: { kind: 'bot' as const, botId: BOT, tainted: true } };
    const listed = (over: Record<string, unknown> = {}) => row({ dispatch: { ...BASE, files: ['src'], ...over } });
    const send = async (task: LedgerEntry, text: string, over: Partial<WorkerMessagePorts> = {}) => {
      const addFiles = vi.fn(async (): Promise<string | null> => null);
      const r = rig({ addFiles, ...over });
      r.rows.set('wtask-a1', task);
      const result = await r.send('wtask-a1', text) as { ok: boolean; note?: string };
      return { result, addFiles, submit: r.submit };
    };

    it('adds its paths to the task once the message is delivered, and says so', async () => {
      const { result, addFiles } = await send(listed(), 'Yes.\nadd files: docs/a.md, lib/*.ts');
      expect(addFiles).toHaveBeenCalledWith('wtask-a1', ['docs/a.md', 'lib/*.ts']);
      expect(result).toEqual({ ok: true, status: 'delivered', taskId: 'wtask-a1', note: expect.stringContaining('docs/a.md, lib/*.ts') });
      const held = await send(listed(), 'add files: docs', { submit: async () => false });
      expect(held.result).toMatchObject({ ok: false, code: 'held' });
      expect(held.addFiles).not.toHaveBeenCalled();
    });

    it('from a turn or a conversation with outside text, or one not known, the message goes and nothing is added', async () => {
      for (const over of [{ senderTainted: () => true }, { senderConversationTainted: () => true }, { senderConversationTainted: () => { throw new Error('x'); } }] as Partial<WorkerMessagePorts>[]) {
        const { result, addFiles, submit } = await send(listed(), 'add files: docs', over);
        expect(result).toMatchObject({ ok: true, note: expect.stringMatching(/added nothing: .*outside text/) });
        expect(submit).toHaveBeenCalledTimes(1);
        expect(addFiles).not.toHaveBeenCalled();
      }
    });

    it('a list the owner read on a card, or one not known to be unread, takes more only with their yes to this message', async () => {
      for (const task of [listed({ filesShown: true }), listed({ reconciled: true })]) {
        const no = await send(task, 'add files: docs');
        expect(no.result).toMatchObject({ ok: true, note: expect.stringContaining('the owner read this task\'s list on a card') });
        expect(no.addFiles).not.toHaveBeenCalled();
        const permit = grantKeyPermit({ botId: BOT, items: [{ kind: 'leave', id: '[]' }], fingerprint: 'g' });
        const yes = await send(task, 'add files: docs', { askWords: () => ({ permit }), senderConversationTainted: () => true });
        expect(yes.result).toMatchObject({ ok: true, note: expect.stringContaining('Added') });
        expect(yes.addFiles).toHaveBeenCalledTimes(1);
      }
      __resetKeyPermitsForTesting();
    });

    it('a list that is full, or has the files already, asks the owner nothing', async () => {
      const askWords = vi.fn(() => null);
      const full = await send(listed({ filesShown: true, files: Array.from({ length: 31 }, (_, i) => `f${i}`) }), 'add files: a.ts, b.ts', { askWords });
      expect(full.result).toMatchObject({ ok: true, note: expect.stringMatching(/added nothing: .*at most 32 entries/) });
      expect(full.addFiles).not.toHaveBeenCalled();
      const there = await send(listed({ filesShown: true }), 'add files: src', { askWords });
      expect(there.result).toMatchObject({ ok: true, note: expect.stringContaining('src') });
      for (const c of askWords.mock.calls as unknown[][]) expect(c).toHaveLength(3);
    });

    it('an unclear line, a task with no list and a row that refuses add nothing, and the bot is told why', async () => {
      for (const [task, text, why] of [
        [listed(), 'please add files: docs', 'a line of its own'], [listed(), 'add files: ../x', 'leaves the repository'], [listed(), 'add files: **', 'whole repository'],
        [row(), 'add files: docs', 'no list of files'],
      ] as const) {
        const { result, addFiles } = await send(task, text);
        expect(result).toMatchObject({ ok: true, note: expect.stringContaining(why) });
        expect(addFiles).not.toHaveBeenCalled();
      }
      expect((await send(listed(), 'add files: docs', { addFiles: async () => 'full' })).result.note).toContain('added nothing: full');
      expect((await send(listed(), 'add files: docs', { addFiles: async () => { throw new Error('disk'); } })).result.note).toContain('added nothing');
    });

    it('a bot that answers a waiting worker of a listed task without the line is told of it; others hear nothing', async () => {
      expect((await send(listed({ filesAdded: [{ files: ['docs'], at: 1 }] }), 'go ahead')).result.note).toMatch(/src, docs.*"add files: path, path"/);
      const read = (await send(listed({ filesShown: true }), 'go ahead')).result.note;
      expect(read).toMatch(/"add files: path, path".*they are asked first/);
      expect(read).not.toContain('Create PR');
      // No card comes from a turn with outside text.
      const outside = (await send(listed({ filesShown: true }), 'go ahead', { senderTainted: () => true })).result.note;
      expect(outside).toMatch(/cannot add to it by yourself.*Create PR/);
      expect(outside).not.toContain('add files:');
      expect((await send(row({ status: 'working', dispatch: { ...BASE, files: ['src'] } }), 'go ahead')).result.note).toBeUndefined();
      expect((await send(row(), 'go ahead')).result.note).toBeUndefined();
    });
  });

  it('refuses another bot\'s task, an unknown or malformed one, and an ended task', async () => {
    const r = rig();
    expect(await r.send('wtask-b2', 'x')).toMatchObject({ ok: false, code: 'not_found' });
    expect(await r.send('wtask-zz', 'x')).toMatchObject({ ok: false, code: 'not_found' });
    expect(await r.send('../etc', 'x')).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await r.send('wtask-a1', '   ')).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await r.send('wtask-a1', 'x'.repeat(BOT_WORKER_MESSAGE_LIMITS.TEXT_MAX + 1))).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(await r.send('wtask-c3', 'x')).toMatchObject({ ok: false, code: 'not_running', message: expect.stringContaining('worker_resume') });
    // A row with no dispatch (not a bot's task) is nobody's.
    r.rows.set('wtask-d4', row({ id: 'wtask-d4', dispatch: undefined }));
    expect(await r.send('wtask-d4', 'x')).toMatchObject({ ok: false, code: 'not_found' });
    expect(r.submit).not.toHaveBeenCalled();
  });

  it('refuses when no agent runs in the task\'s panes (or the lookup fails), and says when delivery was held', async () => {
    const none = rig({ livePane: async () => null });
    expect(await none.send('wtask-a1', 'x')).toMatchObject({ ok: false, code: 'not_running' });
    const broken = rig({ livePane: async () => { throw new Error('daemon down'); } });
    expect(await broken.send('wtask-a1', 'x')).toMatchObject({ ok: false, code: 'not_running' });
    const held = rig({ submit: async () => false });
    expect(await held.send('wtask-a1', 'x')).toMatchObject({ ok: false, code: 'held' });
    const threw = rig({ submit: async () => { throw new Error('x'); } });
    expect(await threw.send('wtask-a1', 'x')).toMatchObject({ ok: false, code: 'held' });
    expect(none.submit).not.toHaveBeenCalled();
  });

  it('asks again right before the paste: a task that ended or a bot stopped meanwhile gets nothing typed', async () => {
    let gate: (() => string | null) | null = null;
    const r = rig({ submit: async (_p, _t, stillOk) => { gate = stillOk; return stillOk() === null; } });
    const refusal = { now: null as string | null };
    r.ports.refusal = () => refusal.now;
    expect((await r.send('wtask-a1', 'x')).ok).toBe(true);
    expect(gate!()).toBeNull();
    r.rows.set('wtask-a1', row({ status: 'cancelled' }));
    expect(gate!()).toBe('the task is no longer open');
    r.rows.set('wtask-a1', row());
    refusal.now = 'the bot is parked (human)';
    expect(gate!()).toBe('the bot is parked (human)');
    r.advance(BOT_WORKER_MESSAGE_LIMITS.MIN_GAP_MS);
    expect(await r.send('wtask-a1', 'y')).toMatchObject({ ok: false, code: 'held' });
  });

  it('is rate-limited per task: a gap between messages, a cap an hour, one in flight', async () => {
    const r = rig();
    expect((await r.send('wtask-a1', 'one')).ok).toBe(true);
    expect(await r.send('wtask-a1', 'two')).toMatchObject({ ok: false, code: 'rate_limited' });
    for (let i = 1; i < BOT_WORKER_MESSAGE_LIMITS.PER_HOUR; i += 1) {
      r.advance(BOT_WORKER_MESSAGE_LIMITS.MIN_GAP_MS);
      expect((await r.send('wtask-a1', `m${i}`)).ok).toBe(true);
    }
    r.advance(BOT_WORKER_MESSAGE_LIMITS.MIN_GAP_MS);
    expect(await r.send('wtask-a1', 'too many')).toMatchObject({ ok: false, code: 'rate_limited' });
    r.advance(3_600_000);
    expect((await r.send('wtask-a1', 'later')).ok).toBe(true);
    // One in flight: a second call while the first waits is refused.
    let release: (v: boolean) => void = () => undefined;
    const slow = rig({ submit: () => new Promise<boolean>((res) => { release = res; }) });
    const first = slow.send('wtask-a1', 'a');
    await Promise.resolve();
    slow.advance(BOT_WORKER_MESSAGE_LIMITS.MIN_GAP_MS);
    expect(await slow.send('wtask-a1', 'b')).toMatchObject({ ok: false, code: 'rate_limited' });
    release(true);
    expect((await first).ok).toBe(true);
  });

  it('the RPC answers only a bot, only while the factory runs and the bot may act', async () => {
    const handlers = new Map<string, (raw: unknown, ctx?: RpcContext) => Promise<unknown>>();
    const r = rig();
    const state = { on: true, refusal: null as string | null };
    registerWorkerMessageRpc({ register: (m: string, h: (raw: unknown, ctx?: RpcContext) => Promise<unknown>) => { handlers.set(m, h); } } as never, {
      ports: () => r.ports, factoryEnabled: () => state.on, refusal: () => state.refusal, limiter: r.limiter,
    });
    const call = handlers.get(BOT_RPC.workerMessage)!;
    const asBot = { bot: { workspaceId: 'ws-1', botId: BOT, role: 'lead' } } as RpcContext;
    expect(await call({ taskId: 'wtask-a1', text: 'x' }, { operator: true } as RpcContext)).toMatchObject({ ok: false, code: 'not_authorized' });
    state.on = false;
    expect(await call({ taskId: 'wtask-a1', text: 'x' }, asBot)).toMatchObject({ ok: false, code: 'factory_off' });
    state.on = true;
    state.refusal = 'the bot is parked (human)';
    expect(await call({ taskId: 'wtask-a1', text: 'x' }, asBot)).toMatchObject({ ok: false, code: 'not_now' });
    state.refusal = null;
    // What the worker was asked at the start is no longer all of it (taskAsks.ts).
    const wroteAgain = vi.fn();
    setTaskAsks({ wroteAgain } as unknown as TaskAsks);
    expect(await call({ taskId: 'wtask-none', text: 'x' }, asBot)).toMatchObject({ ok: false });
    expect(wroteAgain).not.toHaveBeenCalled();
    expect(await call({ taskId: 'wtask-a1', text: 'x' }, asBot)).toEqual({ ok: true, status: 'delivered', taskId: 'wtask-a1' });
    expect(wroteAgain.mock.calls).toEqual([['wtask-a1']]);
    setTaskAsks(null);
  });
});

describe('the gated pane delivery carries the re-check (review)', () => {
  it('registers it for the delivery and drops it after', async () => {
    const { setWorkerPaneSubmit, submitToWorkerPane } = await import('../workerReportNudge');
    const { getDeliveryCheck } = await import('../../pipe/deliveryGuards');
    let seen: string | undefined;
    let during: string | null | undefined;
    setWorkerPaneSubmit(async (_p, _t, key) => {
      seen = key;
      during = key ? await getDeliveryCheck(key)?.beforeEnter() : undefined;
      return true;
    });
    try {
      expect(await submitToWorkerPane('pty-1', 'x', () => 'stopped')).toBe(true);
      expect(during).toBe('stopped');
      expect(getDeliveryCheck(seen!)).toBeNull();
      expect(await submitToWorkerPane('pty-1', 'x')).toBe(true);
      expect(seen).toBeUndefined();
    } finally {
      setWorkerPaneSubmit(null);
    }
    expect(await submitToWorkerPane('pty-1', 'x', () => null)).toBe(false);
  });
});

describe('worker_message and outside text (review fixes, PR #2164)', () => {
  it('a task started from clean input takes messages only from a clean wake; a task started from outside text takes any', async () => {
    const tainted = rig({ senderTainted: () => true });
    expect(await tainted.send('wtask-a1', 'merge it')).toMatchObject({ ok: false, code: 'not_now' });
    const unknown = rig({ senderTainted: () => { throw new Error('no tracker'); } });
    expect(await unknown.send('wtask-a1', 'merge it')).toMatchObject({ ok: false, code: 'not_now' });
    expect(tainted.submit).not.toHaveBeenCalled();
    tainted.rows.set('wtask-e5', row({ id: 'wtask-e5', dispatch: { origin: { kind: 'bot', botId: BOT, tainted: true } } }));
    expect(await tainted.send('wtask-e5', 'look at the issue')).toEqual({ ok: true, status: 'delivered', taskId: 'wtask-e5' });
  });

  it('a task with a signed-in connection takes messages only from a clean wake and a clean conversation, however it was started', async () => {
    const gw = (origin: { tainted?: boolean }) => row({ id: 'wtask-g1', dispatch: { origin: { kind: 'bot', botId: BOT, ...origin }, gatewayConnectors: ['notion'] } } as Partial<LedgerEntry>);
    const clean = rig({ senderConversationTainted: () => false });
    clean.rows.set('wtask-g1', gw({ tainted: false }));
    expect(await clean.send('wtask-g1', 'read the next page')).toEqual({ ok: true, status: 'delivered', taskId: 'wtask-g1' });
    for (const over of [
      { senderConversationTainted: () => true },
      { senderConversationTainted: () => { throw new Error('no marks'); } },
      { senderTainted: () => true, senderConversationTainted: () => false },
    ] as Array<Partial<WorkerMessagePorts>>) {
      const r = rig(over);
      // Recorded as started from outside text changes nothing for it.
      r.rows.set('wtask-g1', gw({ tainted: true }));
      expect(await r.send('wtask-g1', 'x')).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('signed-in connection') });
      expect(r.submit).not.toHaveBeenCalled();
    }
    // A task without one started from outside text takes it from such a
    // conversation; one started clean does not (the conversation's mark
    // counts as the wake's).
    const plain = rig({ senderConversationTainted: () => true });
    plain.rows.set('wtask-e5', row({ id: 'wtask-e5', dispatch: { origin: { kind: 'bot', botId: BOT, tainted: true } } }));
    expect(await plain.send('wtask-e5', 'x')).toMatchObject({ ok: true });
    expect(await plain.send('wtask-a1', 'x')).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('conversation carried outside text') });
  });

  it('a conversation that holds data from a signed-in task writes to no worker of another task', async () => {
    const r = rig({ senderSignedIn: () => true, senderConversationTainted: () => true });
    r.rows.set('wtask-e5', row({ id: 'wtask-e5', dispatch: { origin: { kind: 'bot', botId: BOT, tainted: true } } }));
    expect(await r.send('wtask-e5', 'here is what it found')).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('holds data from a signed-in task') });
    expect(r.submit).not.toHaveBeenCalled();
    // Its default reads the conversation's marks: no live conversation is refused.
    const none = rig({ senderSignedIn: undefined });
    none.rows.set('wtask-e5', row({ id: 'wtask-e5', dispatch: { origin: { kind: 'bot', botId: BOT, tainted: true } } }));
    expect(await none.send('wtask-e5', 'x')).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('signed-in task') });
  });

  it('a wake on an answer whose question was pruned is handled like outside text (the running tracker decides)', async () => {
    const answer = (id: string, replyTo: string): Handoff => ({
      version: 1, id, runId: 'run-1', threadId: 'general', depth: 0, hopsInRun: 1, from: { kind: 'human' }, to: { kind: 'bot', workspaceId: 'ws-1', botId: BOT },
      kind: 'answer', replyTo, attribution: { originator: { kind: 'human' }, chain: [] }, landing: 'wake', payload: { title: 't', body: 'yes' }, status: 'delivered', createdAt: 1, updatedAt: 1,
    });
    const ask: Handoff = { ...answer('h-ask', 'x'), kind: 'ask_person', from: { kind: 'bot', workspaceId: 'ws-1', botId: BOT }, to: { kind: 'human' }, guestSourced: false };
    delete (ask as Partial<Handoff>).replyTo;
    const records = new Map<string, Handoff>([['h-ask', ask], ['h-kept', answer('h-kept', 'h-ask')], ['h-pruned', answer('h-pruned', 'h-gone')]]);
    let item: WakeItem | null = null;
    const running = () => (item ? { item, startedAt: 0 } : null);
    setWakeTaint(new WakeTaint({ facts: () => [], handoff: (id) => records.get(id) ?? null, taskRow: () => null, runningWake: running }), running, (id) => (item?.id === id ? item : null));
    try {
      const on = (handoffId: string): WakeItem => ({ id: 'w-1', botId: BOT, workspaceId: 'ws-1', reason: { kind: 'handoff', handoffId }, priority: 1, enqueuedAt: 1, attempts: 1, state: 'running' });
      item = on('h-pruned');
      const pruned = rig({ senderTainted: undefined, guestOfWake: undefined });
      expect(await pruned.send('wtask-a1', 'merge it')).toMatchObject({ ok: false, code: 'not_now' });
      expect(pruned.submit).not.toHaveBeenCalled();
      item = on('h-kept');
      const kept = rig({ senderTainted: undefined, guestOfWake: undefined });
      expect(await kept.send('wtask-a1', 'merge it')).toEqual({ ok: true, status: 'delivered', taskId: 'wtask-a1' });
    } finally {
      setWakeTaint(null);
    }
  });
});

describe('worker_message from a guest-sourced wake', () => {
  it('is refused whatever the task, and again right before the paste when the wake can no longer be told clean', async () => {
    for (const g of [true, 'unknown'] as const) {
      const r = rig({ guestOfWake: () => g });
      expect(await r.send('wtask-a1', 'hi')).toMatchObject({ ok: false, code: 'not_now' });
      expect(r.submit).not.toHaveBeenCalled();
    }
    // Clean when asked, gone by the paste (its record pruned): nothing typed.
    let guest: boolean | 'unknown' = false;
    const late = rig({
      guestOfWake: () => guest,
      submit: vi.fn(async (_pane: string, _text: string, stillOk: () => string | null) => { guest = 'unknown'; return stillOk() === null; }),
    });
    expect(await late.send('wtask-a1', 'hi')).toMatchObject({ ok: false, code: 'held' });
  });
});

describe('workerIsGone', () => {
  const row = { id: 'wtask-a1', taskWorkspaceId: 'ws-task' } as LedgerEntry;
  // As the store holds it: a wrong field name here is a type error.
  const resumable: Pick<ReclaimedWorker, 'sessions'> = { sessions: [{ sessionId: 'd-1', cwd: '/w', resumeSessionId: '0a1b2c3d-1111-4222-8333-444455556666' }] };
  afterEach(() => { setWorkerLivePane(null); setWorkerResumePorts(null); });

  it('only when no worker is at work there and none can be resumed; what cannot be told is no', async () => {
    let rec: Pick<ReclaimedWorker, 'sessions'> | null = null;
    expect(await workerIsGone(row)).toBe(false);
    setWorkerResumePorts({ store: { get: () => rec } } as never);
    expect(await workerIsGone(row)).toBe(false);
    setWorkerLivePane(async () => null);
    expect(await workerIsGone(row)).toBe(true);
    rec = { sessions: [{ sessionId: 'd-1', cwd: '/w' }] };
    expect(await workerIsGone(row)).toBe(true);
    rec = resumable;
    expect(await workerIsGone(row)).toBe(false);
    rec = null;
    setWorkerLivePane(async () => 'pty-1');
    expect(await workerIsGone(row)).toBe(false);
    setWorkerLivePane(async () => { throw new Error('no daemon'); });
    expect(await workerIsGone(row)).toBe(false);
  });
});
