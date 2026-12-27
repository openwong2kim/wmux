import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitSlots } from '../gitSlots';

/** A git run that ends when told to. */
function held(): { work: () => Promise<string>; end: (value?: string) => void; fail: () => void; started: () => boolean } {
  let started = false;
  let end!: (value?: string) => void;
  let fail!: () => void;
  const done = new Promise<string>((resolve, reject) => {
    end = (value = 'ok') => resolve(value);
    fail = () => reject(new Error('git failed'));
  });
  return { work: () => { started = true; return done; }, end, fail, started: () => started };
}
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('GitSlots', () => {
  afterEach(() => vi.useRealTimers());

  it('runs no more background reads at once than there are slots, in the order they came', async () => {
    const slots = new GitSlots(2);
    const runs = [held(), held(), held(), held()];
    const all = Promise.all(runs.map((r) => slots.runBackground(r.work)));
    await settle();
    expect(runs.map((r) => r.started())).toEqual([true, true, false, false]);
    runs[1].end();
    await settle();
    expect(runs.map((r) => r.started())).toEqual([true, true, true, false]);
    runs.forEach((r) => r.end());
    await expect(all).resolves.toHaveLength(4);
  });

  it('starts asked-for git at once while every slot is taken', async () => {
    const slots = new GitSlots(2);
    const reads = [held(), held(), held()];
    const all = Promise.all(reads.map((r) => slots.runBackground(r.work)));
    const pressed = [held(), held(), held()];
    const answers = Promise.all(pressed.map((p) => slots.runAsked(p.work)));
    await settle();
    expect(pressed.every((p) => p.started())).toBe(true);
    // A read that ends makes no room while that runs, except for one.
    reads[0].end();
    await settle();
    expect(reads[2].started()).toBe(false);
    reads[1].end();
    await settle();
    expect(reads[2].started()).toBe(true);
    [...reads, ...pressed].forEach((r) => r.end());
    await Promise.all([all, answers]);
  });

  it('keeps one background read going while asked-for git does not end', async () => {
    const slots = new GitSlots(2);
    const push = held();
    void slots.runAsked(push.work);
    void slots.runAsked(push.work);
    const reads = [held(), held()];
    const all = Promise.all(reads.map((r) => slots.runBackground(r.work)));
    await settle();
    expect(reads.map((r) => r.started())).toEqual([true, false]);
    reads[0].end();
    reads[1].end();
    await expect(all).resolves.toEqual(['ok', 'ok']);
    push.end();
  });

  it('counts a read of several steps once and never waits for itself', async () => {
    const slots = new GitSlots(1);
    const step = async (n: number): Promise<number> => n;
    await expect(slots.runBackground(async () => {
      const a = await slots.runBackground(() => step(1));
      const b = await slots.runAsked(() => step(2));
      return a + b;
    })).resolves.toBe(3);
    await expect(slots.runAsked(() => slots.runBackground(() => step(4)))).resolves.toBe(4);
  });

  it('gives the slot back after a failure', async () => {
    const slots = new GitSlots(1);
    const first = held();
    const second = held();
    const failed = slots.runBackground(first.work);
    const next = slots.runBackground(second.work);
    first.fail();
    await expect(failed).rejects.toThrow('git failed');
    await settle();
    expect(second.started()).toBe(true);
    second.end();
    await expect(next).resolves.toBe('ok');
  });

  it('gives the slot of a git that never comes back to the next one, once', async () => {
    vi.useFakeTimers();
    const slots = new GitSlots(1, 1_000);
    const stuck = held();
    const reads = [held(), held()];
    const gone = slots.runBackground(stuck.work);
    const all = reads.map((r) => slots.runBackground(r.work));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads.map((r) => r.started())).toEqual([true, false]);
    // It comes back after all: its slot was given back already.
    stuck.end();
    await gone;
    await settle();
    expect(reads.map((r) => r.started())).toEqual([true, false]);
    reads.forEach((r) => r.end());
    await Promise.all(all);
  });
});
