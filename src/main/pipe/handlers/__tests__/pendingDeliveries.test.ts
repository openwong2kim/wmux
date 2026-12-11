// Stored local deliveries (pendingDeliveries.ts): each text once, bounded, typed
// oldest first one per pass, and dropped when their task ends, their pane
// goes, their agent changes or they expire.
import { describe, expect, it, vi } from 'vitest';
import type { GatedSubmitResult } from '../../../../shared/ptyMessageDelivery';
import {
  PENDING_DELIVERY_TTL_MS,
  PENDING_FIRST_RETRY_MS,
  PENDING_PER_PANE_CAP,
  PENDING_PER_TASK_CAP,
  PENDING_TASK_ROW_GRACE_MS,
  PENDING_TOTAL_CAP,
  PendingDeliveries,
  withdrawStoredDeliveries,
  type PendingDelivery,
  type PendingDeliveryDaemon,
  type PendingTaskState,
} from '../pendingDeliveries';
import type { HeldDeliveryIdentity, HeldDeliveryListEntry, HeldDeliveryListResult, HeldDeliveryRecord } from '../../../../shared/heldDelivery';
import { deliberateSleep } from '../../../../test-utils/waitFor';

function harness(opts: { result?: GatedSubmitResult; state?: PendingTaskState; submit?: (entry: PendingDelivery) => Promise<GatedSubmitResult>; held?: PendingDeliveryDaemon; t?: number } = {}) {
  let t = opts.t ?? 1_000_000;
  const typed: string[] = [];
  const logs: string[] = [];
  let timers = 0;
  const once: Array<{ fn: () => void; ms: number }> = [];
  const live = { result: opts.result ?? ({ ok: true } as GatedSubmitResult), state: ('state' in opts ? opts.state : 'open') as PendingTaskState };
  const reads: string[] = [];
  const queue = new PendingDeliveries({
    submit: async (entry) => {
      const result = opts.submit ? await opts.submit(entry) : live.result;
      if (result.ok) typed.push(entry.text);
      return result;
    },
    taskState: async (entry) => {
      reads.push(entry.ptyId);
      return live.state;
    },
    log: (line) => logs.push(line),
    now: () => t,
    setTimer: () => {
      timers++;
      return { cancel: () => { timers--; } };
    },
    setOnce: (fn, ms) => { once.push({ fn, ms }); },
    ...(opts.held ? { held: opts.held } : {}),
  });
  const entry = (taskId: string, ptyId = 'pty-1', text = `text ${taskId}`): PendingDelivery => ({
    taskId, ptyId, text, agent: 'claude', opts: { senderTaskIds: [taskId] }, agentName: 'Claude Code', incarnationId: 'inc-1', sessionStartAt: null, storedAt: t, reason: 'gate_unavailable',
  });
  return { queue, typed, logs, live, reads, entry, once, advance: (ms: number) => { t += ms; }, timers: () => timers };
}

