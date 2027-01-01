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
/** Counted days a device that gets pushes still has after its warning, and one that stops getting them after that. */
export const UNUSED_WARNING_DAYS = 14;
/** How long before its end the Remote page says so, in counted days. */
export const UNUSED_HINT_DAYS = 14;

export const UNUSED_CHECK_MS = 10 * 60_000;
const SERVED_MS_PER_DAY = 30 * 60_000;

/** The part of a device record the rule reads. */
export interface UnusedState {
  unusedDays?: number;
  /** The value of `unusedDays` when Apple accepted a warning push. */
  unusedWarnedAt?: number;
  /** The value of `unusedDays` at the last counted day on which the device got pushes. */
  unusedPushAt?: number;
}

/**
 * The counter value at which this device ends, or null while nothing ends it:
 * a device that gets pushes is warned first, and never ends unwarned. One that
 * stops getting them unwarned (its registration is gone, or push was turned
 * off) has the same 14 days from then, with the hint on the Remote page.
 */
export function unusedEndsAt(state: UnusedState, getsPushes: boolean): number | null {
  if (getsPushes && state.unusedWarnedAt === undefined) return null;
  const from = state.unusedWarnedAt ?? state.unusedPushAt ?? 0;
  return Math.max(UNUSED_DAYS_LIMIT + 1, from + UNUSED_WARNING_DAYS);
}

/** Is it time to warn this device, which gets pushes? 14 counted days before the earliest end, and until one was accepted. */
export function unusedWarningDue(state: UnusedState): boolean {
  return state.unusedWarnedAt === undefined && (state.unusedDays ?? 0) >= UNUSED_DAYS_LIMIT + 1 - UNUSED_WARNING_DAYS;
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
