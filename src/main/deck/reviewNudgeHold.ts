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
// - The wait is the cap, counted from the report: a per-hold unref'd timer
//   sends the line when it runs out, whatever the checks say. A change of the
//   wait applies to the lines already held (`reschedule`); 0 sends them now.
// - Sent once per hold, whichever comes first; the caller's `send` checks
//   the row is still that report (review_requested, same rev) before it
//   writes, so a task the brain bounced, or that moved on, gets nothing.
// - A newer report of the same task replaces the hold without sending it.
// - `releaseAll` (pull request status switched off) sends every held line.
// - The held lines are kept in a file (`store`) and only they are held again
//   at start (`restore`): a line that was sent is never held a second time,
//   and one whose wait ran out while wmux was stopped is sent then. A quit or
//   a restart of the grading sends nothing; the watches started again for
//   the pending grades decide them, or the wait does.
// A worker's own turn end still sends "updated" while a hold is on
// (fanoutCallerStopNotify.ts): only the review line waits.

import fs from 'node:fs';
import path from 'node:path';
import type { PrSettleVerdict } from '../metadata/PrSettleWatch';
import { prStatusEnabled } from '../metadata/prStatusSetting';
import { REVIEW_NUDGE_HOLD_MINUTES_DEFAULT, clampReviewNudgeHoldMinutes } from '../../shared/reviewNudgeHold';
import { getWmuxDir } from '../../daemon/config';
import { atomicReadJSONSync, atomicWriteJSONSync } from '../../daemon/util/atomicWrite';

let holdMinutes = REVIEW_NUDGE_HOLD_MINUTES_DEFAULT;

/** The wait in minutes, mirrored from the renderer (IPC.REVIEW_NUDGE_HOLD_MINUTES). */
export function reviewNudgeHoldMinutes(): number {
  return holdMinutes;
}

/** A new wait applies to the lines already held too. */
export function setReviewNudgeHoldMinutes(value: unknown): void {
  holdMinutes = clampReviewNudgeHoldMinutes(value);
  reviewNudgeHolds.reschedule();
}

type PrState = 'unread' | 'pending' | 'settled';

interface Hold {
  rev: number;
  /** When the wait started (the report, or the start it was rebuilt from). */
  since: number;
  prs: Map<string, PrState>;
  send: () => void;
  timer: unknown;
  done: boolean;
}

/** One held line as the store keeps it. */
export interface HeldLineRecord {
  taskId: string;
  rev: number;
  since: number;
  urls: string[];
}

export interface ReviewNudgeHoldStore {
  load(): HeldLineRecord[];
  save(records: HeldLineRecord[]): void;
}

export interface ReviewNudgeHoldDeps {
  /** The wait; 0 or less holds nothing. */
  capMs(): number;
  /** "Show pull request status": off holds nothing. */
  enabled(): boolean;
  /** Where the held lines are kept across a restart. Absent = not kept. */
  store?: ReviewNudgeHoldStore;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

const RECORDS_MAX = 500;
const URLS_MAX = 10;

/** Stored records checked for shape; anything else is dropped. Pure. */
export function readHeldLineRecords(raw: unknown): HeldLineRecord[] {
  const list = raw && typeof raw === 'object' ? (raw as { holds?: unknown }).holds : undefined;
  if (!Array.isArray(list)) return [];
  const out: HeldLineRecord[] = [];
  for (const r of list.slice(0, RECORDS_MAX)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (typeof o.taskId !== 'string' || !o.taskId || typeof o.rev !== 'number' || !Number.isInteger(o.rev)) continue;
    if (typeof o.since !== 'number' || !Number.isFinite(o.since) || !Array.isArray(o.urls)) continue;
    const urls = o.urls.filter((u): u is string => typeof u === 'string' && u.length > 0).slice(0, URLS_MAX);
    if (urls.length > 0) out.push({ taskId: o.taskId, rev: o.rev, since: o.since, urls });
  }
  return out;
}

/** The held lines in a JSON file. Never throws: a store that fails keeps nothing. */
export function fileHoldStore(file: () => string): ReviewNudgeHoldStore {
  return {
    load: () => {
      try {
        const f = file();
        return fs.existsSync(f) ? readHeldLineRecords(atomicReadJSONSync<unknown>(f)) : [];
      } catch {
        return [];
      }
    },
    save: (records) => {
      try {
        atomicWriteJSONSync(file(), { version: 1, holds: records });
      } catch (err) {
        console.warn(`[deck] could not keep the held review lines: ${String(err)}`);
      }
    },
  };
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
    const from = since ?? this.now();
    if (this.left(from) <= 0) return false;
    const before = this.holds.get(taskId);
    if (before) {
      if (before.rev === rev) return true;
      this.drop(taskId, before);
    }
    const h: Hold = { rev, since: from, prs: new Map(urls.map((u) => [u, 'unread' as const])), send, timer: null, done: false };
    this.arm(taskId, h);
    this.holds.set(taskId, h);
    this.persist();
    return true;
  }