describe('PendingDeliveries', () => {
  it('keeps the same text for the same task and pane once, and every other message in order', async () => {
    const h = harness();
    h.queue.store(h.entry('t1', 'pty-1', 'body'));
    h.queue.store(h.entry('t1', 'pty-1', 'body'));
    expect(h.queue.size).toBe(1);
    h.queue.store(h.entry('t1', 'pty-1', 'follow-up'));
    h.queue.store(h.entry('t1', 'pty-2', 'body'));
    expect(h.queue.size).toBe(3);
    expect(h.queue.heldFor('pty-1', 't1')?.text).toBe('body');
    await h.queue.retry('pty-1');
    await h.queue.retry('pty-1');
    expect(h.typed).toEqual(['body', 'follow-up']);
    expect(h.queue.size).toBe(1);
  });

  it('types a pane\'s entries oldest first, one per pass', async () => {
    const h = harness();
    for (const id of ['t1', 't2', 't3']) h.queue.store(h.entry(id));
    await Promise.all([h.queue.retry('pty-1'), h.queue.retry('pty-1')]);
    expect(h.typed).toEqual(['text t1']);
    await h.queue.sweep();
    await h.queue.sweep();
    expect(h.typed).toEqual(['text t1', 'text t2', 'text t3']);
  });

  it('a refused retry keeps the entry for the next pass', async () => {
    const h = harness({ result: { ok: false, reason: 'user_typing', detail: 'typing' } });
    h.queue.store(h.entry('t1'));
    await h.queue.retry('pty-1');
    expect(h.queue.size).toBe(1);
    h.live.result = { ok: true };
    await h.queue.retry('pty-1');
    expect(h.typed).toEqual(['text t1']);
  });

  it('past the per-pane or the total cap, a task with nothing of its own there is not stored', () => {
    const h = harness();
    for (let i = 0; i < PENDING_PER_PANE_CAP; i++) expect(h.queue.store(h.entry(`a${i}`, 'pty-a'))).toBe(true);
    expect(h.queue.store(h.entry('late', 'pty-a'))).toBe(false);
    expect(h.queue.size).toBe(PENDING_PER_PANE_CAP);
    expect(h.queue.heldFor('pty-a', 'a0')).toBeDefined();
    expect(h.logs.at(-1)).toContain('did not store task "late" for pane "pty-a"');
    // A task already there gives up its own oldest instead.
    expect(h.queue.store(h.entry('a3', 'pty-a', 'a3 again'))).toBe(true);
    expect(h.queue.heldFor('pty-a', 'a3')?.text).toBe('a3 again');
    expect(h.queue.size).toBe(PENDING_PER_PANE_CAP);
    const h2 = harness();
    for (let i = 0; i < PENDING_TOTAL_CAP; i++) h2.queue.store(h2.entry(`b${i}`, `pty-${i}`));
    expect(h2.queue.store(h2.entry('late', 'pty-new'))).toBe(false);
    expect(h2.queue.size).toBe(PENDING_TOTAL_CAP);
    expect(h2.queue.heldFor('pty-0', 'b0')).toBeDefined();
  });

  it('drops an entry past its expiry', async () => {
    const h = harness();
    h.queue.store(h.entry('t1'));
    h.advance(PENDING_DELIVERY_TTL_MS);
    await h.queue.retry('pty-1');
    expect(h.typed).toEqual([]);
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain(': expired;');
  });

  it('drops an entry whose task is listed as ended at once', async () => {
    const h = harness({ state: 'ended' });
    h.queue.store(h.entry('t1'));
    await h.queue.retry('pty-1');
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain(': task ended;');
  });

  it('drops an entry whose task never appeared, once the grace for a row still being written is over', async () => {
    const h = harness({ state: 'missing' });
    h.queue.store(h.entry('t1'));
    await h.queue.retry('pty-1');
    expect(h.queue.size).toBe(1);
    h.advance(PENDING_TASK_ROW_GRACE_MS);
    await h.queue.retry('pty-1');
    expect(h.typed).toEqual([]);
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain(': task ended;');
  });

  it('drops when the pane stays gone past the grace, and keeps when the task cannot be read', async () => {
    const unknown = harness({ state: null });
    unknown.queue.store(unknown.entry('t1'));
    await unknown.queue.retry('pty-1');
    expect(unknown.queue.size).toBe(1);
    const gone = harness({ state: 'pane gone' });
    gone.queue.store(gone.entry('t1'));
    // A window reload can read as ownerless for a moment.
    await gone.queue.retry('pty-1');
    expect(gone.queue.size).toBe(1);
    gone.live.state = 'open';
    gone.live.result = { ok: false, reason: 'gate_unavailable', detail: 'x' };
    await gone.queue.retry('pty-1');
    gone.live.state = 'pane gone';
    gone.advance(PENDING_TASK_ROW_GRACE_MS);
    await gone.queue.retry('pty-1');
    expect(gone.queue.size).toBe(1);
    gone.advance(PENDING_TASK_ROW_GRACE_MS);
    await gone.queue.retry('pty-1');
    expect(gone.queue.size).toBe(0);
    expect(gone.logs.at(-1)).toContain(': pane gone;');
  });

  it('the same text stored again takes the pane agent as it is now, keeping its place', () => {
    const h = harness();
    h.queue.store(h.entry('t1', 'pty-1', 'first'));
    h.queue.store(h.entry('t2', 'pty-1', 'second'));
    h.queue.store({ ...h.entry('t1', 'pty-1', 'first'), incarnationId: 'inc-2', sessionStartAt: 5 });
    const kept = h.queue.heldFor('pty-1', 't1');
    expect(kept).toMatchObject({ incarnationId: 'inc-2', sessionStartAt: 5 });
    expect(h.queue.size).toBe(2);
  });

  it('the same text stored again after its fresh-context step ran keeps the step from running again', () => {
    const h = harness();
    h.queue.store({ ...h.entry('t1'), opts: { newTask: true, taskId: 't1', keepContext: 'open_a2a_task' } });
    h.queue.store({ ...h.entry('t1'), opts: { taskId: 't1' } });
    expect(h.queue.heldFor('pty-1', 't1')?.opts).toEqual({ taskId: 't1' });
  });

  it('a pane gone past the grace drops all of its entries at once', async () => {
    const h = harness({ state: 'pane gone' });
    for (const id of ['t1', 't2', 't3']) h.queue.store(h.entry(id));
    await h.queue.retry('pty-1');
    h.advance(PENDING_TASK_ROW_GRACE_MS);
    await h.queue.retry('pty-1');
    expect(h.queue.size).toBe(0);
  });

  it('a withdrawn entry is no longer kept while its retry runs', async () => {
    let release: (r: GatedSubmitResult) => void = () => undefined;
    let keptDuring: boolean | undefined;
    const h = harness({
      submit: (entry) => new Promise((resolve) => {
        release = (r) => { keptDuring = h.queue.isKept(entry); resolve(r); };
      }),
    });
    h.queue.store(h.entry('t1'));
    const running = h.queue.retry('pty-1');
    await Promise.resolve();
    await Promise.resolve();
    withdrawStoredDeliveries('t1');
    release({ ok: false, reason: 'guard_refused', detail: 'withdrawn' });
    await running;
    expect(keptDuring).toBe(false);
    expect(h.queue.size).toBe(0);
  });

  it('the same text stored while it is being typed stays one entry, typed once', async () => {
    let release: (r: GatedSubmitResult) => void = () => undefined;
    const h = harness({ submit: () => new Promise((resolve) => { release = resolve; }) });
    h.queue.store(h.entry('t1'));
    const running = h.queue.retry('pty-1');
    await Promise.resolve();
    await Promise.resolve();
    h.queue.store(h.entry('t1'));
    release({ ok: true });
    await running;
    expect(h.typed).toEqual(['text t1']);
    expect(h.queue.size).toBe(0);
  });

  it('a kept new task whose conversation was already cleared is typed next time without clearing again', async () => {
    const seen: PendingDelivery['opts'][] = [];
    const results: GatedSubmitResult[] = [{ ok: false, reason: 'gate_unavailable', detail: 'x', freshContextApplied: true }, { ok: true }];
    const h = harness({ submit: async (entry) => { seen.push({ ...entry.opts }); return results.shift() as GatedSubmitResult; } });
    h.queue.store({ ...h.entry('t1'), opts: { newTask: true, taskId: 't1', keepContext: 'open_a2a_task', senderTaskIds: ['t1'] } });
    await h.queue.retry('pty-1');
    await h.queue.retry('pty-1');
    expect(seen[0]).toMatchObject({ newTask: true });
    expect(seen[1]).toEqual({ taskId: 't1', senderTaskIds: ['t1'] });
    expect(h.typed).toEqual(['text t1']);
  });

  it('past the per-task cap a task drops its own oldest, never another sender\'s', () => {
    const h = harness();
    h.queue.store(h.entry('other', 'pty-1', 'theirs'));
    for (let i = 0; i < PENDING_PER_PANE_CAP + 2; i++) h.queue.store(h.entry('burst', 'pty-1', `mine ${i}`));
    expect(h.queue.heldFor('pty-1', 'other')?.text).toBe('theirs');
    expect(h.queue.size).toBe(1 + PENDING_PER_TASK_CAP);
    expect(h.queue.heldFor('pty-1', 'burst')?.text).toBe(`mine ${PENDING_PER_PANE_CAP + 2 - PENDING_PER_TASK_CAP}`);
  });

  it('drops a pane\'s entries when its agent ends, and a task\'s when its send is withdrawn', () => {
    const h = harness();
    h.queue.store(h.entry('t1', 'pty-1'));
    h.queue.store(h.entry('t2', 'pty-2'));
    h.queue.dropPane('pty-1', 'agent changed');
    expect(h.queue.heldFor('pty-1', 't1')).toBeUndefined();
    expect(h.logs.at(-1)).toContain(': agent changed;');
    withdrawStoredDeliveries('t2');
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain(': withdrawn;');
  });

  it('drops when the gate finds another agent session in the pane', async () => {
    const h = harness({ result: { ok: false, reason: 'agent_changed', detail: 'changed' } });
    h.queue.store(h.entry('t1'));
    await h.queue.retry('pty-1');
    expect(h.typed).toEqual([]);
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain(': agent changed;');
  });

  it('reads the task state once per pane per pass, whatever the pane holds', async () => {
    const h = harness({ result: { ok: false, reason: 'gate_unavailable', detail: 'x' } });
    for (const id of ['t1', 't2', 't3']) h.queue.store(h.entry(id, 'pty-1'));
    h.queue.store(h.entry('t4', 'pty-2'));
    await h.queue.sweep();
    expect(h.reads.sort()).toEqual(['pty-1', 'pty-2']);
  });

  it('drops an entry whose refusal wrote into the pane or will not pass by waiting', async () => {
    for (const result of [
      { ok: false, reason: 'fresh_context_timeout', detail: 'x' },
      { ok: false, reason: 'user_typing', detail: 'x', pasted: true, cleared: true },
      { ok: false, reason: 'guard_refused', detail: 'x' },
      { ok: false, reason: 'write_failed', detail: 'x' },
    ] satisfies GatedSubmitResult[]) {
      const h = harness({ result });
      h.queue.store(h.entry('t1'));
      await h.queue.retry('pty-1');
      expect(h.queue.size).toBe(0);
      expect(h.logs.at(-1)).toContain(`: refused (${result.reason});`);
    }
  });

  it("an input box that is not a plain prompt (a draft, a mode) keeps the entry; a text the pane cannot take drops it", async () => {
    const waits = harness({ result: { ok: false, reason: 'input_mode', detail: 'x', composerNotPlain: true } });
    waits.queue.store(waits.entry('t1'));
    await waits.queue.retry('pty-1');
    expect(waits.queue.size).toBe(1);
    const never = harness({ result: { ok: false, reason: 'input_mode', detail: 'x' } });
    never.queue.store(never.entry('t1'));
    await never.queue.retry('pty-1');
    expect(never.queue.size).toBe(0);
    expect(never.logs.at(-1)).toContain(': refused (input_mode);');
  });

  it('a retry that typed or pasted after its entry was dropped says so in the log', async () => {
    for (const [result, said] of [
      [{ ok: true }, 'was typed into pane'],
      [{ ok: false, reason: 'user_typing', detail: 'x', pasted: true }, 'was pasted but not submitted (user_typing) into pane'],
    ] as Array<[GatedSubmitResult, string]>) {
      let release: (r: GatedSubmitResult) => void = () => undefined;
      const h = harness({ submit: () => new Promise((resolve) => { release = resolve; }) });
      h.queue.store(h.entry('t1'));
      const running = h.queue.retry('pty-1');
      await Promise.resolve();
      await Promise.resolve();
      withdrawStoredDeliveries('t1');
      release(result);
      await running;
      expect(h.logs.at(-1)).toContain(said);
      expect(h.logs.at(-1)).toMatch(/after it was dropped$/);
    }
    // Nothing written: nothing more to say than the drop.
    let release: (r: GatedSubmitResult) => void = () => undefined;
    const quiet = harness({ submit: () => new Promise((resolve) => { release = resolve; }) });
    quiet.queue.store(quiet.entry('t1'));
    const running = quiet.queue.retry('pty-1');
    await Promise.resolve();
    await Promise.resolve();
    withdrawStoredDeliveries('t1');
    release({ ok: false, reason: 'guard_refused', detail: 'withdrawn' });
    await running;
    expect(quiet.logs.at(-1)).toContain('dropped stored task');
  });

  it('a text left in the composer is not typed again', async () => {
    const h = harness({ result: { ok: false, reason: 'approval_pending', detail: 'x', pasted: true } });
    h.queue.store(h.entry('t1'));
    await h.queue.retry('pty-1');
    expect(h.queue.size).toBe(0);
  });

  it('tries each newly stored delivery once early, and not one already typed or stored again', async () => {
    const h = harness();
    h.queue.store(h.entry('t1'));
    h.queue.store(h.entry('t1'));
    expect(h.once.map((o) => o.ms)).toEqual([PENDING_FIRST_RETRY_MS]);
    h.once[0].fn();
    await vi.waitFor(() => expect(h.typed).toEqual(['text t1']), { timeout: 5_000 });
    // Typed by then: a later early try for it does nothing.
    h.queue.store(h.entry('t2'));
    await h.queue.sweep();
    expect(h.typed).toEqual(['text t1', 'text t2']);
    const reads = h.reads.length;
    h.once[1].fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.reads.length).toBe(reads);
  });

  it('an early try that comes while another retry runs on the pane runs after it once that entry is gone, not after a refusal about the pane', async () => {
    /** Each submit waits for its answer, handed in by the test. */
    const answers: Array<(r: GatedSubmitResult) => void> = [];
    const gate = () => new Promise<GatedSubmitResult>((resolve) => { answers.push(resolve); });
    const h = harness({ submit: gate });
    h.queue.store(h.entry('t1'));
    h.queue.store(h.entry('t2'));
    h.once[0].fn();
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 5_000 });
    // t2's early try while t1 is being typed: kept, and run once t1 is typed.
    h.once[1].fn();
    answers[0]({ ok: true });
    await vi.waitFor(() => expect(answers).toHaveLength(2), { timeout: 5_000 });
    answers[1]({ ok: true });
    await vi.waitFor(() => expect(h.typed).toEqual(['text t1', 'text t2']), { timeout: 5_000 });
    expect(h.logs.filter((l) => l.endsWith('(trigger: +5s)'))).toHaveLength(2);

    // Refused: the waiting early try is not run.
    const refused: Array<(r: GatedSubmitResult) => void> = [];
    const r = harness({ submit: () => new Promise<GatedSubmitResult>((resolve) => { refused.push(resolve); }) });
    r.queue.store(r.entry('t1'));
    r.queue.store(r.entry('t2'));
    r.once[0].fn();
    await vi.waitFor(() => expect(refused).toHaveLength(1), { timeout: 5_000 });
    r.once[1].fn();
    refused[0]({ ok: false, reason: 'gate_unavailable', detail: 'x' });
    await deliberateSleep(50, 'a negative check: no second try runs after the refusal');
    expect(refused).toHaveLength(1);
    expect(r.typed).toEqual([]);
    // t2 stays stored: the sweep still reaches it once t1 is gone.
    expect(r.queue.heldFor('pty-1', 't2')).toBeDefined();

    // Entry 1 dropped for a reason of its own (a text the pane cannot take):
    // entry 2's waiting early try still runs.
    const own: Array<(r: GatedSubmitResult) => void> = [];
    const o = harness({ submit: () => new Promise<GatedSubmitResult>((resolve) => { own.push(resolve); }) });
    o.queue.store(o.entry('t1'));
    o.queue.store(o.entry('t2'));
    o.once[0].fn();
    await vi.waitFor(() => expect(own).toHaveLength(1), { timeout: 5_000 });
    o.once[1].fn();
    own[0]({ ok: false, reason: 'write_failed', detail: 'x' });
    await vi.waitFor(() => expect(own).toHaveLength(2), { timeout: 5_000 });
    own[1]({ ok: true });
    await vi.waitFor(() => expect(o.typed).toEqual(['text t2']), { timeout: 5_000 });
  });

  it('runs its sweep timer only while entries are kept', async () => {
    const h = harness();
    expect(h.timers()).toBe(0);
    h.queue.store(h.entry('t1'));
    h.queue.store(h.entry('t2'));
    expect(h.timers()).toBe(1);
    await h.queue.sweep();
    await h.queue.sweep();
    expect(h.timers()).toBe(0);
  });
});

