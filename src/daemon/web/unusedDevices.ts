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
/** Counted days between a tried warning push and the end of a device that gets pushes. */
export const UNUSED_WARNING_DAYS = 14;
/** How long before its end the Remote page says so, in counted days. */
export const UNUSED_HINT_DAYS = 14;

export const UNUSED_CHECK_MS = 10 * 60_000;
const SERVED_MS_PER_DAY = 30 * 60_000;

/** The part of a device record the rule reads. */
export interface UnusedState {
  unusedDays?: number;
  /** The value of `unusedDays` when a warning push was tried. */
  unusedWarnedAt?: number;
}

/**
 * The counter value at which this device ends, or null while nothing ends it:
 * a device that gets pushes is warned first, and never ends unwarned.
 */
export function unusedEndsAt(state: UnusedState, getsPushes: boolean): number | null {
  if (!getsPushes) return UNUSED_DAYS_LIMIT + 1;
  if (state.unusedWarnedAt === undefined) return null;
  return Math.max(UNUSED_DAYS_LIMIT + 1, state.unusedWarnedAt + UNUSED_WARNING_DAYS);
}

function localDate(ms: number): string {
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
