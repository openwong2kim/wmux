// ─── A PR's checks as one grade (done means green) ──────────────────────────
//
// Pure. Reads the merge lane's PR facts (GhPrReviewService.laneFacts) and
// says whether the head's checks are green, red or still running:
// - the required checks count when the base branch requires any, every check
//   otherwise;
// - checks read on another commit than the head are not the head's (pending);
// - no check at all is `none` (a caller decides when that is final);
// - a list cut short (more checks than were read) is never green: red when a
//   failure was seen in it, pending otherwise (the merge lane's rule,
//   deck/moaMergeFacts.ts);
// - a merged or closed PR whose checks did not settle is `closed`;
// - a draft says so (`draft`): a repository that runs no check on a draft
//   leaves it `none` until it is marked ready, and the watch takes that as
//   final rather than waiting on checks that will not start.
// Not donePrVerdict: no review, merge state or label is read here.

import type { PrLaneFacts } from '../../shared/prReview';
import { LEDGER_PR_GRADE_FAILING_MAX } from '../../shared/ledger';

export interface ChecksGrade {
  grade: 'green' | 'red' | 'pending' | 'none' | 'closed';
  headSha: string;
  /** Red only: the failing check names. */
  failing?: string[];
  /** The PR is a draft. */
  draft?: true;
  /** The PR is merged or closed. */
  over?: true;
}

export function gradeChecks(facts: Pick<PrLaneFacts, 'state' | 'headRefOid' | 'checksHeadOid' | 'checks' | 'checksTruncated'> & { isDraft?: boolean }): ChecksGrade {
  const headSha = facts.headRefOid;
  const graded = ((): ChecksGrade => {
    if (facts.checksHeadOid && facts.checksHeadOid !== headSha) return { grade: 'pending', headSha };
    const required = facts.checks.filter((c) => c.isRequired === true);
    const counted = required.length > 0 ? required : facts.checks;
    if (counted.length === 0 && !facts.checksTruncated) return { grade: 'none', headSha };
    const failing = counted.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel').map((c) => c.name);
    if (failing.length > 0) return { grade: 'red', headSha, failing: [...new Set(failing)].slice(0, LEDGER_PR_GRADE_FAILING_MAX) };
    if (facts.checksTruncated || counted.some((c) => c.bucket === 'pending')) return { grade: 'pending', headSha };
    return { grade: 'green', headSha };
  })();
  if (facts.state !== 'OPEN') {
    return graded.grade === 'pending' || graded.grade === 'none' ? { grade: 'closed', headSha, over: true } : { ...graded, over: true };
  }
  return facts.isDraft === true ? { ...graded, draft: true } : graded;
}
