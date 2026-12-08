// Reviewing and merging a PR, and its CI, for the Git page's detail pane.
//
// Every call names the repo (`--repo host/owner/repo`, or the host and path
// for `gh api`) and runs with gh's whitelisted env (ghIssueEnv: no GH_REPO,
// no prompts, no pager, no colour). Reads go through the shared per-host
// rate-limit breaker and short TTL caches with one fetch in flight per key.
// The head, mergeability and checks come from ONE `gh pr view` (its
// statusCheckRollup is the head commit's), so a merge decision never mixes
// one commit's checks with another's head. A diff is kept only when the head
// was the same before and after reading it; threads are cached per head.
//
// Writes are tied to the head the person saw: the head is re-read right
// before writing and a different one is refused ("moved"). A review and a line
// comment name that commit to GitHub; a merge also asks GitHub to refuse any
// other head (--match-head-commit). Nothing here reruns CI by itself.
import { ghIssueEnv, splitRepoKey } from './GhIssueService';
import { capBody } from './GhPrService';
import { GhRateBreaker, ghRateBreaker, isRateLimitError } from './ghRateBreaker';
import { execWithInput, type ExecWithInputOptions } from './execWithInput';
import { DIFF_FILE_CAP_BYTES, DIFF_TOTAL_CAP_BYTES, parseUnifiedDiff } from '../../shared/diffParse';
import {
  cleanLogTail,
  mergeBlock,
  parseRunLink,
  type MergeBlock,
  type PrCheck,
  type PrCheckBucket,
  type PrChecksState,
  type PrCommentRequest,
  type PrFilesState,
  type PrLaneFacts,
  type PrMergeRequest,
  type PrReviewHead,
  type PrReviewRead,
  type PrReviewThread,
  type PrRunLog,
  type PrSubmitReviewRequest,
  type PrThreadsState,
  type PrWriteResult,
} from '../../shared/prReview';
import type { DonePrFacts } from '../../shared/companyDonePrCheck';

type Exec = (
  cmd: string,
  args: string[],
  opts: ExecWithInputOptions,
) => Promise<{ stdout: string; stderr?: string }>;

const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 60_000;
const GH_MAX_BUFFER = 16 * 1024 * 1024;
/** `gh api` reading the request's JSON body from stdin (`--input -`). */
const JSON_INPUT = ['--input', '-', '-H', 'Content-Type: application/json'];
const CHECKS_TTL_MS = 15_000;
const THREADS_TTL_MS = 30_000;
const LOG_TTL_MS = 60_000;
const MAX_ENTRIES = 64;
/** Threads and comments per thread read (more are marked as left out). */
const MAX_THREADS = 100;
const MAX_THREAD_COMMENTS = 50;

const HEAD_FIELDS = 'number,title,url,state,isDraft,headRefOid,headRefName,baseRefName,mergeable,mergeStateStatus,labels';
const STATE_FIELDS = `${HEAD_FIELDS},statusCheckRollup`;

const THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: ${MAX_THREADS}) {
        totalCount
        nodes {
          id isResolved isOutdated path line diffSide subjectType
          comments(first: ${MAX_THREAD_COMMENTS}) {
            totalCount
            nodes { databaseId body createdAt author { login } }
          }
        }
      }
    }
  }
}`;

/**
 * Moa's merge lane read (PrLaneFacts): state, head, author, merge evidence,
 * labels, changed files and the last commit's checks with `isRequired`, in one
 * answer. `isRequired` exists only in GraphQL, per PR. Never cached.
 */
export const LANE_PR_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number title state isDraft isCrossRepository mergeable mergeStateStatus
      headRefOid headRefName baseRefName baseRef { target { oid } }
      mergedAt mergeCommit { oid }
      author { login }
      labels(first: 50) { totalCount nodes { name } }
      files(first: 100) { totalCount nodes { path } }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                totalCount
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber: $number) }
                  ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: $number) }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/**
 * A company task's done check (shared/companyDonePrCheck.ts): state, head,
 * mergeability, review decision, the last commit's checks with `isRequired`
 * and the review threads, in one answer. A status's createdAt is read as its
 * startedAt, so a rerun can be told from the run before it. Never cached.
 */
export const DONE_PR_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state isDraft merged mergeCommit { oid }
      headRefOid baseRefName
      mergeable mergeStateStatus reviewDecision
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                totalCount
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion startedAt isRequired(pullRequestNumber: $number) }
                  ... on StatusContext { context state createdAt isRequired(pullRequestNumber: $number) }
                }
              }
            }
          }
        }
      }
      reviewThreads(first: ${MAX_THREADS}) { totalCount nodes { isResolved } }
    }
  }
}`;

class RateLimited extends Error {
  constructor(readonly retryAt: number) {
    super('GitHub rate limit');
  }
}

