// ─── Watch a reported PR until its checks settle ────────────────────────────
//
// A task's report names a PR; its checks usually are still running then.
// One watch per PR URL, shared by every task that names it:
// - reads at 0, 30 s, 1, 2, 4, 8, 15 and 30 min after the watch started,
//   then every 15 min up to 2 h (PR_SETTLE_SCHEDULE_MS);
// - green, red or closed ends it; still pending after the last read records
//   `unsettled`; no check at all PR_SETTLE_NONE_READS reads in a row records
//   `none` (the watch goes on: a check that starts later grades it again);
// - every task of the watch gets each new grade (`record`); a task joining a
//   running watch gets the last grade at once; a record that answers false
//   (the row is gone) drops that task, and a watch with no task left ends;
// - at most PR_SETTLE_WATCH_MAX watches run: one more PR is read once, and a
//   grade that is not settled then is recorded as `unsettled`;
// - "Show pull request status" off (read before every read) ends every watch
//   without recording anything;
// - one read in flight per PR; a failed read records nothing and the next
//   read is at the next step, but a failed last read after a pending grade
//   records `unsettled` on that grade;
// - a watch resumed at start (`since`: when its grade was first pending)
//   runs only the rest of its schedule;
// - a grade the ledger failed to keep is tried again, up to
//   PR_SETTLE_RECORD_TRIES times, PR_SETTLE_RECORD_RETRY_MS apart;
// - timers are unref'd, and dispose() (quit) clears them;
// - a draft with no check is final at once (`none`): a repository that runs
//   no check on a draft would otherwise read as pending for the whole 2 h;
// - every read is also told to `observe`, per task, as a verdict on the raw
//   grade, before the rewrites above: `settled` (green, red,
//   closed, a draft with no check, PR_SETTLE_NONE_READS reads in a row with
//   no check, or the watch's last read), `pending`, or `failed` (the read
//   failed). The caller nudge hold (deck/reviewNudgeHold.ts) runs on it; a
//   task joining a running watch is told the last verdict right after.

import type { LedgerPrGrade } from '../../shared/ledger';
import type { ChecksGrade } from './prChecksGrade';

const S = 1000;
const M = 60 * S;
/** When each read runs, from the watch's start. */
export const PR_SETTLE_SCHEDULE_MS: readonly number[] = [
  0, 30 * S, 1 * M, 2 * M, 4 * M, 8 * M, 15 * M, 30 * M,
  45 * M, 60 * M, 75 * M, 90 * M, 105 * M, 120 * M,
];
export const PR_SETTLE_WATCH_MAX = 20;
export const PR_SETTLE_RECORD_TRIES = 3;
export const PR_SETTLE_RECORD_RETRY_MS = 30_000;
/** Reads in a row with no check at all after which the PR is graded `none`
 *  and `observe` is told it settled (a repository with no CI): the 0 s,
 *  30 s and 1 min reads. */
export const PR_SETTLE_NONE_READS = 3;

/** One read of a watched PR, as `observe` is told it. */
export type PrSettleVerdict = 'settled' | 'pending' | 'failed';

export interface PrSettleWatchDeps {
  /** The PR's checks as one grade, or null when the read failed. */
  read(url: string): Promise<ChecksGrade | null>;
  /** Keep the grade for a task: false when the task is gone (stop telling it). */
  record(taskId: string, url: string, grade: LedgerPrGrade): Promise<boolean>;
  enabled(): boolean;
  /** Every read, per task of the watch (see the header). Never throws back. */
  observe?(taskId: string, url: string, verdict: PrSettleVerdict): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  log?: (message: string) => void;
}

interface Watch {
  url: string;
  tasks: Set<string>;
  startedAt: number;
  step: number;
  timer: unknown;
  reading: boolean;
  last: LedgerPrGrade | null;
  /** Read once, over the cap: not followed after that read. */
  once: boolean;
  /** Reads in a row that found no check. */
  noneRun: number;
  /** The last read's verdict (`observe`), for a task that joins. */
  verdict: PrSettleVerdict | null;
}

const SETTLED = new Set<LedgerPrGrade['grade']>(['green', 'red', 'closed']);

export class PrSettleWatch {
  private readonly watches = new Map<string, Watch>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private disposed = false;
  private readonly retries = new Set<unknown>();

  constructor(private readonly deps: PrSettleWatchDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /** Grade `url` for `taskId` until its checks settle; `since` resumes a
   *  watch that started then (the rest of the schedule only). */
  watch(taskId: string, url: string, since?: number): void {
    if (this.disposed || !this.deps.enabled()) return;
    const running = this.watches.get(url);
    if (running) {
      if (!running.tasks.has(taskId)) {
        running.tasks.add(taskId);
        if (running.last) this.tell(running, taskId, running.last);
      }
      // A task joining, or the same task reporting again: told the last
      // verdict after the caller's own transition listeners ran (one of them
      // may be the hold it is for).
      const verdict = running.verdict;
      if (verdict) void Promise.resolve().then(() => this.observe(taskId, url, verdict));
      return;
    }
    const once = this.followed() >= PR_SETTLE_WATCH_MAX;
    const startedAt = since !== undefined && since <= this.now() ? since : this.now();
    const elapsed = this.now() - startedAt;
    const next = PR_SETTLE_SCHEDULE_MS.findIndex((ms) => ms >= elapsed);
    const step = next < 0 ? PR_SETTLE_SCHEDULE_MS.length - 1 : next;
    const w: Watch = { url, tasks: new Set([taskId]), startedAt, step, timer: null, reading: false, last: null, once, noneRun: 0, verdict: null };
    this.watches.set(url, w);
    this.schedule(w);
  }

  /** PRs being watched (tests, diagnostics). */
  size(): number {
    return this.watches.size;
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.watches.values()) this.end(w);
    for (const t of this.retries) this.clearTimer(t);
    this.retries.clear();
  }

