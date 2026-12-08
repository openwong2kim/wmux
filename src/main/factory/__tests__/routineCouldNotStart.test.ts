// A routine wake the queue drops by its own rule (past its time, or the bot's
// queue full) gets one "Couldn't start" card in the routine's thread; the
// owner's pause, change or delete takes a wake back as `withdrawn`, with no
// such card; the owner's messages are never dropped. Real WakeQueue and
// RoutineStore, joined the way the routines module joins them.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BotProfile } from '../../../shared/bot';
import { WAKE_LIMITS } from '../../../shared/wake';
import type { RoomCardInput } from '../roomWriter';
import { ONCE_GRACE_MS, RoutineStore, routinesPath } from '../routines';
import { WakeQueue, onWakeDropped, wakeQueuePath } from '../wakeQueue';

const A = 'bot-0000000a';
const HOUR = 3_600_000;

let dir = '';
let clock = 0;
const cleanups: Array<() => Promise<unknown> | void> = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-routine-nostart-'));
  clock = new Date(2026, 11, 7, 8, 0, 0).getTime();
});
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  fs.rmSync(dir, { recursive: true, force: true });
});

function profile(): BotProfile {
  return {
    version: 1, id: A, workspaceId: 'ws-1', role: 'lead', name: 'A', engine: { kind: 'claude-sdk' }, triggers: [],
    budget: { maxTurnsPerDay: 10, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 1, turnTimeoutMs: 60_000 },
    enabled: true, createdAt: 1, updatedAt: 1,
  };
}

function rig() {
  const cards: RoomCardInput[] = [];
  const queue = new WakeQueue(wakeQueuePath(dir), { now: () => clock });
  const store = new RoutineStore({
    file: routinesPath(dir),
    now: () => clock,
    bots: () => ({ get: (id: string) => (id === A ? profile() : null) }),
    wakes: () => queue,
    factLog: () => null,
    rooms: () => ({ append: (c) => { cards.push(c); return null; } }),
    factoryEnabled: () => true,
    setTimer: () => 0,
    clearTimer: () => undefined,
    log: () => undefined,
  });
  store.load();
  const off = onWakeDropped((item) => store.couldNotStart(item));
  cleanups.push(off, () => store.flush().catch(() => undefined), () => queue.flush().catch(() => undefined));
  const make = (title = 'Check PRs') => {
    const r = store.set({ botId: A, workspaceId: 'ws-1' }, { title, prompt: 'Read the open PRs.', schedule: { kind: 'interval', everyMs: HOUR } });
    if (!r.ok) throw new Error(r.message);
    return r.routine.id;
  };
  const notStarted = () => cards.filter((c) => c.title.startsWith("Couldn't start"));
  return { queue, store, cards, make, notStarted };
}

describe('run now while a run of that routine is live', () => {
  it('a failed attempt queued for retry still counts as that run; once the wake finishes or is dropped, run now queues a new one', () => {
    const r = rig();
    const id = r.make();
    const live = () => r.queue.list({ botId: A, states: ['queued', 'parked', 'running'] }).filter((w) => w.reason.kind === 'routine' && w.reason.routineId === id);
    expect(r.store.runNow(A, id)).toMatchObject({ ok: true });
    const first = live()[0];
    r.queue.start(first.id);
    expect(r.store.runNow(A, id)).toMatchObject({ ok: false, code: 'already_running' });
    // The retry is the same run.
    r.queue.retry(first.id);
    expect(r.store.runNow(A, id)).toMatchObject({ ok: false, code: 'already_running' });
    r.queue.start(first.id);
    r.queue.finish(first.id);
    clock += 1;
    expect(r.store.runNow(A, id)).toMatchObject({ ok: true });
    const second = live()[0];
    expect(second.id).not.toBe(first.id);
    // Failed for good: the queue drops it, and run now works again.
    r.queue.start(second.id);
    r.queue.drop(second.id, 'expired');
    clock += 1;
    expect(r.store.runNow(A, id)).toMatchObject({ ok: true });
    expect(live()).toHaveLength(1);
  });
});