function errorText(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e?.stderr || e?.message || String(err)).trim().slice(0, 300);
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A PR's head from `gh pr view --json`. Null when it is not one. */
export function mapReviewHead(raw: unknown): PrReviewHead | null {
  const j = raw as Record<string, unknown> | null;
  if (!j || typeof j.number !== 'number' || typeof j.headRefOid !== 'string') return null;
  return {
    number: j.number,
    title: str(j.title),
    url: str(j.url),
    state: str(j.state),
    isDraft: j.isDraft === true,
    headRefOid: j.headRefOid,
    headRefName: str(j.headRefName),
    baseRefName: str(j.baseRefName),
    mergeable: str(j.mergeable) || 'UNKNOWN',
    mergeStateStatus: str(j.mergeStateStatus) || 'UNKNOWN',
    ...(Array.isArray(j.labels)
      ? { labels: (j.labels as unknown[]).map((l) => str((l as Record<string, unknown> | null)?.name)).filter(Boolean) }
      : {}),
    ...('author' in j ? { author: str((j.author as { login?: unknown } | null)?.login) || null } : {}),
    ...('mergedAt' in j ? { mergedAt: str(j.mergedAt) || null } : {}),
    ...('mergeCommit' in j ? { mergeCommitOid: str((j.mergeCommit as { oid?: unknown } | null)?.oid) || null } : {}),
  };
}

/** A check's bucket from its rollup entry: a CheckRun (status + conclusion)
 *  or a commit StatusContext (state). */
function rollupBucket(c: Record<string, unknown>): PrCheckBucket {
  if (c.__typename === 'StatusContext' || (typeof c.state === 'string' && c.status === undefined)) {
    const state = str(c.state);
    return state === 'SUCCESS' ? 'pass' : state === 'FAILURE' || state === 'ERROR' ? 'fail' : 'pending';
  }
  if (str(c.status) !== 'COMPLETED') return 'pending';
  switch (str(c.conclusion)) {
    case 'SUCCESS':
    case 'NEUTRAL':
      return 'pass';
    case 'SKIPPED':
      return 'skipping';
    case 'CANCELLED':
      return 'cancel';
    default:
      // FAILURE, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE, STALE.
      return 'fail';
  }
}

/** The head commit's checks from `statusCheckRollup`; anything malformed is dropped. */
export function mapRollup(raw: unknown): PrCheck[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((c): PrCheck[] => {
    const j = c as Record<string, unknown>;
    const name = str(j?.name) || str(j?.context);
    if (!name) return [];
    const link = str(j.detailsUrl) || str(j.targetUrl);
    const run = link ? parseRunLink(link) : null;
    return [{
      name,
      workflow: str(j.workflowName),
      bucket: rollupBucket(j),
      link,
      ...(str(j.startedAt) ? { startedAt: str(j.startedAt) } : {}),
      ...(str(j.completedAt) ? { completedAt: str(j.completedAt) } : {}),
      ...(run ? { runId: run.runId, ...(run.jobId ? { jobId: run.jobId } : {}) } : {}),
    }];
  });
}

/** The lane's facts from LANE_PR_QUERY's answer. Null when it is not a PR.
 *  A check node without a readable `isRequired` counts as not required. */
export function mapLaneFacts(raw: unknown): PrLaneFacts | null {
  const pr = (raw as { data?: { repository?: { pullRequest?: unknown } } })?.data?.repository?.pullRequest as Record<string, unknown> | null | undefined;
  if (!pr || typeof pr.number !== 'number' || typeof pr.headRefOid !== 'string') return null;
  type Conn = { totalCount?: unknown; nodes?: unknown };
  const nodesOf = (c: unknown): unknown[] => (Array.isArray((c as Conn | null)?.nodes) ? ((c as Conn).nodes as unknown[]) : []);
  const truncated = (c: unknown, read: number): boolean => {
    const total = (c as Conn | null)?.totalCount;
    // An unreadable count is not proof that everything was read.
    return typeof total !== 'number' || total > read;
  };
  const labelNodes = nodesOf(pr.labels);
  const labels = labelNodes.map((l) => str((l as { name?: unknown } | null)?.name)).filter(Boolean);
  const fileNodes = nodesOf(pr.files);
  const files = fileNodes.map((f) => str((f as { path?: unknown } | null)?.path)).filter(Boolean);
  const commit = (nodesOf(pr.commits)[0] as { commit?: Record<string, unknown> } | undefined)?.commit;
  const contexts = (commit?.statusCheckRollup as { contexts?: unknown } | null | undefined)?.contexts;
  const checkNodes = nodesOf(contexts);
  const checks = checkNodes.flatMap((n): PrCheck[] => {
    const check = mapRollup([n])[0];
    return check ? [{ ...check, isRequired: (n as { isRequired?: unknown }).isRequired === true }] : [];
  });
  return {
    number: pr.number,
    state: str(pr.state),
    isDraft: pr.isDraft === true,
    isCrossRepository: pr.isCrossRepository !== false,
    headRefOid: pr.headRefOid,
    headRefName: str(pr.headRefName),
    baseRefName: str(pr.baseRefName),
    // The base branch's tip now (PullRequest.baseRefOid can lag it).
    baseRefOid: str((pr.baseRef as { target?: { oid?: unknown } } | null)?.target?.oid) || null,
    author: str((pr.author as { login?: unknown } | null)?.login) || null,
    ...(str(pr.mergeStateStatus) ? { mergeStateStatus: str(pr.mergeStateStatus) } : {}),
    ...(typeof pr.title === 'string' ? { title: pr.title } : {}),
    ...(str(pr.mergeable) ? { mergeable: str(pr.mergeable) } : {}),
    mergedAt: str(pr.mergedAt) || null,
    mergeCommitOid: str((pr.mergeCommit as { oid?: unknown } | null)?.oid) || null,
    labels,
    labelsTruncated: truncated(pr.labels, labelNodes.length) || labels.length !== labelNodes.length,
    files,
    filesTruncated: truncated(pr.files, fileNodes.length) || files.length !== fileNodes.length,
    checksHeadOid: typeof commit?.oid === 'string' ? commit.oid : null,
    checks,
    // No rollup at all (no checks ever ran) reads as nothing truncated.
    checksTruncated: contexts === undefined || contexts === null ? false : truncated(contexts, checkNodes.length) || checks.length !== checkNodes.length,
  };
}

