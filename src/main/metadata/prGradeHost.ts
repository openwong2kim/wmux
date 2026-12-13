// ─── Done means green: grade the PRs a task's report names ──────────────────
//
// After the task ledger records a report (review_requested) or a completion,
// main reads the checks of each PR the report names and keeps the grade on
// the row (TaskLedger.recordPrGrade). It never refuses or slows the report:
// the listener only starts a watch (PrSettleWatch), and the reads run later.
// - PRs come from that transition's summary and the row's evidence (summary,
//   and each item's summary, output, location), at most LEDGER_PR_GRADES_MAX;
//   never from earlier reports;
// - on only while "Show pull request status" is on (checked here and before
//   every read);
// - a red grade becomes an Inbox to-do (PrCiTodos.noteGraded), and a later
//   grade of that PR that is not red takes it off;
// - at start, a PR whose grade is still pending (within the watch's 2 h) is
//   watched again: an app restart or the handler registering again ended
//   its watch. A red to-do is not rebuilt (its row keeps the grade);
// - a bot task's grade tells the Bots page to read its tasks again.

import type { LedgerEntry, LedgerPrGrade, LedgerStatus } from '../../shared/ledger';
import { LEDGER_PR_GRADES_MAX } from '../../shared/ledger';
import { extractPrUrls, prUrlParts } from '../../shared/prDragRef';
import type { PrLaneFacts, PrReviewRead } from '../../shared/prReview';
import { gradeChecks, type ChecksGrade } from './prChecksGrade';
import { PR_SETTLE_SCHEDULE_MS, PrSettleWatch } from './PrSettleWatch';
import { LEDGER_SUMMARY_MAX_BYTES } from '../../daemon/ledger/TaskLedger';

export interface PrGradeHostDeps {
  onTransition(listener: (t: { entry: LedgerEntry; to: LedgerStatus; summary?: string }) => void): () => void;
  recordPrGrade(id: string, url: string, grade: LedgerPrGrade): Promise<LedgerEntry | null>;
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
  log?: (message: string) => void;
}

/** The texts of a report the PRs are taken from. Pure. */
export function reportTexts(entry: Pick<LedgerEntry, 'evidence'>, summary: string | undefined): string[] {
  const ev = entry.evidence;
  const out: string[] = [];
  // The ledger cuts a long summary at LEDGER_SUMMARY_MAX_BYTES: its last word
  // may be a cut URL (…/pull/12 of …/pull/1234), so a full one drops it.
  if (summary) out.push(Buffer.byteLength(summary, 'utf8') >= LEDGER_SUMMARY_MAX_BYTES - 4 ? summary.replace(/\S*$/, '') : summary);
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

/** Start grading; returns the stop (quit, or the handler registering again). */
export function startPrGrading(deps: PrGradeHostDeps): () => void {
  const watch = new PrSettleWatch({
    read: (url) => readChecksGrade(deps.laneFacts, url),
    enabled: deps.enabled,
    log: deps.log,
    record: async (taskId, url, grade) => {
      const row = await deps.recordPrGrade(taskId, url, grade);
      if (!row) return false;
      if (grade.grade !== 'red') deps.notRed(url);
      else deps.red({ url, prNumber: grade.prNumber, headSha: grade.headSha, failing: grade.failing ?? [], taskTitle: row.title });
      if (row.dispatch?.origin.kind === 'bot') deps.botTaskChanged();
      return true;
    },
  });
  const now = deps.now ?? Date.now;
  if (deps.enabled()) {
    for (const row of deps.rows()) {
      for (const [url, g] of Object.entries(row.prGrades ?? {})) {
        if (g.grade === 'pending' && now() - g.at < PR_SETTLE_SCHEDULE_MS[PR_SETTLE_SCHEDULE_MS.length - 1]) watch.watch(row.id, url);
      }
    }
  }
  const off = deps.onTransition((t) => {
    if (t.to !== 'review_requested' && t.to !== 'completed') return;
    if (!deps.enabled()) return;
    for (const url of extractPrUrls(reportTexts(t.entry, t.summary), LEDGER_PR_GRADES_MAX)) watch.watch(t.entry.id, url);
  });
  return () => {
    off();
    watch.dispose();
  };
}