  private followed(): number {
    let n = 0;
    for (const w of this.watches.values()) if (!w.once) n += 1;
    return n;
  }

  private schedule(w: Watch): void {
    const due = w.startedAt + PR_SETTLE_SCHEDULE_MS[w.step];
    w.timer = this.setTimer(() => {
      w.timer = null;
      void this.tick(w);
    }, Math.max(0, due - this.now()));
  }

  private async tick(w: Watch): Promise<void> {
    if (this.watches.get(w.url) !== w || w.reading) return;
    if (!this.deps.enabled()) {
      for (const x of [...this.watches.values()]) this.end(x);
      return;
    }
    w.reading = true;
    let read: ChecksGrade | null = null;
    try {
      read = await this.deps.read(w.url);
    } catch (err) {
      this.deps.log?.(`[pr-grade] read ${w.url} failed: ${String(err)}`);
    }
    w.reading = false;
    if (this.watches.get(w.url) !== w) return;
    const lastStep = w.once || w.step >= PR_SETTLE_SCHEDULE_MS.length - 1;
    const draftNone = read?.grade === 'none' && read.draft === true;
    w.noneRun = read?.grade === 'none' ? w.noneRun + 1 : read ? 0 : w.noneRun;
    w.verdict = verdictOf(read, lastStep, w.noneRun);
    if (read) {
      let grade: LedgerPrGrade['grade'] = read.grade;
      if (draftNone) grade = 'none';
      else if (lastStep && grade === 'pending') grade = 'unsettled';
      else if (w.once && grade === 'none') grade = 'unsettled';
      else if (!lastStep && grade === 'none' && w.noneRun < PR_SETTLE_NONE_READS) grade = 'pending';
      const same = w.last && w.last.grade === grade && w.last.headSha === read.headSha
        && (w.last.failing ?? []).join('\0') === (read.failing ?? []).join('\0');
      if (!same) {
        w.last = { prNumber: prNumberOf(w.url), headSha: read.headSha, grade, ...(grade === 'red' && read.failing?.length ? { failing: read.failing } : {}), at: this.now() };
        for (const taskId of [...w.tasks]) this.tell(w, taskId, w.last);
      }
      this.observeAll(w);
      if (SETTLED.has(grade) || draftNone) return this.end(w);
    } else {
      this.observeAll(w);
    }
    if (lastStep) {
      // The last read failed: a pending grade did not settle in time.
      if (!read && w.last?.grade === 'pending') {
        w.last = { ...w.last, grade: 'unsettled', at: this.now() };
        for (const taskId of [...w.tasks]) this.tell(w, taskId, w.last);
      }
      return this.end(w);
    }
    w.step += 1;
    this.schedule(w);
  }

  private observeAll(w: Watch): void {
    if (w.verdict) for (const taskId of [...w.tasks]) this.observe(taskId, w.url, w.verdict);
  }

  private observe(taskId: string, url: string, verdict: PrSettleVerdict): void {
    try {
      this.deps.observe?.(taskId, url, verdict);
    } catch (err) {
      this.deps.log?.(`[pr-grade] observe ${url} failed: ${String(err)}`);
    }
  }

  private tell(w: Watch, taskId: string, grade: LedgerPrGrade, tries = 1): void {
    void this.deps.record(taskId, w.url, grade).then((kept) => {
      if (kept || this.watches.get(w.url) !== w) return;
      w.tasks.delete(taskId);
      if (w.tasks.size === 0) this.end(w);
    }, (err: unknown) => {
      this.deps.log?.(`[pr-grade] record ${w.url} for ${taskId} failed: ${String(err)}`);
      // Kept even if the watch ended meanwhile (a settled grade ends it at once).
      if (this.disposed || tries >= PR_SETTLE_RECORD_TRIES) return;
      const t = this.setTimer(() => {
        this.retries.delete(t);
        if (!this.disposed) this.tell(w, taskId, grade, tries + 1);
      }, PR_SETTLE_RECORD_RETRY_MS);
      this.retries.add(t);
    });
  }

  private end(w: Watch): void {
    if (w.timer !== null) this.clearTimer(w.timer);
    w.timer = null;
    if (this.watches.get(w.url) === w) this.watches.delete(w.url);
  }
}

/** A read as `observe` is told it. The watch's last read settles it either way. */
function verdictOf(read: ChecksGrade | null, lastStep: boolean, noneRun: number): PrSettleVerdict {
  if (lastStep) return 'settled';
  if (!read) return 'failed';
  if (read.grade === 'pending') return 'pending';
  if (read.grade === 'none') return read.draft === true || noneRun >= PR_SETTLE_NONE_READS ? 'settled' : 'pending';
  return 'settled';
}

function prNumberOf(url: string): number {
  return Number(url.slice(url.lastIndexOf('/') + 1));
}