/** A done check's facts from DONE_PR_QUERY's answer, before the base branch's
 *  rules are read. Null when it is not a PR. A check node without a readable
 *  `isRequired` counts as not required. */
export function mapDonePr(raw: unknown): Omit<DonePrFacts, 'baseRequired' | 'baseRequiredUnread'> | null {
  const pr = (raw as { data?: { repository?: { pullRequest?: unknown } } })?.data?.repository?.pullRequest as Record<string, unknown> | null | undefined;
  if (!pr || typeof pr.headRefOid !== 'string') return null;
  type Conn = { totalCount?: unknown; nodes?: unknown };
  const nodesOf = (c: unknown): unknown[] => (Array.isArray((c as Conn | null)?.nodes) ? ((c as Conn).nodes as unknown[]) : []);
  const commit = (nodesOf(pr.commits)[0] as { commit?: Record<string, unknown> } | undefined)?.commit;
  const contexts = (commit?.statusCheckRollup as { contexts?: unknown } | null | undefined)?.contexts;
  const checkNodes = nodesOf(contexts);
  const checks = checkNodes.flatMap((n): PrCheck[] => {
    const node = n as { createdAt?: unknown; startedAt?: unknown; isRequired?: unknown } | null;
    // A status reports when it was created under its own key: one response key
    // cannot be nullable on a check run and non-null on a status.
    const check = mapRollup([node && node.startedAt === undefined && node.createdAt !== undefined ? { ...node, startedAt: node.createdAt } : n])[0];
    return check ? [{ ...check, isRequired: node?.isRequired === true }] : [];
  });
  const checksTotal = (contexts as Conn | null | undefined)?.totalCount;
  const threadNodes = nodesOf(pr.reviewThreads);
  const threadsTotal = (pr.reviewThreads as Conn | null | undefined)?.totalCount;
  return {
    state: str(pr.state),
    isDraft: pr.isDraft === true,
    merged: pr.merged === true,
    mergeCommitOid: str((pr.mergeCommit as { oid?: unknown } | null)?.oid) || null,
    headRefOid: pr.headRefOid,
    baseRefName: str(pr.baseRefName),
    mergeable: str(pr.mergeable) || 'UNKNOWN',
    mergeStateStatus: str(pr.mergeStateStatus) || 'UNKNOWN',
    reviewDecision: str(pr.reviewDecision),
    checksHeadOid: typeof commit?.oid === 'string' ? commit.oid : null,
    checks,
    // No rollup at all (no checks ever ran) reads as nothing truncated; an
    // unreadable count is not proof that everything was read.
    checksTruncated: contexts === undefined || contexts === null
      ? false
      : typeof checksTotal !== 'number' || checksTotal > checkNodes.length || checks.length !== checkNodes.length,
    threads: {
      total: typeof threadsTotal === 'number' ? threadsTotal : null,
      read: threadNodes.length,
      unresolved: threadNodes.filter((t) => (t as { isResolved?: unknown } | null)?.isResolved !== true).length,
    },
  };
}

/** Required check names from classic branch protection
 *  (GET repos/:o/:r/branches/:branch); none while it is not enforced. */
export function protectionRequiredChecks(raw: unknown): string[] {
  const rsc = (raw as { protection?: { required_status_checks?: unknown } } | null)?.protection?.required_status_checks as
    | { enforcement_level?: unknown; contexts?: unknown; checks?: unknown }
    | null
    | undefined;
  if (!rsc || rsc.enforcement_level === 'off') return [];
  const contexts = Array.isArray(rsc.contexts) ? rsc.contexts.map(str) : [];
  const checks = Array.isArray(rsc.checks) ? rsc.checks.map((c) => str((c as { context?: unknown } | null)?.context)) : [];
  return [...new Set([...contexts, ...checks])].filter(Boolean);
}

