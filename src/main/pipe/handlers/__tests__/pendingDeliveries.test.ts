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
  PENDING_TAKEN_BACK_MAX,
  PENDING_TASK_ROW_GRACE_MS,
  PENDING_TOTAL_CAP,
  PendingDeliveries,
  withdrawStoredDeliveries,
  type PendingDelivery,
  type PendingDeliveryDaemon,
  type PendingDeliveryDeps,
  type PendingTaskState,
} from '../pendingDeliveries';
import type { HeldDeliveryIdentity, HeldDeliveryListEntry, HeldDeliveryListResult, HeldDeliveryRecord } from '../../../../shared/heldDelivery';
import { deliberateSleep } from '../../../../test-utils/waitFor';

function harness(opts: { result?: GatedSubmitResult; state?: PendingTaskState; submit?: (entry: PendingDelivery) => Promise<GatedSubmitResult>; held?: PendingDeliveryDaemon; t?: number; taskFacts?: PendingDeliveryDeps['taskFacts'] } = {}) {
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
    ...(opts.taskFacts ? { taskFacts: opts.taskFacts } : {}),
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

  it('a text the daemon took back whole is kept and typed later', async () => {
    const h = harness({ result: { ok: false, reason: 'input_mode', detail: 'x', pasted: true, cleared: true, takenBack: true, freshContextApplied: true } });
    const e = h.entry('t1');
    e.opts = { newTask: true, taskId: 't1' };
    h.queue.store(e);
    await h.queue.retry('pty-1');
    expect(h.queue.size).toBe(1);
    expect(h.logs.at(-1)).toContain(`taken back (input_mode; 1 of ${PENDING_TAKEN_BACK_MAX}); typed again later`);
    // Its fresh-context step ran already.
    expect(e.opts.newTask).toBeUndefined();
    h.live.result = { ok: true };
    await h.queue.retry('pty-1', 'stop');
    expect(h.typed).toEqual(['text t1']);
    expect(h.queue.size).toBe(0);
  });

  it('a pane that refuses every Enter gets a text a few times, not all day; a try that pasted nothing does not count', async () => {
    const takenBack: GatedSubmitResult = { ok: false, reason: 'input_mode', detail: 'x', pasted: true, cleared: true, takenBack: true };
    let pastes = 0;
    const h = harness({ submit: async () => h.live.result });
    h.live.result = takenBack;
    const submitted = async (): Promise<void> => { if (h.queue.size > 0 && h.live.result === takenBack) pastes++; await h.queue.retry('pty-1', 'sweep'); };
    h.queue.store(h.entry('t1'));
    await submitted();
    await submitted();
    h.live.result = { ok: false, reason: 'gate_unavailable', detail: 'x' };
    for (let i = 0; i < 10; i++) await submitted();
    expect(h.queue.size).toBe(1);
    h.live.result = takenBack;
    // The same text sent again meanwhile does not start the count over.
    h.queue.store(h.entry('t1'));
    for (let i = 0; i < 10; i++) await submitted();
    expect(pastes).toBe(PENDING_TAKEN_BACK_MAX);
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain(`: refused (input_mode, pasted and taken back ${PENDING_TAKEN_BACK_MAX} times);`);
  });

  it('says whether a text would be typed again: room to store it, and a last try is not', async () => {
    const h = harness({ result: { ok: false, reason: 'gate_unavailable', detail: 'x', pasted: true, cleared: true, takenBack: true } });
    const e = h.entry('t0');
    h.queue.store(e);
    for (let i = 1; i < PENDING_PER_PANE_CAP; i++) h.queue.store(h.entry(`t${i}`));
    // Full: another task has no place, one already there gives up its oldest, the same text keeps its own.
    expect(h.queue.hasRoom('pty-1', 'new', 'x')).toBe(false);
    expect(h.queue.hasRoom('pty-1', 't0', 'x')).toBe(true);
    expect(h.queue.hasRoom('pty-1', 't0', e.text)).toBe(true);
    expect(h.queue.hasRoom('pty-2', 'new', 'x')).toBe(true);
    for (let i = 1; i < PENDING_TAKEN_BACK_MAX; i++) {
      expect(h.queue.mayTypeAgain(e)).toBe(true);
      await h.queue.retry('pty-1');
    }
    expect(h.queue.isKept(e)).toBe(true);
    expect(h.queue.mayTypeAgain(e)).toBe(false);
  });

  it('never twice: a person typing, another agent or the delivery\'s own check ends it, taken back or not; so does one Ctrl+U without proof', async () => {
    for (const result of [
      { ok: false, reason: 'user_typing', detail: 'x', pasted: true, cleared: true, takenBack: true },
      { ok: false, reason: 'agent_changed', detail: 'x', pasted: true, cleared: true, takenBack: true },
      { ok: false, reason: 'guard_refused', detail: 'x', pasted: true, cleared: true, takenBack: true },
      { ok: false, reason: 'input_mode', detail: 'x', pasted: true, cleared: true, composerNotPlain: true },
      { ok: false, reason: 'input_mode', detail: 'x', pasted: true, cleared: false, composerNotPlain: true },
    ] satisfies GatedSubmitResult[]) {
      const h = harness({ result });
      h.queue.store(h.entry('t1'));
      await h.queue.retry('pty-1');
      expect(h.queue.size, JSON.stringify(result)).toBe(0);
    }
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
interface FakeDaemon {
  copies: Map<string, HeldDeliveryRecord & { attemptedAt?: number; seq: number }>;
  calls: string[];
  identity: HeldDeliveryIdentity;
  mode: 'ok' | 'unknown-method' | 'timeout' | 'refuse';
  failRemove: boolean;
  hangRemove: boolean;
  /** The next remove never answers; later ones do. */
  hangNextRemove: boolean;
  /** An attempt that marks the copy but whose answer never comes back. */
  attemptTimesOut: boolean;
  failList: number;
  failPageAfter: number | undefined;
  pageSize: number;
  attemptChanged: boolean;
  failSettle: boolean;
  evictNext: string[];
  listGate: Promise<void> | undefined;
  lists: number;
  settles: Array<{ id: string; opts: unknown }>;
  api: PendingDeliveryDaemon;
}

function fakeDaemon(): FakeDaemon {
  const copies = new Map<string, HeldDeliveryRecord & { attemptedAt?: number; seq: number }>();
  const calls: string[] = [];
  let seq = 0;
  const d: FakeDaemon = {
    copies,
    calls,
    identity: 'same' as HeldDeliveryIdentity,
    /** `unknown-method`: an older daemon; `timeout`: a put that never answers in time (but was kept). */
    mode: 'ok' as 'ok' | 'unknown-method' | 'timeout' | 'refuse',
    failRemove: false,
    /** A remove that never answers (still in flight). */
    hangRemove: false,
    hangNextRemove: false,
    attemptTimesOut: false,
    failList: 0,
    /** Fail the list's page with this cursor. */
    failPageAfter: undefined as number | undefined,
    pageSize: Infinity,
    attemptChanged: false,
    failSettle: false,
    /** Ids the next put reports as given up for room. */
    evictNext: [] as string[],
    /** Awaited by each list call. */
    listGate: undefined as Promise<void> | undefined,
    lists: 0,
    settles: [] as Array<{ id: string; opts: unknown }>,
    api: {
      put: async (rec, attemptedAt) => {
        calls.push(`put ${rec.id}`);
        if (d.mode === 'unknown-method') return { ok: false, reason: 'unavailable' };
        if (d.mode === 'refuse') return { ok: false, reason: 'identity-unknown' };
        const prior = copies.get(rec.id);
        const mark = prior?.attemptedAt ?? attemptedAt;
        copies.set(rec.id, { ...rec, seq: prior?.seq ?? ++seq, ...(mark !== undefined ? { attemptedAt: mark } : {}) });
        if (d.mode === 'timeout') throw new Error('timeout');
        const evicted: string[] = d.evictNext;
        d.evictNext = [];
        for (const id of evicted) copies.delete(id);
        return evicted.length > 0 ? { ok: true, evicted } : { ok: true };
      },
      attempt: async (id) => {
        calls.push(`attempt ${id}`);
        const c = copies.get(id);
        if (!c) return { ok: false, reason: 'unknown-id' };
        if (d.attemptChanged) {
          copies.delete(id);
          return { ok: false, reason: 'agent-changed' };
        }
        c.attemptedAt = 1;
        if (d.attemptTimesOut) throw new Error('timeout');
        return { ok: true };
      },
      settle: async (id, _reason, opts) => {
        calls.push(`settle ${id}`);
        d.settles.push({ id, opts });
        if (d.failSettle) return { ok: false, reason: 'unavailable' };
        const c = copies.get(id);
        if (!c) return { ok: false, reason: 'unknown-id' };
        delete c.attemptedAt;
        return { ok: true };
      },
      remove: async (id) => {
        calls.push(`remove ${id}`);
        if (d.hangRemove) return new Promise<void>(() => undefined);
        if (d.hangNextRemove) {
          d.hangNextRemove = false;
          return new Promise<void>(() => undefined);
        }
        if (d.failRemove) throw new Error('timeout');
        copies.delete(id);
      },
      list: async (cursor?: number): Promise<HeldDeliveryListResult> => {
        d.lists++;
        await d.listGate;
        if (d.failList > 0) {
          d.failList--;
          throw new Error('timeout');
        }
        if (d.failPageAfter !== undefined && (cursor ?? 0) === d.failPageAfter) throw new Error('timeout');
        const after = [...copies.values()].filter((c) => c.seq > (cursor ?? 0)).sort((a, b) => a.seq - b.seq);
        const page = after.slice(0, d.pageSize);
        const more = after.length > page.length;
        return {
          ok: true as const,
          entries: page.map(({ seq: _seq, ...c }): HeldDeliveryListEntry => ({ ...c, identity: d.identity })),
          ...(more ? { next: page[page.length - 1].seq } : {}),
        };
      },
    } satisfies PendingDeliveryDaemon,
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

  it('a text in the input box keeps its paste mark, so an app restart drops it', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store({ ...before.entry('t1'), inBox: 'id-a', pasting: 1 });
    await settle();
    // Two tries while it is still there change nothing.
    await before.queue.retry('pty-1');
    await before.queue.retry('pty-1', 'queued');
    await settle();
    expect([...d.copies.values()][0]?.attemptedAt).toBeDefined();
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    await after.queue.retry('pty-1');
    expect(after.typed).toEqual([]);
    expect(d.copies.size).toBe(0);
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

  it('a text taken back whole clears the paste mark, so it comes back after a restart', async () => {
    const d = fakeDaemon();
    const first = harness({ held: d.api, result: { ok: false, reason: 'input_mode', detail: 'x', pasted: true, cleared: true, takenBack: true } });
    first.queue.store(first.entry('t1'));
    await settle();
    await first.queue.retry('pty-1');
    await settle();
    const second = harness({ held: d.api });
    await second.queue.restoreFromDaemon();
    await second.queue.retry('pty-1');
    expect(second.typed).toEqual(['text t1']);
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
    d.copies.set('stray', { ...h.entry('t9'), id: 'stray', seq: 999 } as HeldDeliveryRecord & { seq: number });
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

  it('a put while its paste runs carries the paste mark, so a copy the daemon had given up is not retyped after a restart', async () => {
    const d = fakeDaemon();
    let release: (r: GatedSubmitResult) => void = () => undefined;
    const before = harness({ held: d.api, submit: () => new Promise<GatedSubmitResult>((r) => { release = r; }) });
    before.queue.store(before.entry('t1'));
    await settle();
    d.copies.clear();
    const running = before.queue.retry('pty-1');
    await vi.waitFor(() => expect(d.calls.some((c) => c.startsWith('attempt'))).toBe(true), { timeout: 5_000 });
    // The store-behind path stores the same text again while it is being typed.
    before.queue.store(before.entry('t1'));
    await settle();
    expect([...d.copies.values()][0]?.attemptedAt).toBeDefined();
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    await after.queue.sweep();
    expect(after.typed).toEqual([]);
    release({ ok: true });
    await running;
  });

  it('marking a paste waits for every put queued for the entry', async () => {
    const d = fakeDaemon();
    let releasePut: () => void = () => undefined;
    const slowPut = d.api.put;
    const order: string[] = [];
    const h = harness({
      held: {
        ...d.api,
        put: async (rec, at) => {
          order.push('put');
          if (order.length === 2) await new Promise<void>((r) => { releasePut = r; });
          return slowPut(rec, at);
        },
        attempt: async (id) => { order.push('attempt'); return d.api.attempt(id); },
      },
    });
    h.queue.store(h.entry('t1'));
    h.queue.store(h.entry('t1'));
    const running = h.queue.retry('pty-1');
    await settle();
    expect(order).toEqual(['put', 'put']);
    releasePut();
    await running;
    expect(order).toEqual(['put', 'put', 'attempt']);
  });

  it('the first restore never takes back a copy this app made, even while its remove is still on its way', async () => {
    const d = fakeDaemon();
    const h = harness({ held: d.api });
    h.queue.store(h.entry('t1'));
    await settle();
    d.hangNextRemove = true;
    withdrawStoredDeliveries('t1');
    // The withdraw's remove is out and never answers: the copy is still in the daemon.
    await vi.waitFor(() => expect(d.calls.filter((c) => c.startsWith('remove'))).toHaveLength(1), { timeout: 5_000 });
    expect(d.copies.size).toBe(1);
    await h.queue.restoreFromDaemon();
    await settle();
    expect(h.queue.size).toBe(0);
    expect(d.copies.size).toBe(0);
  });

  it('a copy whose pane agent changed when its paste is marked is dropped, never typed', async () => {
    const d = fakeDaemon();
    const h = harness({ held: d.api });
    h.queue.store(h.entry('t1'));
    await settle();
    d.attemptChanged = true;
    await h.queue.retry('pty-1');
    expect(h.typed).toEqual([]);
    expect(h.queue.size).toBe(0);
    expect(h.logs.at(-1)).toContain('agent changed');
  });

  it('a restore takes back no more than the caps allow and removes the copies that do not fit', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    for (let i = 0; i < PENDING_PER_TASK_CAP; i++) before.queue.store(before.entry('t1', 'pty-1', `text ${i}`));
    await settle();
    // One more copy of the same task and pane than the cap, from a store the daemon kept.
    d.copies.set('extra', { ...before.entry('t1', 'pty-1', 'text extra'), id: 'extra', seq: 99 } as HeldDeliveryRecord & { seq: number });
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    await settle();
    expect(after.queue.size).toBe(PENDING_PER_TASK_CAP);
    expect(d.copies.size).toBe(PENDING_PER_TASK_CAP);
  });

  it('reads every page by its cursor, and drops nothing as not listed when a page fails', async () => {
    const d = fakeDaemon();
    d.pageSize = 1;
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    before.queue.store(before.entry('t2'));
    await settle();
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    expect(after.queue.size).toBe(2);
    d.failPageAfter = 1;
    await after.queue.restoreFromDaemon();
    expect(after.queue.size).toBe(2);
  });

  it('a connect while a restore runs reads again after it', async () => {
    const d = fakeDaemon();
    let open: () => void = () => undefined;
    d.listGate = new Promise<void>((r) => { open = r; });
    const h = harness({ held: d.api });
    const first = h.queue.restoreFromDaemon();
    await settle();
    const second = h.queue.restoreFromDaemon();
    open();
    await Promise.all([first, second]);
    expect(d.lists).toBe(2);
  });

  it('a settle that does not land is logged and sent again on the next connect, with the options the daemon keeps', async () => {
    const d = fakeDaemon();
    d.failSettle = true;
    const h = harness({ held: d.api, result: { ok: false, reason: 'user_typing', detail: 'typing' } });
    h.queue.store({ ...h.entry('t1'), opts: { senderTaskIds: ['t1'], waitQuiet: true, expectAgent: 'x' } });
    await h.queue.retry('pty-1');
    await settle();
    expect(h.logs.some((l) => l.includes('could not clear the paste mark'))).toBe(true);
    expect(d.settles[0].opts).toEqual({ senderTaskIds: ['t1'] });
    d.failSettle = false;
    await h.queue.restoreFromDaemon();
    await settle();
    expect(d.settles).toHaveLength(2);
    expect([...d.copies.values()][0].attemptedAt).toBeUndefined();
  });

  it('a remove the daemon refuses is logged and sent again on the next connect', async () => {
    const d = fakeDaemon();
    const h = harness({ held: d.api });
    h.queue.store(h.entry('t1'));
    await settle();
    d.failRemove = true;
    withdrawStoredDeliveries('t1');
    await settle();
    expect(h.logs.some((l) => l.includes('removed on the next connect'))).toBe(true);
    d.failRemove = false;
    await h.queue.restoreFromDaemon();
    expect(d.copies.size).toBe(0);
  });

  it('an entry whose copy the daemon gave up for room stays, in memory only, and is not dropped on a reconnect', async () => {
    const d = fakeDaemon();
    const h = harness({ held: d.api });
    await h.queue.restoreFromDaemon();
    h.queue.store(h.entry('t1'));
    await settle();
    const firstId = [...d.copies.keys()][0];
    d.evictNext = [firstId];
    h.queue.store(h.entry('t2'));
    await settle();
    expect(h.logs.some((l) => l.includes('gave up its copy'))).toBe(true);
    await h.queue.restoreFromDaemon();
    expect(h.queue.size).toBe(2);
  });

  it('keeps the sender pane and receiver name read from the task row across an app restart, for the held chips', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api, taskFacts: async () => ({ fromPaneId: 'pane-sender', toName: 'B.worker' }) });
    before.queue.store(before.entry('t1'));
    await settle();
    expect(before.queue.counts()).toEqual([{ ptyId: 'pty-1', taskId: 't1', count: 1, fromPaneId: 'pane-sender', toName: 'B.worker' }]);
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    expect(after.queue.counts()).toEqual([{ ptyId: 'pty-1', taskId: 't1', count: 1, fromPaneId: 'pane-sender', toName: 'B.worker' }]);
  });

  it('a restore applies the caps in age order, keeping the newest messages of a task as store() does', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    for (let i = 0; i < PENDING_PER_TASK_CAP; i++) {
      before.queue.store(before.entry('t1', 'pty-1', `old ${i}`));
      before.advance(1_000);
    }
    await settle();
    const after = harness({ held: d.api, t: 1_000_000 + 10_000 });
    // A newer message of the task is stored before the first restore reads the older ones.
    after.queue.store(after.entry('t1', 'pty-1', 'newest'));
    await settle();
    await after.queue.restoreFromDaemon();
    await settle();
    expect(after.queue.size).toBe(PENDING_PER_TASK_CAP);
    for (let i = 0; i < PENDING_PER_TASK_CAP; i++) {
      // eslint-disable-next-line no-await-in-loop -- one paste per pass, in order
      await after.queue.retry('pty-1');
    }
    expect(after.typed).toEqual(['old 1', 'old 2', 'old 3', 'newest']);
    expect([...d.copies.values()].some((c) => c.text === 'old 0')).toBe(false);
  });

  it('an attempt whose answer never came is cleared again, since nothing was pasted, and the message survives a restart', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1'));
    await settle();
    d.attemptTimesOut = true;
    await before.queue.retry('pty-1');
    await settle();
    expect(before.typed).toEqual([]);
    expect([...d.copies.values()][0].attemptedAt).toBeUndefined();
    d.attemptTimesOut = false;
    const after = harness({ held: d.api });
    await after.queue.restoreFromDaemon();
    await after.queue.retry('pty-1');
    expect(after.typed).toEqual(['text t1']);
  });

  it('while the first restore is out, a newer message of a task waits, and the older one read back is typed first', async () => {
    const d = fakeDaemon();
    const before = harness({ held: d.api });
    before.queue.store(before.entry('t1', 'pty-1', 'older'));
    await settle();
    let open: () => void = () => undefined;
    d.listGate = new Promise<void>((r) => { open = r; });
    const after = harness({ held: d.api, t: 1_000_000 + 1_000 });
    const restoring = after.queue.restoreFromDaemon();
    expect(await after.queue.restoreSettled(0)).toBe(false);
    after.queue.store(after.entry('t1', 'pty-1', 'newer'));
    open();
    await restoring;
    expect(await after.queue.restoreSettled(0)).toBe(true);
    await after.queue.retry('pty-1');
    await after.queue.retry('pty-1');
    expect(after.typed).toEqual(['older', 'newer']);
  });
});
