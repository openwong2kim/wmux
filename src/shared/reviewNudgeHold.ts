// Settings › Git safety "Wait for checks before ready for review" (#1904):
// how long the "ready for review" line to the pane that started a fan-out
// waits while the checks of the PR the worker reported are still running
// (main/deck/reviewNudgeHold.ts).

export const REVIEW_NUDGE_HOLD_MINUTES_DEFAULT = 30;
/** 0 turns the wait off: the line goes out at the report, as before it existed. */
export const REVIEW_NUDGE_HOLD_MINUTES_MIN = 0;
export const REVIEW_NUDGE_HOLD_MINUTES_MAX = 120;

/** A whole number of minutes in range; anything else is the default. */
export function clampReviewNudgeHoldMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return REVIEW_NUDGE_HOLD_MINUTES_DEFAULT;
  return Math.min(REVIEW_NUDGE_HOLD_MINUTES_MAX, Math.max(REVIEW_NUDGE_HOLD_MINUTES_MIN, Math.round(value)));
}
