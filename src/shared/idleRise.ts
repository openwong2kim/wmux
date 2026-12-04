// Idle rise records (main/usage/idleRise.ts), shared with the renderer.

export type IdleRiseWindow = '5h' | '7d';

/** An account's usage rose while no wmux agent was working. */
export interface IdleRiseRecord {
  /** The usage key: 'default' or a registered account id. */
  account: string;
  window: IdleRiseWindow;
  /** Epoch ms: the last reading still at the starting value. */
  from: number;
  /** Epoch ms: the first reading at the end value. */
  to: number;
  /** Percentage points the window rose by. */
  points: number;
  /** The window's reset (epoch s) the rise happened in. */
  resetSec: number;
  /** wmux panes on this account open at some point in the span. */
  panesOpen: number;
}

/** What the renderer gets: every account's records, newest first, and the
 *  plain-text report for each (built in main, which knows the version). */
export interface IdleRiseList {
  records: Record<string, Array<IdleRiseRecord & { report: string }>>;
}
