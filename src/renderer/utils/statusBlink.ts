// ─── Status blink: one shared clock for the status marks ────────────────────
//
// The running and waiting sidebar dots, the unread ring, the done-pane blink
// and a background tab's done dot step between a bright and a dim opacity.
// They used to be infinite CSS animations: even opacity-only, each one keeps
// the compositor drawing a frame on every vsync, so a handful of them cost
// ~110 ms/s of renderer and GPU CPU with nothing else moving. Now one timer
// flips tokens in `data-status-dim` on the root every STATUS_BLINK_TICK_MS
// ("fast" every tick, "slow" every second tick) and the CSS dims each mark in
// its phase, so the app draws a frame per flip instead of per vsync.
//
// Without the attribute every mark is steady and bright. That is the look
// while the window is hidden or unfocused and under reduced motion (the media
// query or Windows' setting, utils/reducedMotion.ts).

import { prefersReducedMotion } from './reducedMotion';

export const STATUS_DIM_ATTR = 'data-status-dim';

const beatListeners = new Set<(lit: boolean) => void>();

/** Called after every tick with isStatusLit(), also while the clock stands still. */
export function onStatusBeat(listener: (lit: boolean) => void): () => void {
  beatListeners.add(listener);
  return () => { beatListeners.delete(listener); };
}

/** The phase in which a finished pane's fill shows: only while the clock runs,
 *  so a fill, unlike the marks, is off when it stands still. */
export function isStatusLit(): boolean {
  return document.documentElement.getAttribute(STATUS_DIM_ATTR)?.split(' ').includes('fast') ?? false;
}

/** One flip: the old 1.2s blinks keep their period, the 2s pulses take 2.4s. */
export const STATUS_BLINK_TICK_MS = 600;

/** The attribute's value at tick `n` (0-3, then it repeats); null = all bright. */
export function statusDimTokens(n: number): string | null {
  const tokens: string[] = [];
  if (n % 2 === 1) tokens.push('fast');
  if (n % 4 >= 2) tokens.push('slow');
  return tokens.length > 0 ? tokens.join(' ') : null;
}

function windowIsActive(): boolean {
  return document.visibilityState !== 'hidden' && document.hasFocus() && !prefersReducedMotion();
}

/** Start the clock. Returns the uninstall, which leaves the marks bright. */
export function installStatusBlinkClock(isActive: () => boolean = windowIsActive): () => void {
  const root = document.documentElement;
  let n = 0;
  const show = (value: string | null) => {
    if (root.getAttribute(STATUS_DIM_ATTR) === value) return;
    if (value === null) root.removeAttribute(STATUS_DIM_ATTR);
    else root.setAttribute(STATUS_DIM_ATTR, value);
  };
  const timer = setInterval(() => {
    n = isActive() ? (n + 1) % 4 : 0;
    show(statusDimTokens(n));
    for (const listener of [...beatListeners]) listener(isStatusLit());
  }, STATUS_BLINK_TICK_MS);
  return () => {
    clearInterval(timer);
    show(null);
  };
}
