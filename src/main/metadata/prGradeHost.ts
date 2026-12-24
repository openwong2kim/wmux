// ─── Done means green: grade the PRs a task's report names ──────────────────
//
// After the task ledger records a report (review_requested) or a completion,
// main reads the checks of each PR the report names and keeps the grade on
// the row (TaskLedger.recordPrGrade). It never refuses or slows the report:
// the listener only starts a watch (PrSettleWatch), and the reads run later.
// - PRs come from what that write itself supplied (LedgerTransition.report:
//   its summary, and its evidence's summary and each item's summary, output,
//   location), at most LEDGER_PR_GRADES_MAX; never from what the row kept
//   from an earlier report;
// - only on github.com or the host of the task's own repository (its
//   dispatch's repo key): report text never picks the host gh is asked;
// - on only while "Show pull request status" is on (checked here and before
//   every read);
// - a red grade of an open PR becomes an Inbox to-do (PrCiTodos.noteGraded),
//   and a later grade of that PR that is not red takes it off;
// - at start, a PR whose grade is still pending (within the watch's 2 h) is
//   watched again: an app restart or the handler registering again ended
//   its watch. A red to-do is not rebuilt (its row keeps the grade);
// - a bot task's grade tells the Bots page to read its tasks again.

import type { LedgerEntry, LedgerPrGrade, LedgerStatus } from '../../shared/ledger';
import { LEDGER_PR_GRADES_MAX } from '../../shared/ledger';
import { extractPrUrls, prUrlParts } from '../../shared/prDragRef';
import type { PrLaneFacts, PrReviewRead } from '../../shared/prReview';
import { gradeChecks, type ChecksGrade } from './prChecksGrade';
import { PR_SETTLE_SCHEDULE_MS, PrSettleWatch, type PrSettleVerdict } from './PrSettleWatch';
import type { LedgerTransition } from '../../daemon/ledger/TaskLedger';
import { normalizeRepoKey } from '../../shared/repoKey';

export interface PrGradeHostDeps {
  onTransition(listener: (t: { entry: LedgerEntry; to: LedgerStatus; report?: LedgerTransitionReport }) => void): () => void;
  recordPrGrade(id: string, url: string, grade: LedgerPrGrade): Promise<{ entry: LedgerEntry; changed: boolean } | null>;
  laneFacts(key: string, number: number): Promise<PrReviewRead<PrLaneFacts>>;
  enabled(): boolean;
  /** A red grade: the PR's failing checks, for the Inbox. */
  red(pr: { url: string; prNumber: number; headSha: string; failing: string[]; taskTitle: string }): void;
  /** A grade of `url` that is not red: its graded to-do, if any, goes. */
  notRed(url: string): void;
  /** The ledger's rows (a start re-arms their pending grades). */
  rows(): readonly LedgerEntry[];
  now?: () => number;
  /** A bot task's grade changed. */
  botTaskChanged(): void;
  /** Every read of a watched PR, per task (PrSettleWatch `observe`). */
  observe?(taskId: string, url: string, verdict: PrSettleVerdict): void;
  log?: (message: string) => void;
}

export type LedgerTransitionReport = NonNullable<LedgerTransition['report']>;

/** The texts of a report the PRs are taken from. Pure. */
export function reportTexts(report: LedgerTransitionReport | undefined): string[] {
  const ev = report?.evidence;
  const out: string[] = [];
  const summary = report?.summary;
  // A summary the ledger cut: its last word may be a cut URL (…/pull/12 of …/pull/1234).
  if (summary) out.push(report?.summaryCut ? summary.replace(/\S*$/, '') : summary);
  if (ev?.summary) out.push(ev.summary);
  for (const item of ev?.items ?? []) {
    out.push(item.summary);
    if ('output' in item && item.output) out.push(item.output);
    if ('location' in item && item.location) out.push(item.location);
  }
  return out;
}

export async function readChecksGrade(
  laneFacts: PrGradeHostDeps['laneFacts'],
  url: string,
): Promise<ChecksGrade | null> {
  const parts = prUrlParts(url);
  if (!parts) return null;
  const read = await laneFacts(`${parts.host}/${parts.owner}/${parts.repo}`, parts.number);
  if (!read.ok) return null;
  return gradeChecks(read.value);
}

/** github.com, or the host of the task's own repository. Pure. */
export function trustedPrHost(url: string, entry: Pick<LedgerEntry, 'dispatch'>): boolean {
  const host = prUrlParts(url)?.host.toLowerCase();
  if (!host) return false;
  return host === 'github.com' || host === normalizeRepoKey(entry.dispatch?.repoKey)?.split('/')[0];
}

/** The PRs a report names that main grades: at most LEDGER_PR_GRADES_MAX,
 *  on a trusted host only. Pure. */
export function gradedPrUrls(entry: Pick<LedgerEntry, 'dispatch'>, report: LedgerTransitionReport | undefined): string[] {
  return extractPrUrls(reportTexts(report), LEDGER_PR_GRADES_MAX).filter((url) => trustedPrHost(url, entry));
}

/** Start grading; returns the stop (quit, or the handler registering again). */
export function startPrGrading(deps: PrGradeHostDeps): () => void {
  /** PRs last read merged or closed: their red checks are nobody's to-do. */
  const over = new Set<string>();
  const watch = new PrSettleWatch({
    read: async (url) => {
      const grade = await readChecksGrade(deps.laneFacts, url);
      if (grade?.over) over.add(url);
      else if (grade) over.delete(url);
      return grade;
    },
    enabled: deps.enabled,
    observe: deps.observe,
    log: deps.log,
    record: async (taskId, url, grade) => {
      const kept = await deps.recordPrGrade(taskId, url, grade);
      if (!kept) return false;
      if (over.has(url)) deps.notRed(url);
      // A repeat (a task joining, or a completion after its report) changes
      // nothing: a dismissed to-do is not brought back.
      if (!kept.changed) return true;
      const row = kept.entry;
      if (grade.grade !== 'red') deps.notRed(url);
      else if (!over.has(url)) deps.red({ url, prNumber: grade.prNumber, headSha: grade.headSha, failing: grade.failing ?? [], taskTitle: row.title });
      if (row.dispatch?.origin.kind === 'bot') deps.botTaskChanged();
      return true;
    },
  });
  const now = deps.now ?? Date.now;
  if (deps.enabled()) {
    for (const row of deps.rows()) {
      for (const [url, g] of Object.entries(row.prGrades ?? {})) {
        // The rest of its window only, from when it was first seen pending.
        if (g.grade === 'pending' && now() - g.at < PR_SETTLE_SCHEDULE_MS[PR_SETTLE_SCHEDULE_MS.length - 1] && trustedPrHost(url, row)) watch.watch(row.id, url, g.at);
      }
    }
  }
  const off = deps.onTransition((t) => {
    if (t.to !== 'review_requested' && t.to !== 'completed') return;
    if (!deps.enabled()) return;
    for (const url of gradedPrUrls(t.entry, t.report)) watch.watch(t.entry.id, url);
  });
  return () => {
    off();
    watch.dispose();
  };
}