/** The daemon's copy, in memory: what survives an app restart (a new queue). */
function fakeDaemon() {
  const copies = new Map<string, HeldDeliveryRecord & { attemptedAt?: number }>();
  const calls: string[] = [];
  const d = {
    copies,
    calls,
    identity: 'same' as HeldDeliveryIdentity,
    /** `unknown-method`: an older daemon; `timeout`: a put that never answers in time (but was kept). */
    mode: 'ok' as 'ok' | 'unknown-method' | 'timeout' | 'refuse',
    failRemove: false,
    failList: 0,
    api: {
      put: async (rec) => {
        calls.push(`put ${rec.id}`);
        if (d.mode === 'unknown-method') return { ok: false, reason: 'unavailable' };
        if (d.mode === 'refuse') return { ok: false, reason: 'identity-unknown' };
        copies.set(rec.id, { ...rec, ...(copies.get(rec.id)?.attemptedAt !== undefined ? { attemptedAt: copies.get(rec.id)?.attemptedAt } : {}) });
        if (d.mode === 'timeout') throw new Error('timeout');
        return { ok: true };
      },
      attempt: async (id) => {
        calls.push(`attempt ${id}`);
        const c = copies.get(id);
        if (!c) return { ok: false, reason: 'unknown-id' };
        c.attemptedAt = 1;
        return { ok: true };
      },
      settle: async (id) => {
        calls.push(`settle ${id}`);
        const c = copies.get(id);
        if (!c) return { ok: false, reason: 'unknown-id' };
        delete c.attemptedAt;
        return { ok: true };
      },
      remove: async (id) => {
        calls.push(`remove ${id}`);
        if (d.failRemove) throw new Error('timeout');
        copies.delete(id);
      },
      list: async (): Promise<HeldDeliveryListResult> => {
        if (d.failList > 0) {
          d.failList--;
          throw new Error('timeout');
        }
        return d.listNow();
      },
    } satisfies PendingDeliveryDaemon,
    listNow: (): HeldDeliveryListResult => ({ ok: true as const, entries: [...copies.values()].map((c): HeldDeliveryListEntry => ({ ...c, identity: d.identity })) }),
  };
  return d;
}

