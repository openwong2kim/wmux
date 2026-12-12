/**
 * The reveal of a pane that held output while unseen (a background workspace,
 * or one under a rail page) must not fit until that output is parsed. The held
 * bytes were written by the program for the pane's old width; a fit that lands
 * first re-wraps the grid and the rest of the backlog parses at the new width,
 * so the screen ends up unlike the one the pane would have shown. Two waits:
 * the scheduler's queue for the pane draining (a large backlog drains over
 * several frames), then xterm parsing everything handed to it, which it does
 * asynchronously (the write-callback barrier).
 */
import { getQueuedCharCount, type SchedulableTerminal } from './terminalOutputScheduler';
import { awaitParseBarrier, type BarrierWritable } from './parseBarrier';

/** A pane kept busy by live output can keep its queue from ever reading
 *  empty at a frame: past this the reveal stops waiting for the queue and fits
 *  after what was handed over so far (still behind the parse barrier). */
export const REVEAL_CATCHUP_MAX_WAIT_MS = 5_000;

export interface RevealCatchupDeps {
  queued: (terminal: SchedulableTerminal) => number;
  barrier: (terminal: BarrierWritable) => Promise<unknown>;
  nextFrame: (cb: () => void) => number;
  cancelFrame: (id: number) => void;
  now: () => number;
}

const defaultDeps: RevealCatchupDeps = {
  queued: getQueuedCharCount,
  barrier: awaitParseBarrier,
  nextFrame: (cb) => requestAnimationFrame(cb),
  cancelFrame: (id) => cancelAnimationFrame(id),
  now: () => Date.now(),
};

/**
 * Call `done` once `terminal`'s queued output is drained and parsed. Returns a
 * cancel: after it (the pane hidden again, or unmounted) `done` never runs.
 */
export function afterRevealCatchup(
  terminal: SchedulableTerminal & BarrierWritable,
  done: () => void,
  deps: RevealCatchupDeps = defaultDeps,
): () => void {
  let cancelled = false;
  let frame: number | null = null;
  const startedAt = deps.now();
  const check = () => {
    frame = null;
    if (cancelled) return;
    if (deps.queued(terminal) > 0 && deps.now() - startedAt < REVEAL_CATCHUP_MAX_WAIT_MS) {
      frame = deps.nextFrame(check);
      return;
    }
    void deps.barrier(terminal).then(() => { if (!cancelled) done(); });
  };
  check();
  return () => {
    cancelled = true;
    if (frame !== null) deps.cancelFrame(frame);
  };
}