  /**
   * Hold again the lines the store kept. `lineFor` gives a record's send, or
   * null when its row is no longer that report (the record is dropped). A
   * line whose wait ran out meanwhile, or that cannot be held now, is sent.
   */
  restore(lineFor: (taskId: string, rev: number) => (() => void) | null): void {
    for (const r of this.deps.store?.load() ?? []) {
      const send = lineFor(r.taskId, r.rev);
      if (!send) continue;
      if (this.holds.get(r.taskId)?.rev === r.rev) continue;
      if (!this.hold(r.taskId, r.rev, r.urls, send, r.since)) this.sendSafely(r.taskId, send);
    }
    this.persist();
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

  /** The wait (or the setting) changed: each held line waits what is left of
   *  the new wait from its report, and goes now if nothing is left. */
  reschedule(): void {
    for (const [taskId, h] of [...this.holds]) {
      if (h.timer !== null) this.clearTimer(h.timer);
      h.timer = null;
      if (!this.deps.enabled() || this.left(h.since) <= 0) this.release(taskId, h);
      else this.arm(taskId, h);
    }
  }

  /** Send every held line now. */
  releaseAll(): void {
    for (const [taskId, h] of [...this.holds]) this.release(taskId, h);
  }

  /** Tasks held (tests, diagnostics). */
  size(): number {
    return this.holds.size;
  }

  private left(since: number): number {
    return this.deps.capMs() - Math.max(0, this.now() - since);
  }

  private arm(taskId: string, h: Hold): void {
    h.timer = this.setTimer(() => this.release(taskId, h), Math.max(0, this.left(h.since)));
  }

  private release(taskId: string, h: Hold): void {
    if (h.done) return;
    this.drop(taskId, h);
    this.sendSafely(taskId, h.send);
  }

  private sendSafely(taskId: string, send: () => void): void {
    try {
      send();
    } catch (err) {
      console.warn(`[deck] held review line for ${taskId} failed: ${String(err)}`);
    }
  }

  private drop(taskId: string, h: Hold): void {
    h.done = true;
    if (h.timer !== null) this.clearTimer(h.timer);
    h.timer = null;
    if (this.holds.get(taskId) === h) {
      this.holds.delete(taskId);
      this.persist();
    }
  }

  private persist(): void {
    this.deps.store?.save([...this.holds].map(([taskId, h]) => ({ taskId, rev: h.rev, since: h.since, urls: [...h.prs.keys()] })));
  }
}

/** Process-wide: the ledger notify holds, the PR grading decides. */
export const reviewNudgeHolds = new ReviewNudgeHolds({
  capMs: () => holdMinutes * 60_000,
  enabled: prStatusEnabled,
  store: fileHoldStore(() => path.join(getWmuxDir(), 'review-line-holds.json')),
});