describe("a routine wake that couldn't start", () => {
  it('a wake past its time posts exactly one text card in the routine\'s thread, and only when the queue drops it', () => {
    const r = rig();
    const id = r.make();
    expect(r.store.runNow(A, id)).toMatchObject({ ok: true });
    clock += WAKE_LIMITS.FACT_TTL_MS + 1;
    expect(r.queue.next(A)).toBeNull();
    expect(r.queue.next(A)).toBeNull();
    const cards = r.notStarted();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'routine', threadId: 'general', actor: { kind: 'system' }, title: "Couldn't start: Check PRs", refs: { routineId: id, botId: A } });
    expect(cards[0].body).toMatch(/busy, parked or out of turns/);
    // Text only: the card carries no field a routine card did not have.
    expect(Object.keys(cards[0]).sort()).toEqual(['actor', 'body', 'kind', 'refs', 'threadId', 'title', 'workspaceId']);
    expect(Object.keys(cards[0].refs ?? {}).sort()).toEqual(['botId', 'routineId']);
  });

  it('the owner\'s pause, change and delete take a waiting wake back as withdrawn, with no such card', () => {
    const r = rig();
    for (const take of ['pause', 'delete', 'change'] as const) {
      const id = r.make(`R ${take}`);
      expect(r.store.runNow(A, id)).toMatchObject({ ok: true });
      const waiting = r.queue.list({ botId: A, states: ['queued'] }).find((w) => w.reason.kind === 'routine' && w.reason.routineId === id);
      if (!waiting) throw new Error('no wake');
      if (take === 'pause') r.store.pause({ kind: 'owner' }, id, true);
      else if (take === 'delete') r.store.remove(A, id);
      else r.store.set({ botId: A, workspaceId: 'ws-1' }, { routineId: id, title: 'Changed', prompt: 'Other words.', schedule: { kind: 'interval', everyMs: HOUR } });
      const gone = r.queue.list({ botId: A }).find((w) => w.id === waiting.id);
      if (take !== 'change') expect(gone, take).toMatchObject({ state: 'dropped', dropped: { code: 'withdrawn' } });
    }
    clock += WAKE_LIMITS.FACT_TTL_MS + 1;
    r.queue.next(A);
    expect(r.notStarted()).toEqual([]);
  });

  it('a full queue posts a card for the routine run it turned away', () => {
    const r = rig();
    const id = r.make();
    for (let i = 0; i < WAKE_LIMITS.PER_BOT_QUEUE_CAP; i++) {
      r.queue.enqueue({ botId: A, workspaceId: 'ws-1', reason: { kind: 'schedule', scheduleId: `s-${i}` }, priority: 2 });
    }
    expect(r.store.runNow(A, id)).toMatchObject({ ok: false });
    const cards = r.notStarted();
    expect(cards).toHaveLength(1);
    expect(cards[0].body).toMatch(/queue was full/);
  });

  it('an owner message is never dropped: not past its time, and not by the cap', () => {
    const r = rig();
    for (let i = 0; i < WAKE_LIMITS.PER_BOT_QUEUE_CAP; i++) {
      r.queue.enqueue({ botId: A, workspaceId: 'ws-1', reason: { kind: 'schedule', scheduleId: `s-${i}` }, priority: 2 });
    }
    const human = r.queue.enqueue({ botId: A, workspaceId: 'ws-1', reason: { kind: 'human', text: 'Look at this.', source: 'desktop', clientMessageId: 'm-1' }, priority: 0, overCap: true });
    expect(human).not.toBeNull();
    clock += WAKE_LIMITS.FACT_TTL_MS * 3;
    expect(r.queue.next(A)?.id).toBe(human?.id);
    expect(r.notStarted()).toEqual([]);
  });

  it('a Run now turned away by a full queue does not hide the one-time routine\'s later "Routine missed"', () => {
    const r = rig();
    const once = r.store.set({ botId: A, workspaceId: 'ws-1' }, { title: 'Once', prompt: 'Do it once.', schedule: { kind: 'once', at: clock + HOUR } });
    if (!once.ok) throw new Error(once.message);
    for (let i = 0; i < WAKE_LIMITS.PER_BOT_QUEUE_CAP; i++) {
      r.queue.enqueue({ botId: A, workspaceId: 'ws-1', reason: { kind: 'schedule', scheduleId: `s-${i}` }, priority: 2 });
    }
    expect(r.store.runNow(A, once.routine.id)).toMatchObject({ ok: false });
    expect(r.notStarted()).toHaveLength(1);
    // Its slot passes long after: missed, and said so.
    clock += HOUR + ONCE_GRACE_MS + 1;
    r.store.tick();
    expect(r.cards.filter((c) => c.title === 'Routine missed: Once')).toHaveLength(1);
  });

  it('a wake whose routine is gone from the history still gets its card, in the wake\'s own thread', () => {
    const r = rig();
    r.queue.enqueue({ botId: A, workspaceId: 'ws-1', reason: { kind: 'routine', routineId: 'r-gone0000', dueAt: clock }, priority: 2, threadId: `dm:${A}` });
    clock += WAKE_LIMITS.FACT_TTL_MS + 1;
    r.queue.next(A);
    expect(r.notStarted()).toEqual([expect.objectContaining({ title: "Couldn't start: a routine", threadId: `dm:${A}`, refs: { routineId: 'r-gone0000', botId: A } })]);
  });

  it('a retried wake that expires says it could not run again, never that it did not start', () => {
    const r = rig();
    const id = r.make();
    expect(r.store.runNow(A, id)).toMatchObject({ ok: true });
    const w = r.queue.next(A);
    if (!w) throw new Error('no wake');
    r.queue.start(w.id);
    r.queue.retry(w.id);
    clock += WAKE_LIMITS.FACT_TTL_MS + 1;
    r.queue.next(A);
    const cards = r.cards.filter((c) => c.refs?.routineId === id && /^Couldn't/.test(c.title));
    expect(cards).toEqual([expect.objectContaining({ title: "Couldn't run again: Check PRs" })]);
    expect(cards[0].body).toMatch(/earlier try failed/);
  });
});