/** Required check names from the rulesets that apply to a branch
 *  (GET repos/:o/:r/rules/branches/:branch). */
export function rulesetRequiredChecks(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names = raw.flatMap((rule): string[] => {
    const r = rule as { type?: unknown; parameters?: { required_status_checks?: unknown } } | null;
    const list = r?.type === 'required_status_checks' ? r.parameters?.required_status_checks : undefined;
    return Array.isArray(list) ? list.map((c) => str((c as { context?: unknown } | null)?.context)) : [];
  });
  return [...new Set(names)].filter(Boolean);
}

/** Review threads from the GraphQL answer, comments capped; an outdated
 *  thread has no line. */
export function mapThreads(raw: unknown, headRefOid: string): PrThreadsState {
  const threadsNode = (raw as { data?: { repository?: { pullRequest?: { reviewThreads?: unknown } } } })
    ?.data?.repository?.pullRequest?.reviewThreads as { totalCount?: number; nodes?: unknown[] } | undefined;
  const nodes = Array.isArray(threadsNode?.nodes) ? threadsNode.nodes : [];
  let truncated = (threadsNode?.totalCount ?? 0) > nodes.length;
  const threads = nodes.flatMap((n): PrReviewThread[] => {
    const t = n as Record<string, unknown>;
    if (typeof t?.id !== 'string' || typeof t.path !== 'string') return [];
    const commentsNode = t.comments as { totalCount?: number; nodes?: unknown[] } | undefined;
    const cnodes = Array.isArray(commentsNode?.nodes) ? commentsNode.nodes : [];
    if ((commentsNode?.totalCount ?? 0) > cnodes.length) truncated = true;
    const comments = cnodes.flatMap((c) => {
      const cm = c as Record<string, unknown>;
      if (typeof cm?.databaseId !== 'number') return [];
      return [{
        id: cm.databaseId,
        author: str((cm.author as { login?: unknown } | null)?.login) || 'ghost',
        body: capBody(str(cm.body)).body,
        createdAt: str(cm.createdAt),
      }];
    });
    const subject = t.subjectType === 'FILE' ? 'file' : 'line';
    return [{
      id: t.id,
      path: t.path,
      subject,
      line: subject === 'line' && typeof t.line === 'number' ? t.line : null,
      side: t.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT',
      isResolved: t.isResolved === true,
      // As GitHub reports it.
      isOutdated: t.isOutdated === true,
      comments,
    }];
  });
  return { headRefOid, threads, truncated };
}

/** A PR diff within the size caps: whole files past the total cap are left
 *  out, a file past its own cap keeps its header only. */
export function capPrDiff(text: string): { files: PrFilesState['files']; truncated: boolean } {
  let truncated = false;
  let body = text;
  if (Buffer.byteLength(body, 'utf8') > DIFF_TOTAL_CAP_BYTES) {
    truncated = true;
    body = body.slice(0, DIFF_TOTAL_CAP_BYTES);
    const lastFile = body.lastIndexOf('\ndiff --git ');
    body = lastFile > 0 ? body.slice(0, lastFile + 1) : '';
  }
  const files = parseUnifiedDiff(body).files.map((f) => {
    // A pure rename or a binary change has no ---/+++ lines to name it.
    if (f.path === '(unknown)') f = { ...f, path: pathFromHeader(f.headerBlock) ?? f.path };
    const size = f.hunks.reduce((s, h) => s + h.bodyLines.join('\n').length, 0);
    if (size <= DIFF_FILE_CAP_BYTES) return f;
    truncated = true;
    return { ...f, hunks: [] };
  });
  return { files, truncated };
}

/** A file's path from its git header: the rename or copy target, else the
 *  `b/` side of `diff --git a/… b/…`. Null when neither is readable. */
export function pathFromHeader(headerBlock: string): string | null {
  const to = /^(?:rename|copy) to (.+)$/m.exec(headerBlock);
  if (to) return unquote(to[1]);
  const git = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+)"|b\/(.+))$/m.exec(headerBlock);
  const b = git?.[3] ?? git?.[4];
  return b ? unquote(b) : null;
}

/** A path git printed in C-style quotes (spaces, non-ASCII): the quotes and
 *  escapes removed, octal bytes decoded as UTF-8. */
