/**
 * When a paired device that nobody uses loses its access.
 *
 * The unit is a COUNTED day, not a calendar day: a date (this
 * computer's own, so that "today" on the Remote page is the owner's) on which it
 * served for at least 30 minutes. A computer that is off or asleep
 * counts nothing, and neither does a clock that jumps, so neither can end
 * every device at once. DeviceStore keeps the counter (`unusedDays`) and the
 * last counted date; WebTerminalServer runs the check.
 */

/** A device ends when its counter goes above this. */
export const UNUSED_DAYS_LIMIT = 90;
/** Counted days between a warning a person could see and the end. */
export const UNUSED_WARNING_DAYS = 14;
/** How long before its end the Remote page says so, in counted days. */
export const UNUSED_HINT_DAYS = 14;
/** A second warning push goes out this many counted days before the end. */
const SECOND_WARNING_DAYS = 7;

export const UNUSED_CHECK_MS = 10 * 60_000;
const SERVED_MS_PER_DAY = 30 * 60_000;

/** The part of a device record the rule reads. */
export interface UnusedState {
  unusedDays?: number;
  /** The value of `unusedDays` when Apple accepted the first warning push. */
  unusedWarnedAt?: number;
  /** The same for the second one. */
  unusedWarnedAgainAt?: number;
  /** The value of `unusedDays` at the last counted day on which the device got pushes. */
  unusedPushAt?: number;
}

/**
 * The counter value at which this device ends. No device ends without a warning
 * that a person could see, on the phone or on the Remote page, at least 13
 * whole counted days before:
 *   - one that gets no pushes: the Remote page's, from day 76 on;
 *   - one that gets pushes: the day Apple accepted the first warning push;
 *   - one that stopped getting them before that: the day it stopped, since the
 *     Remote page shows it from then on;
 *   - and in any case day 90, from which the Remote page shows every device. So
 *     a push that is never accepted, or accepted late, does not move the end.
 * Null while that day is not known yet: before day 90, with pushes, unwarned.
 */
export function unusedEndsAt(state: UnusedState, getsPushes: boolean): number | null {
  const unwarned = state.unusedWarnedAt === undefined;
  if (getsPushes && unwarned && (state.unusedDays ?? 0) < UNUSED_DAYS_LIMIT) return null;
  const seenFrom = state.unusedWarnedAt ?? (getsPushes ? UNUSED_DAYS_LIMIT : state.unusedPushAt ?? 0);
  return Math.max(UNUSED_DAYS_LIMIT + 1, Math.min(seenFrom, UNUSED_DAYS_LIMIT) + UNUSED_WARNING_DAYS);
}

/**
 * Which warning push a device that gets pushes is due, until Apple accepts it:
 * the first from 14 counted days before the earliest end, the second in the
 * last 7. A first one accepted only then is the only one.
 */
export function unusedWarningDue(state: UnusedState): 'first' | 'second' | null {
  const days = state.unusedDays ?? 0;
  if (state.unusedWarnedAt === undefined) return days >= UNUSED_DAYS_LIMIT + 1 - UNUSED_WARNING_DAYS ? 'first' : null;
  const secondAt = (unusedEndsAt(state, true) ?? Infinity) - SECOND_WARNING_DAYS;
  return state.unusedWarnedAgainAt === undefined && state.unusedWarnedAt < secondAt && days >= secondAt ? 'second' : null;
}

/** A warning may ring: only between 9 and 21 o'clock by this computer. A date is counted soon after midnight. */
export function warningHour(ms: number): boolean {
  const hour = new Date(ms).getHours();
  return hour >= 9 && hour < 21;
}

export function localDate(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Serving time on the current date, from checks UNUSED_CHECK_MS apart. */
export class ServedDay {
  private date = '';
  private servedMs = 0;

  constructor(private lastCheckAt: number) {}

  /**
   * One check: the date (`YYYY-MM-DD`) once 30 minutes were served on it,
   * else null. A check that comes early or late by the clock (the computer
   * slept, the clock was set) adds nothing.
   */
  check(now: number): string | null {
    const elapsed = now - this.lastCheckAt;
    this.lastCheckAt = now;
    const date = localDate(now);
    if (date !== this.date) {
      this.date = date;
      this.servedMs = 0;
    }
    if (elapsed >= UNUSED_CHECK_MS / 2 && elapsed <= UNUSED_CHECK_MS * 1.5) this.servedMs += UNUSED_CHECK_MS;
    return this.servedMs >= SERVED_MS_PER_DAY ? date : null;
  }
}
