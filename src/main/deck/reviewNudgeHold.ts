// ─── Hold "ready for review" until the reported PR's checks settle ──────────
//
// Done means green (#1904): a fan-out worker that reports review_requested
// with a PR whose checks are still running is not done yet. The line that
// tells the pane that started the fan-out ("[wmux] fan-out task X ready for
// review", deck/fanoutCallerNotify.ts) waits for those checks; the ledger
// transition itself is never held, refused or slowed.
// - A hold starts at the report, before any grade exists (the first read is
//   async): only for a report naming a PR main grades (prGradeHost
//   gradedPrUrls), while "Show pull request status" is on and the wait
//   (Settings › Git safety, minutes; 0 = off) is above zero.
// - It is decided by PrSettleWatch's verdict on each read of each PR
//   (`observed`): every PR `settled` (green, red, closed, a draft with no
//   check, no check at all a few reads in a row, or the watch's last read)
//   sends the line. A PR whose first read failed counts as settled: an
//   unreachable GitHub never holds the line. Red is sent too, with the same
//   words: the worker's pane gets the CI line and you the Inbox to-do.
// - The wait is the cap: a per-hold unref'd timer sends the line when it
//   runs out, whatever the checks say.
// - Sent once per hold, whichever comes first; the caller's `send` checks
//   the row is still that report (review_requested, same rev) before it
//   writes, so a task the brain bounced, or that moved on, gets nothing.
// - A newer report of the same task replaces the hold without sending it.
// - `releaseAll` (pull request status switched off, or grading started over)
//   sends every held line. A quit does not: the next start holds the reports
//   whose grade is still pending again (fanoutCallerNotify.ts).
// A worker's own turn end still sends "updated" while a hold is on
// (fanoutCallerStopNotify.ts): only the review line waits.

import type { PrSettleVerdict } from '../metadata/PrSettleWatch';
import { prStatusEnabled } from '../metadata/prStatusSetting';
import { REVIEW_NUDGE_HOLD_MINUTES_DEFAULT, clampReviewNudgeHoldMinutes } from '../../shared/reviewNudgeHold';

let holdMinutes = REVIEW_NUDGE_HOLD_MINUTES_DEFAULT;

/** The wait in minutes, mirrored from the renderer (IPC.REVIEW_NUDGE_HOLD_MINUTES). */
export function reviewNudgeHoldMinutes(): number {
  return holdMinutes;
}

export function setReviewNudgeHoldMinutes(value: unknown): void {
  holdMinutes = clampReviewNudgeHoldMinutes(value);
}

type PrState = 'unread' | 'pending' | 'settled';

interface Hold {
  rev: number;
  prs: Map<string, PrState>;
  send: () => void;
  timer: unknown;
  done: boolean;
}

export interface ReviewNudgeHoldDeps {
  /** The wait; 0 or less holds nothing. */
  capMs(): number;
  /** "Show pull request status": off holds nothing. */
  enabled(): boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export class ReviewNudgeHolds {
  private readonly holds = new Map<string, Hold>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(private readonly deps: ReviewNudgeHoldDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /**
   * Hold `send` for the report at `rev` of `taskId` until every PR in `urls`
   * settles or the wait runs out. `since` (a hold rebuilt at start) counts
   * the wait from then. False = not held: the caller sends now.
   */
  hold(taskId: string, rev: number, urls: readonly string[], send: () => void, since?: number): boolean {
    if (urls.length === 0 || !this.deps.enabled()) return false;
    const left = this.deps.capMs() - (since === undefined ? 0 : Math.max(0, this.now() - since));
    if (left <= 0) return false;
    const before = this.holds.get(taskId);
    if (before) {
      if (before.rev === rev) return true;
      this.drop(taskId, before);
    }
    const h: Hold = { rev, prs: new Map(urls.map((u) => [u, 'unread' as const])), send, timer: null, done: false };
    h.timer = this.setTimer(() => this.release(taskId, h), left);
    this.holds.set(taskId, h);
    return true;
  }

  /** A read of `url` for `taskId` (PrSettleWatch `observe`). */
  observed(taskId: string, url: string, verdict: PrSettleVerdict): void {
    const h = this.holds.get(taskId);
    const state = h?.prs.get(url);
    if (!h || state === undefined) return;
    if (verdict === 'settled' || (verdict === 'failed' && state === 'unread')) h.prs.set(url, 'settled');
    else if (verdict === 'pending') h.prs.set(url, 'pending');
    if ([...h.prs.values()].every((s) => s === 'settled')) this.release(taskId, h);
  }

  /** Send every held line now. */
  releaseAll(): void {
    for (const [taskId, h] of [...this.holds]) this.release(taskId, h);
  }

  /** Tasks held (tests, diagnostics). */
  size(): number {
    return this.holds.size;
  }

  private release(taskId: string, h: Hold): void {
    if (h.done) return;
    this.drop(taskId, h);
    try {
      h.send();
    } catch (err) {
      console.warn(`[deck] held review line for ${taskId} failed: ${String(err)}`);
    }
  }

  private drop(taskId: string, h: Hold): void {
    h.done = true;
    if (h.timer !== null) this.clearTimer(h.timer);
    h.timer = null;
    if (this.holds.get(taskId) === h) this.holds.delete(taskId);
  }
}

/** Process-wide: the ledger notify holds, the PR grading decides. */
export const reviewNudgeHolds = new ReviewNudgeHolds({
  capMs: () => holdMinutes * 60_000,
  enabled: prStatusEnabled,
});
