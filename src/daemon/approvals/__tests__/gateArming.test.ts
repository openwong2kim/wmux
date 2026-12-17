// #3846 — the daemon's gate call in its order (daemon.hooks.signal): the gate
// holds the tool call only when shouldArmGate says somebody can answer it, and
// otherwise answers at once with no verdict (Claude Code's own permission
// flow). Fake timers drive the GateBroker deadline.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shouldArmGate, type GateArmingChecks } from '../gateArming';
import { DEFAULT_GATE_DEADLINE_MS, GateBroker, type GateVerdict } from '../GateBroker';

/** No verdict: the call follows the session's own permission flow. */
const NO_OPINION = 'no-opinion' as const;

function gateCall(broker: GateBroker, checks: GateArmingChecks): Promise<GateVerdict | typeof NO_OPINION> {
  if (!shouldArmGate(checks)) return Promise.resolve(NO_OPINION);
  return broker.awaitVerdict('gate-1', 'session-1');
}

/** Settled value now, or 'pending'. */
async function settledNow<T>(p: Promise<T>): Promise<T | 'pending'> {
  let out: T | 'pending' = 'pending';
  void p.then((v) => { out = v; });
  await vi.advanceTimersByTimeAsync(0);
  return out;
}

describe('the permission gate waits only for somebody who can answer it', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('nobody to answer: no verdict at once, and nothing waits', async () => {
    const broker = new GateBroker();
    const call = gateCall(broker, { answerable: () => true, hasAnswerer: () => false });
    expect(await settledNow(call)).toBe(NO_OPINION);
    expect(broker.pendingCount()).toBe(0);
  });

  it('no gate answerable at all (read-only server): no verdict at once, the answerer check not even asked', async () => {
    const hasAnswerer = vi.fn(() => true);
    expect(await settledNow(gateCall(new GateBroker(), { answerable: () => false, hasAnswerer }))).toBe(NO_OPINION);
    expect(hasAnswerer).not.toHaveBeenCalled();
  });

  it('somebody to answer: waits as before, and defers at the deadline', async () => {
    const broker = new GateBroker();
    const call = gateCall(broker, { answerable: () => true, hasAnswerer: () => true });
    expect(await settledNow(call)).toBe('pending');
    await vi.advanceTimersByTimeAsync(DEFAULT_GATE_DEADLINE_MS - 1);
    expect(await settledNow(call)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await call).toEqual({ decision: 'defer', reason: 'gate-timed-out' });
  });

  it('somebody to answer: an answer before the deadline is the verdict, as before', async () => {
    const broker = new GateBroker();
    const call = gateCall(broker, { answerable: () => true, hasAnswerer: () => true });
    await vi.advanceTimersByTimeAsync(5_000);
    broker.notifyResolved('gate-1', 'approve');
    expect(await call).toEqual({ decision: 'allow', reason: 'answered' });
  });

  it('a waiting call keeps waiting when the answerer leaves: asked once, at the start', async () => {
    const broker = new GateBroker();
    let present = true;
    const hasAnswerer = vi.fn(() => present);
    const call = gateCall(broker, { answerable: () => true, hasAnswerer });
    present = false;
    await vi.advanceTimersByTimeAsync(DEFAULT_GATE_DEADLINE_MS - 1);
    expect(await settledNow(call)).toBe('pending');
    expect(hasAnswerer).toHaveBeenCalledTimes(1);
    broker.notifyResolved('gate-1', 'deny');
    expect(await call).toEqual({ decision: 'deny', reason: 'answered' });
  });

  it('a check that throws: waits as before', async () => {
    const call = gateCall(new GateBroker(), { answerable: () => true, hasAnswerer: () => { throw new Error('roster unreadable'); } });
    expect(await settledNow(call)).toBe('pending');
    await vi.advanceTimersByTimeAsync(DEFAULT_GATE_DEADLINE_MS);
    expect(await call).toEqual({ decision: 'defer', reason: 'gate-timed-out' });
  });

  it('never an allow without an answer, whatever the checks say', async () => {
    for (const answerable of [true, false]) {
      for (const hasAnswerer of [() => true, () => false, () => { throw new Error('x'); }]) {
        const call = gateCall(new GateBroker(), { answerable: () => answerable, hasAnswerer });
        await vi.advanceTimersByTimeAsync(DEFAULT_GATE_DEADLINE_MS);
        const verdict = await call;
        expect(verdict === NO_OPINION || verdict.decision === 'defer').toBe(true);
      }
    }
  });
});
