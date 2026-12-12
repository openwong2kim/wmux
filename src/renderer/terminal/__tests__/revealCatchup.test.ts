// The reveal's wait for held output: the queue drained (over as many frames as
// it takes), then xterm's parse barrier, then the fit. Cancelled when the pane
// is hidden again or unmounted.
import { describe, expect, it, vi } from 'vitest';
import { afterRevealCatchup, REVEAL_CATCHUP_MAX_WAIT_MS, type RevealCatchupDeps } from '../revealCatchup';

function harness(queuedPerFrame: number[]) {
  const frames: Array<() => void> = [];
  let clock = 0;
  let releaseBarrier: (() => void) | null = null;
  const barrier = vi.fn(() => new Promise<void>((resolve) => { releaseBarrier = resolve; }));
  const deps: RevealCatchupDeps = {
    queued: () => queuedPerFrame[0] ?? 0,
    barrier,
    nextFrame: (cb) => frames.push(cb),
    cancelFrame: (id) => { frames[id - 1] = () => undefined; },
    now: () => clock,
  };
  const frame = () => { queuedPerFrame.shift(); clock += 16; frames.shift()?.(); };
  return { deps, frames, frame, barrier, release: () => releaseBarrier?.(), advance: (ms: number) => { clock += ms; } };
}

const term = { write: () => undefined };
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('afterRevealCatchup', () => {
  it('waits for the queue to drain over frames, then for the parse, then runs', async () => {
    const h = harness([300, 200, 100]);
    const done = vi.fn();
    afterRevealCatchup(term, done, h.deps);
    h.frame();
    h.frame();
    expect(h.barrier).not.toHaveBeenCalled();
    h.frame();
    expect(h.barrier).toHaveBeenCalledTimes(1);
    await flush();
    expect(done).not.toHaveBeenCalled();
    h.release();
    await flush();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('a drained queue goes straight to the parse barrier, without waiting a frame', async () => {
    const h = harness([]);
    const done = vi.fn();
    afterRevealCatchup(term, done, h.deps);
    expect(h.frames).toHaveLength(0);
    h.release();
    await flush();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('never runs once cancelled, mid-drain or mid-parse', async () => {
    const mid = harness([300, 200]);
    const done = vi.fn();
    afterRevealCatchup(term, done, mid.deps)();
    mid.frame();
    mid.frame();
    expect(mid.barrier).not.toHaveBeenCalled();

    const parsing = harness([]);
    const cancel = afterRevealCatchup(term, done, parsing.deps);
    cancel();
    parsing.release();
    await flush();
    expect(done).not.toHaveBeenCalled();
  });

  it('stops waiting on a queue that never reads empty (a busy pane) after the bound', async () => {
    const h = harness(Array(1000).fill(10));
    const done = vi.fn();
    afterRevealCatchup(term, done, h.deps);
    h.frame();
    expect(h.barrier).not.toHaveBeenCalled();
    h.advance(REVEAL_CATCHUP_MAX_WAIT_MS);
    h.frame();
    expect(h.barrier).toHaveBeenCalledTimes(1);
    h.release();
    await flush();
    expect(done).toHaveBeenCalledTimes(1);
  });
});
