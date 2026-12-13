// Settings › Git safety "Fix cycles before asking you" (#1904): how many red
// heads in a row a pane's pull request may have before wmux stops nudging the
// agent that owns it and asks you instead (main/metadata/PrFixCycles.ts).

export const PR_FIX_CYCLE_CAP_DEFAULT = 3;
/** 0 turns the cap off: every red head is nudged, as before it existed. */
export const PR_FIX_CYCLE_CAP_MIN = 0;
export const PR_FIX_CYCLE_CAP_MAX = 20;

/** A whole number in range; anything else is the default. */
export function clampPrFixCycleCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PR_FIX_CYCLE_CAP_DEFAULT;
  return Math.min(PR_FIX_CYCLE_CAP_MAX, Math.max(PR_FIX_CYCLE_CAP_MIN, Math.round(value)));
}