function unquote(p: string): string {
  const s = p.replace(/^"|"$/g, '');
  if (!s.includes('\\')) return s;
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && /[0-7]{3}/.test(s.slice(i + 1, i + 4))) {
      bytes.push(parseInt(s.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (s[i] === '\\' && i + 1 < s.length) {
      const e = s[++i];
      bytes.push(...new TextEncoder().encode(e === 't' ? '\t' : e === 'n' ? '\n' : e));
    } else {
      bytes.push(...new TextEncoder().encode(s[i]));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

interface Cached<T> {
  value: T | null;
  at: number;
  pending: Promise<T> | null;
}

export class GhPrReviewService {
  private checksCache = new Map<string, Cached<PrChecksState>>();
  private threadsCache = new Map<string, Cached<PrThreadsState>>();
  private filesCache = new Map<string, PrFilesState>();
  private logCache = new Map<string, Cached<PrRunLog>>();
  private breaker: GhRateBreaker;

  constructor(
    private now: () => number = Date.now,
    private exec: Exec = execWithInput,
    breaker?: GhRateBreaker,
  ) {
    this.breaker = breaker ?? new GhRateBreaker(now);
  }

  /** `input`: written to gh's stdin (a body of any length; never argv). */
  private async gh(host: string, args: string[], cwd: string, write = false, input?: string): Promise<string> {
    const until = this.breaker.retryAt(host);
    if (until !== null) throw new RateLimited(until);
    try {
      const { stdout } = await this.exec(process.platform === 'win32' ? 'gh.exe' : 'gh', args, {
        cwd,
        timeout: write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
        env: ghIssueEnv(),
        windowsHide: true,
        maxBuffer: GH_MAX_BUFFER,
        input,
      });
      this.breaker.reset(host);
      return stdout;
    } catch (err) {
      if (isRateLimitError(err)) {
        this.breaker.trip(host);
        throw new RateLimited(this.breaker.retryAt(host) ?? this.now());
      }
      throw err;
    }
  }

  /** Read through a TTL cache with one fetch in flight per key. */
  private async cached<T>(cache: Map<string, Cached<T>>, key: string, ttl: number, force: boolean, fetch: () => Promise<T>): Promise<T> {
    const entry = cache.get(key);
    if (entry?.pending) return entry.pending;
    if (!force && entry?.value && this.now() - entry.at < ttl) return entry.value;
    const pending = fetch().finally(() => {
      const cur = cache.get(key);
      if (cur?.pending === pending) cur.pending = null;
    });
    cache.set(key, { value: entry?.value ?? null, at: entry?.at ?? 0, pending });
    const value = await pending;
    cache.set(key, { value, at: this.now(), pending: null });
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
    return value;
  }

  private forgetThreads(key: string, number: number): void {
    for (const k of [...this.threadsCache.keys()]) if (k.startsWith(`${key}#${number}@`)) this.threadsCache.delete(k);
  }

  private repo(key: string) {
    const parts = splitRepoKey(key);
    if (!parts) throw new Error(`not a GitHub owner/repo remote: ${key}`);
    return parts;
  }

  /** The head, mergeability and the head commit's checks, in one read. */
  private async readState(repoPath: string, key: string, number: number): Promise<PrChecksState> {
    const { host } = this.repo(key);
    const out = await this.gh(host, ['pr', 'view', String(number), '--repo', key, '--json', STATE_FIELDS], repoPath);
    const raw = JSON.parse(out) as { statusCheckRollup?: unknown };
    const head = mapReviewHead(raw);
    if (!head) throw new Error('could not read the pull request');
    return { head, checks: mapRollup(raw.statusCheckRollup) };
  }

  private async readHead(repoPath: string, key: string, number: number): Promise<PrReviewHead> {
    const { host } = this.repo(key);
    const out = await this.gh(host, ['pr', 'view', String(number), '--repo', key, '--json', HEAD_FIELDS], repoPath);
    const head = mapReviewHead(JSON.parse(out));
    if (!head) throw new Error('could not read the pull request');
    return head;
  }

  private async read<T>(run: () => Promise<T>): Promise<PrReviewRead<T>> {
    try {
      return { ok: true, value: await run() };
    } catch (err) {
      if (err instanceof RateLimited) return { ok: false, code: 'rate-limited', message: 'GitHub rate limit', retryAt: err.retryAt };
      return { ok: false, code: 'error', message: errorText(err) };
    }
  }

  private async write(run: () => Promise<PrWriteResult>): Promise<PrWriteResult> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof RateLimited) return { ok: false, code: 'rate-limited', message: 'GitHub rate limit', retryAt: err.retryAt };
      return { ok: false, code: 'error', message: errorText(err) };
    }
  }

  /** A refusal when the PR is not open, or its head is not `expectHead`. */
  private async moved(repoPath: string, key: string, number: number, expectHead: string): Promise<PrWriteResult | null> {
    const head = await this.readHead(repoPath, key, number);
    if (head.state !== 'OPEN') return { ok: false, code: 'blocked', reason: 'not-open', message: 'the pull request is not open' };
    return head.headRefOid === expectHead
      ? null
      : { ok: false, code: 'moved', message: 'the pull request has new commits since it was shown; review them first', headRefOid: head.headRefOid };
  }

  /** The PR's head, mergeability and checks, read together. */
  checks(repoPath: string, key: string, number: number, force = false): Promise<PrReviewRead<PrChecksState>> {
    return this.read(() => this.cached(this.checksCache, `${key}#${number}`, CHECKS_TTL_MS, force, () => this.readState(repoPath, key, number)));
  }

  /** The PR's changed files at its head (cached per head). */
  files(repoPath: string, key: string, number: number, headRefOid: string): Promise<PrReviewRead<PrFilesState>> {
    return this.read(async () => {
      const cacheKey = `${key}#${number}@${headRefOid}`;
      const hit = this.filesCache.get(cacheKey);
      if (hit) return hit;
      const { host } = this.repo(key);
      // gh pr diff reads the PR as it is now: a push during the read would
      // file one commit's diff under another, so the head is read on both
      // sides and a change discards the result.
      const before = await this.readHead(repoPath, key, number);
      const text = await this.gh(host, ['pr', 'diff', String(number), '--repo', key], repoPath);
      const after = await this.readHead(repoPath, key, number);
      if (after.headRefOid !== before.headRefOid) throw new Error('the pull request changed while its diff was read; reload');
      const value: PrFilesState = { headRefOid: before.headRefOid, ...capPrDiff(text) };
      this.filesCache.set(`${key}#${number}@${before.headRefOid}`, value);
      if (this.filesCache.size > MAX_ENTRIES) this.filesCache.delete(this.filesCache.keys().next().value as string);
      return value;
    });
  }

  /** The PR's review threads with their comments, cached per head (a new
   *  head reads them again). */
  threads(repoPath: string, key: string, number: number, headRefOid: string, force = false): Promise<PrReviewRead<PrThreadsState>> {
    return this.read(() => this.cached(this.threadsCache, `${key}#${number}@${headRefOid}`, THREADS_TTL_MS, force, async () => {
      const { host, owner, repo } = this.repo(key);
      const out = await this.gh(host, [
        'api', 'graphql', '--hostname', host,
        '-f', `query=${THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`,
      ], repoPath);
      return mapThreads(JSON.parse(out), headRefOid);
    }));
  }

  /** Moa's merge lane read (LANE_PR_QUERY): always fresh, never cached, so a
   *  lane predicate never runs on an answer older than this call. */
  laneFacts(repoPath: string, key: string, number: number): Promise<PrReviewRead<PrLaneFacts>> {
    return this.read(async () => {
      const { host, owner, repo } = this.repo(key);
      const out = await this.gh(host, [
        'api', 'graphql', '--hostname', host,
        '-f', `query=${LANE_PR_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`,
      ], repoPath);
      const facts = mapLaneFacts(JSON.parse(out));
      if (!facts) throw new Error('could not read the pull request');
      return facts;
    });
  }

  /**
   * A company task's done check of one PR (DONE_PR_QUERY), with an open PR's
   * base branch rules: the required check names from branch protection and
   * from rulesets. A rule source that cannot be read (no permission) adds no
   * names and is named in `baseRequiredUnread`; a rate limit fails the whole
   * read. Never cached.
   */
  donePrFacts(cwd: string, key: string, number: number): Promise<PrReviewRead<DonePrFacts>> {
    return this.read(async () => {
      const { host, owner, repo } = this.repo(key);
      const out = await this.gh(host, [
        'api', 'graphql', '--hostname', host,
        '-f', `query=${DONE_PR_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`,
      ], cwd);
      const pr = mapDonePr(JSON.parse(out));
      if (!pr) throw new Error('could not read the pull request');
      if (pr.state !== 'OPEN') return { ...pr, baseRequired: [], baseRequiredUnread: [] };
      // A branch name can hold a slash (release/4.0).
      const branch = encodeURIComponent(pr.baseRefName);
      const rules = async (source: string, path: string, names: (raw: unknown) => string[]) => {
        if (!pr.baseRefName) return { source, names: null };
        try {
          return { source, names: names(JSON.parse(await this.gh(host, ['api', '--hostname', host, path], cwd))) };
        } catch (err) {
          if (err instanceof RateLimited) throw err;
          return { source, names: null };
        }
      };
      const read = await Promise.all([
        rules('branch protection', `repos/${owner}/${repo}/branches/${branch}`, protectionRequiredChecks),
        rules('rulesets', `repos/${owner}/${repo}/rules/branches/${branch}?per_page=100`, rulesetRequiredChecks),
      ]);
      return {
        ...pr,
        baseRequired: [...new Set(read.flatMap((r) => r.names ?? []))],
        baseRequiredUnread: read.filter((r) => r.names === null).map((r) => r.source),
      };
    });
  }

  /** One GraphQL read for the factory repo watch (main/factory/repoWatch.ts
   *  owns the query and its mapping). Through the shared breaker; never
   *  cached. A string variable is sent raw (`-f`), a number typed (`-F`). */
  watchGraphql(repoPath: string, key: string, query: string, variables: Record<string, string | number> = {}): Promise<PrReviewRead<unknown>> {
    return this.read(async () => {
      const { host } = this.repo(key);
      const vars = Object.entries(variables).flatMap(([k, v]) => [typeof v === 'number' ? '-F' : '-f', `${k}=${v}`]);
      const out = await this.gh(host, ['api', 'graphql', '--hostname', host, '-f', `query=${query}`, ...vars], repoPath);
      return JSON.parse(out) as unknown;
    });
  }

  /** One REST read of a repository's issue and PR comments updated since
   *  `sinceIso`, oldest update first (the mention watch,
   *  githubMentionWatch.ts). Never cached; behind the same breaker. */
  watchComments(repoPath: string, key: string, sinceIso: string, perPage: number, page = 1): Promise<PrReviewRead<unknown>> {
    return this.read(async () => {
      const { host, owner, repo } = this.repo(key);
      const path = `repos/${owner}/${repo}/issues/comments?since=${encodeURIComponent(sinceIso)}&sort=updated&direction=asc&per_page=${perPage}&page=${page}`;
      const out = await this.gh(host, ['api', '--hostname', host, path], repoPath);
      return JSON.parse(out) as unknown;
    });
  }

  /** PRs merged since `sinceIso` (newest first, at most `limit`): the lane
   *  audit's read. Never cached. */
  mergedSince(repoPath: string, key: string, sinceIso: string, limit = 50): Promise<PrReviewRead<Array<{ number: number; title: string; mergedAt: string; headRefOid: string }>>> {
    return this.read(async () => {
      const { host } = this.repo(key);
      const out = await this.gh(host, [
        'pr', 'list', '--repo', key, '--state', 'merged', '--limit', String(limit),
        '--search', `merged:>=${sinceIso}`, '--json', 'number,title,mergedAt,headRefOid',
      ], repoPath);
      const raw = JSON.parse(out) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((r) => {
        const o = r as Record<string, unknown>;
        return typeof o.number === 'number' && typeof o.mergedAt === 'string' && typeof o.headRefOid === 'string'
          ? [{ number: o.number, title: str(o.title), mergedAt: o.mergedAt, headRefOid: o.headRefOid }]
          : [];
      });
    });
  }

  /** The PRs from `branch` merged into `base` (newest first, at most
   *  `limit`): the task gate's evidence that a bot task's work landed.
   *  `--head` also matches a fork's PR with the same branch name, so each
   *  carries its `cross` flag for the caller to drop. Never cached. */
  mergedOfBranch(repoPath: string, key: string, branch: string, base: string, limit = 20): Promise<PrReviewRead<Array<{ pr: number; base: string; headSha: string; cross: boolean }>>> {
    return this.read(async () => {
      const { host } = this.repo(key);
      for (const ref of [branch, base]) if (!ref || ref.startsWith('-')) throw new Error(`not a branch name: ${ref}`);
      const out = await this.gh(host, [
        'pr', 'list', '--repo', key, '--head', branch, '--base', base, '--state', 'merged',
        '--json', 'number,baseRefName,headRefOid,isCrossRepository', '--limit', String(limit),
      ], repoPath);
      const raw = JSON.parse(out) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.flatMap((r) => {
        const o = r as Record<string, unknown>;
        return typeof o.number === 'number' && typeof o.baseRefName === 'string' && typeof o.headRefOid === 'string'
          // Unreadable reads as a fork: the cautious side.
          ? [{ pr: o.number, base: o.baseRefName, headSha: o.headRefOid, cross: o.isCrossRepository !== false }]
          : [];
      });
    });
  }

  /** The repository's default branch on GitHub. Never cached (the caller
   *  keeps it). */
  defaultBranch(repoPath: string, key: string): Promise<PrReviewRead<string>> {
    return this.read(async () => {
      const { host } = this.repo(key);
      const out = await this.gh(host, ['repo', 'view', key, '--json', 'defaultBranchRef'], repoPath);
      const name = str((JSON.parse(out) as { defaultBranchRef?: { name?: unknown } | null } | null)?.defaultBranchRef?.name);
      if (!name) throw new Error('the repository has no default branch');
      return name;
    });
  }

  /** A comment on one line of the diff at the head the person saw. */
  comment(repoPath: string, key: string, number: number, req: PrCommentRequest): Promise<PrWriteResult> {
    return this.write(async () => {
      const refused = await this.moved(repoPath, key, number, req.expectHead);
      if (refused) return refused;
      const { host, owner, repo } = this.repo(key);
      const out = await this.gh(host, [
        'api', '--hostname', host, '-X', 'POST', `repos/${owner}/${repo}/pulls/${number}/comments`, ...JSON_INPUT,
      ], repoPath, true, JSON.stringify({ body: req.body, commit_id: req.expectHead, path: req.path, line: req.line, side: req.side }));
      this.forgetThreads(key, number);
      return { ok: true, ...urlOf(out) };
    });
  }

  /** A reply in an existing thread (to its first comment). */
  reply(repoPath: string, key: string, number: number, commentId: number, body: string): Promise<PrWriteResult> {
    return this.write(async () => {
      const { host, owner, repo } = this.repo(key);
      const out = await this.gh(host, [
        'api', '--hostname', host, '-X', 'POST', `repos/${owner}/${repo}/pulls/${number}/comments/${commentId}/replies`, ...JSON_INPUT,
      ], repoPath, true, JSON.stringify({ body }));
      this.forgetThreads(key, number);
      return { ok: true, ...urlOf(out) };
    });
  }

  /** Approve, request changes or comment, on the head the person saw. */
  submitReview(repoPath: string, key: string, number: number, req: PrSubmitReviewRequest): Promise<PrWriteResult> {
    return this.write(async () => {
      const refused = await this.moved(repoPath, key, number, req.expectHead);
      if (refused) return refused;
      const { host, owner, repo } = this.repo(key);
      const out = await this.gh(host, [
        'api', '--hostname', host, '-X', 'POST', `repos/${owner}/${repo}/pulls/${number}/reviews`, ...JSON_INPUT,
      ], repoPath, true, JSON.stringify({ event: req.event, commit_id: req.expectHead, ...(req.body ? { body: req.body } : {}) }));
      this.checksCache.delete(`${key}#${number}`);
      this.forgetThreads(key, number);
      return { ok: true, ...urlOf(out) };
    });
  }

  /**
   * Squash-merge with the subject and body given (an empty body stays empty:
   * no commit list, no trailers). Refused when the head is not the one shown,
   * or when the PR cannot merge now; GitHub is also told the head to expect.
   * `authorize`, when given, is asked last, right before the merge is sent:
   * a reason from it means nothing is written.
   */
  merge(repoPath: string, key: string, number: number, req: PrMergeRequest, authorize?: () => string | null): Promise<PrWriteResult> {
    return this.write(async () => {
      const state = await this.readState(repoPath, key, number);
      if (state.head.headRefOid !== req.expectHead) {
        return { ok: false, code: 'moved', message: 'the pull request has new commits since it was shown; review them first', headRefOid: state.head.headRefOid };
      }
      const block: MergeBlock | null = mergeBlock(state.head, state.checks);
      if (block) return { ok: false, code: 'blocked', reason: block, message: `the pull request cannot be merged now (${block})` };
      const denied = authorize?.() ?? null;
      if (denied) return { ok: false, code: 'invalid', message: `the merge is not authorized now (${denied})` };
      const { host } = this.repo(key);
      await this.gh(host, [
        'pr', 'merge', String(number), '--repo', key, '--squash',
        // `=` forms: a subject starting with "-" stays a value. The body goes
        // on stdin (an empty one still sets an empty body).
        `--subject=${req.subject}`, '--body-file', '-', `--match-head-commit=${req.expectHead}`,
      ], repoPath, true, req.body);
      this.checksCache.delete(`${key}#${number}`);
      return { ok: true, url: state.head.url };
    });
  }

  /**
   * Bring the PR's branch up to date with its base (a merge of the base into
   * it, as GitHub's "Update branch" does), only while its head is still
   * `expectHead`: checked here and sent as `expected_head_sha`, so GitHub
   * refuses a head that moved in between. Only the merge lane calls this.
   */
  updateBranch(repoPath: string, key: string, number: number, expectHead: string): Promise<PrWriteResult> {
    return this.write(async () => {
      const refused = await this.moved(repoPath, key, number, expectHead);
      if (refused) return refused;
      const { host, owner, repo } = this.repo(key);
      await this.gh(host, [
        'api', '--hostname', host, '-X', 'PUT', `repos/${owner}/${repo}/pulls/${number}/update-branch`,
        '-f', `expected_head_sha=${expectHead}`,
      ], repoPath, true);
      this.checksCache.delete(`${key}#${number}`);
      return { ok: true };
    });
  }

  /** The failed jobs' log of a run, as a capped plain-text tail. */
  runLog(repoPath: string, key: string, runId: string): Promise<PrReviewRead<PrRunLog>> {
    return this.read(() => this.cached(this.logCache, `${key}@${runId}`, LOG_TTL_MS, false, async () => {
      const { host } = this.repo(key);
      try {
        const out = await this.gh(host, ['run', 'view', runId, '--repo', key, '--log-failed'], repoPath);
        return { runId, ...cleanLogTail(out) };
      } catch (err) {
        // Bigger than the buffer: say so rather than read more of it.
        if ((err as { code?: unknown })?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(errorText(err))) {
          return { runId, text: '', truncated: true, tooLarge: true };
        }
        throw err;
      }
    }));
  }

  /** Rerun a run's failed jobs (an explicit request; never automatic). */
  rerunFailed(repoPath: string, key: string, runId: string): Promise<PrWriteResult> {
    return this.write(async () => {
      const { host } = this.repo(key);
      await this.gh(host, ['run', 'rerun', runId, '--failed', '--repo', key], repoPath, true);
      this.checksCache.clear();
      this.logCache.delete(`${key}@${runId}`);
      return { ok: true };
    });
  }
}

function urlOf(out: string): { url?: string } {
  try {
    const url = (JSON.parse(out) as { html_url?: unknown }).html_url;
    return typeof url === 'string' && /^https:\/\//.test(url) ? { url } : {};
  } catch {
    return {};
  }
}

export const ghPrReviewService = new GhPrReviewService(Date.now, execWithInput, ghRateBreaker);
