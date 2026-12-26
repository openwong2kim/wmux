import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * Whether the daemon's event loop is saturated: a 20 ms timer that fires more
 * than 10 ms late marks it, one under 5 ms late clears it (hysteresis, so the
 * state does not flap at the edge).
 *
 * DaemonPTYBridge reads it: a chunk is normally forwarded first and analysed
 * on the next turn of the loop, which cuts output latency when the loop has
 * room. When every turn is long (an uncapped flood on many panes), that wait
 * is a whole turn and the analysis then runs behind the next reads, so the
 * bridge analyses inline before the forward again, as it did before.
 *
 * The thresholds were tuned on one machine (an M-series Mac mini, 20 flooding
 * sessions): agent load never reached them, a capped flood crossed them about
 * 6% of the time, an uncapped one about 94%.
 *
 * The timer, and the delay histogram beside it, run only while there is
 * output: 50 wake-ups a second would otherwise keep an idle daemon, and the
 * computer, from resting.
 */

/** A tick this late (ms) marks the loop saturated. */
export const LOOP_SATURATED_ENTER_MS = 10;
/** A tick less late than this (ms) clears it. */
export const LOOP_SATURATED_EXIT_MS = 5;
const TICK_MS = 20;
/** The timer stops after this long without output (ms). */
export const LOOP_QUIET_MS = 1_000;

let saturated = false;
let timer: NodeJS.Timeout | null = null;
let lastOutputAt = 0;

/** The loop's delay while there was output (daemon.ping). It keeps a 20 ms timer of its own. */
export const loopDelay = monitorEventLoopDelay({ resolution: TICK_MS });

export function isLoopSaturated(): boolean {
  return saturated;
}

/** One tick's lateness (ms). */
export function noteLoopLag(lagMs: number): void {
  if (lagMs > LOOP_SATURATED_ENTER_MS) saturated = true;
  else if (lagMs < LOOP_SATURATED_EXIT_MS) saturated = false;
}

/** Output arrived: measure the loop while it lasts. The timer never keeps the process alive. */
export function noteLoopOutput(): void {
  lastOutputAt = performance.now();
  if (timer) return;
  loopDelay.enable();
  let last = lastOutputAt;
  timer = setInterval(() => {
    const now = performance.now();
    noteLoopLag(now - last - TICK_MS);
    last = now;
    // Not after a late tick: output may be waiting behind the turn that held it up.
    if (!saturated && now - lastOutputAt >= LOOP_QUIET_MS) stop();
  }, TICK_MS);
  timer.unref();
}

function stop(): void {
  loopDelay.disable();
  if (timer) clearInterval(timer);
  timer = null;
  saturated = false;
}

/** Tests: stop the timer and clear the state. */
export function resetLoopSaturationForTests(): void {
  stop();
}