/** Let the daemon calls a store or a typed entry starts settle. */
const settle = () => deliberateSleep(0, 'the daemon calls run after the awaited step, as fire-and-forget promises');

describe('PendingDeliveries with the daemon\'s copy', () => {
  it('a delivery held before an app restart is taken back and typed exactly once', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    await settle();
    expect(d.copies.size).toBe(1);
    // The app restarts: a new queue, the same daemon.
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    expect(after.queue.size).toBe(1);
    expect(after.once.map((o) => o.ms)).toEqual([PENDING_FIRST_RETRY_MS]);
    await after.queue.retry('pty-1');
    await after.queue.retry('pty-1');
    await settle();
    expect(after.typed).toEqual(['text t1']);
    expect(d.copies.size).toBe(0);
    const id = [...d.calls][0].split(' ')[1];
    expect(d.calls).toEqual([`put ${id}`, `attempt ${id}`, `remove ${id}`]);
  });

  it('a delivery whose paste had started when the app stopped is never typed again', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api, submit: () => new Promise<GatedSubmitResult>(() => undefined) });
    before.queue.store(before.entry('t1'));
    void before.queue.retry('pty-1');
    await vi.waitFor(() => expect([...d.copies.values()][0]?.attemptedAt).toBeDefined(), { timeout: 5_000 });
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    await settle();
    expect(after.queue.size).toBe(0);
    expect(d.copies.size).toBe(0);
    expect(after.logs.at(-1)).toContain('it was being typed when the app stopped and was never confirmed; not typed');
  });

  it('a refusal that wrote nothing clears the paste mark, so the delivery comes back after a restart', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api, result: { ok: false, reason: 'user_typing', detail: 'typing' } });
    before.queue.store(before.entry('t1'));
    await before.queue.retry('pty-1');
    await settle();
    expect([...d.copies.values()][0].attemptedAt).toBeUndefined();
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    expect(after.queue.size).toBe(1);
  });

  it('drops what expired while the app was closed', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    await settle();
    const after = harness({ held: d.api, t: 1_000_000 + PENDING_DELIVERY_TTL_MS });
    await after.queue.restoreFromDaemon();
    await settle();
    expect(after.queue.size).toBe(0);
    expect(d.copies.size).toBe(0);
  });

  it.each(['changed', 'gone', 'unknown'] as const)('drops a copy whose pane agent reads %s, never typing it', async (identity) => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    await settle();
    d.identity = identity;
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    await after.queue.sweep();
    await settle();
    expect(after.typed).toEqual([]);
    expect(d.copies.size).toBe(0);
    expect(after.logs.at(-1)).toContain(`(${identity}); not typed`);
  });

  it('a taken-back delivery whose pane stays gone past the grace, or whose task ended, is dropped with its copy', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    before.queue.store(before.entry('t2', 'pty-2'));
    await settle();
    const after = harness({ held: d.api, state: 'pane gone' });
    await after.queue.restoreFromDaemon();
    await after.queue.retry('pty-1');
    after.advance(PENDING_TASK_ROW_GRACE_MS);
    await after.queue.retry('pty-1');
    after.live.state = 'ended';
    await after.queue.retry('pty-2');
    await settle();
    expect(after.typed).toEqual([]);
    expect(after.queue.size).toBe(0);
    expect(d.copies.size).toBe(0);
  });

  it('a copy given up past the cap leaves the daemon too', async () => {
    const d = fakeDaemon();
    const h = harness({ held: d.api });
    for (let i = 0; i <= PENDING_PER_TASK_CAP; i++) h.queue.store(h.entry('t1', 'pty-1', `text ${i}`));
    await settle();
    expect(h.queue.size).toBe(PENDING_PER_TASK_CAP);
    expect(d.copies.size).toBe(PENDING_PER_TASK_CAP);
  });

  it('with a daemon that predates the copies, a delivery is kept in memory only, typed with no mark', async () => {
    const d = fakeDaemon();
    d.mode = 'unknown-method';
    const h = harness({ held: d.api });
    h.queue.store(h.entry('t1'));
    await settle();
    expect(h.logs.at(-1)).toContain('in memory only (unavailable): an app restart loses it');
    await h.queue.retry('pty-1');
    await settle();
    expect(h.typed).toEqual(['text t1']);
    expect(d.calls.filter((c) => !c.startsWith('put'))).toEqual([]);
  });

  it('a put with no answer still marks each paste first', async () => {
    const d = fakeDaemon();
    d.mode = 'timeout';
    const h = harness({ held: d.api });
    h.queue.store(h.entry('t1'));
    await h.queue.retry('pty-1');
    await settle();
    expect(h.typed).toEqual(['text t1']);
    expect(d.calls.map((c) => c.split(' ')[0])).toEqual(['put', 'attempt', 'remove']);
  });

  it('a reconnect takes nothing back: copies this app no longer keeps are removed, entries the daemon lost are dropped', async () => {
    const d = fakeDaemon();
    const h = harness({ held: d.api });
    await h.queue.restoreFromDaemon();
    h.queue.store(h.entry('t1'));
    await settle();
    // A copy this app never kept (its remove was lost).
    d.copies.set('stray', { ...h.entry('t9'), id: 'stray' } as HeldDeliveryRecord);
    await h.queue.restoreFromDaemon();
    await settle();
    expect(d.copies.has('stray')).toBe(false);
    expect(h.queue.size).toBe(1);
    // The daemon was started again: its copies are gone.
    d.copies.clear();
    await h.queue.restoreFromDaemon();
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain('no longer kept by the daemon');
  });

  it('a copy the daemon refused to take again, whose remove was lost, is still marked before its paste and never typed after a restart', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    await settle();
    d.mode = 'refuse';
    d.failRemove = true;
    before.queue.store(before.entry('t1'));
    await settle();
    await before.queue.retry('pty-1');
    await settle();
    expect(before.typed).toEqual(['text t1']);
    expect(d.calls.map((c) => c.split(' ')[0])).toEqual(['put', 'put', 'remove', 'attempt', 'remove']);
    d.failRemove = false;
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    await after.queue.sweep();
    expect(after.typed).toEqual([]);
    expect(after.queue.size).toBe(0);
  });

  it('a first read that fails is tried again until one answers', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    await settle();
    d.failList = 1;
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    expect(after.queue.size).toBe(0);
    expect(after.once).toHaveLength(1);
    after.once[0].fn();
    await vi.waitFor(() => expect(after.queue.size).toBe(1), { timeout: 5_000 });
  });
});
