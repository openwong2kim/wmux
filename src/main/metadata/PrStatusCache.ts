import { prStatusEnabled } from './prStatusSetting';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PrStatus } from '../../shared/types';
import { normalizeWorktreePath } from '../../shared/workTask';
import { getExecEnv } from '../../shared/execEnv';
import { BoundedRevalidatingStore } from '../cache/boundedRevalidatingStore';

const execFileAsync = promisify(execFile);

/**
 * X1 — PR status for the current branch via the GitHub CLI.
 *
 * Frozen contract (schema-freeze §2): `pr` comes from a main-process gh
 * cache with a 5 min TTL, and is silently absent when `gh` is not installed
 * or the branch has no PR. Never throws; never prompts (GH_PROMPT_DISABLED).
 *
 * Cache key is `cwd + branch` — the same branch checked out in two repos
 * (or two worktrees) resolves independently, while repeated lookups from
 * the metadata poll collapse onto one gh subprocess per TTL window.
 */

/**
 * Cache key = normalized cwd + NUL + branch. Normalizing the cwd (J3 F5) folds
 * Windows path-casing / separator / trailing-slash variance so a PR-creation
 * `invalidate(worktreePath, branch)` reliably hits the same entry the metadata
 * poll's `get(cwd, branch)` created — otherwise `C:\a` vs `c:/a/` miss and the
 * stale 5-min entry survives (CX8). The raw cwd is still what `fetch` runs gh in.
 */
function cacheKey(cwd: string, branch: string): string {
  return `${normalizeWorktreePath(cwd)}\0${branch}`;
}

const TTL_MS = 5 * 60 * 1000;
const GH_TIMEOUT_MS = 10_000;

interface CacheEntry {
  value: PrStatus | null;
  /** The last fetch failed (network, auth, timeout) rather than finding no PR. */
  failed?: boolean;
  fetchedAt: number;
  /** In-flight fetch, shared by concurrent callers within the same window. */
  pending: Promise<PrStatus | null> | null;
}

interface GhPrViewJson {
  number?: number;
  state?: string;       // "OPEN" | "MERGED" | "CLOSED"
  isDraft?: boolean;
  url?: string;
  mergeable?: string;   // "MERGEABLE" | "CONFLICTING" | "UNKNOWN"
  headRefOid?: string;
  statusCheckRollup?: Array<{
    status?: string;     // "COMPLETED" | "IN_PROGRESS" | "QUEUED" | ...
    conclusion?: string; // "SUCCESS" | "FAILURE" | "NEUTRAL" | ...
    state?: string;      // StatusContext variant: "SUCCESS" | "FAILURE" | "PENDING"
  }> | null;
}

/** Map a gh JSON payload onto the frozen PrStatus shape. Exported for tests. */
export function mapGhPrView(json: GhPrViewJson): PrStatus | null {
  if (typeof json.number !== 'number' || typeof json.url !== 'string') return null;
  const rawState = (json.state ?? '').toUpperCase();
  const state: PrStatus['state'] =
    rawState === 'MERGED' ? 'merged'
    : rawState === 'CLOSED' ? 'closed'
    : json.isDraft ? 'draft'
    : 'open';

  let checks: PrStatus['checks'] = null;
  let cancelledAlone: PrStatus['cancelled'];
  const rollup = json.statusCheckRollup;
  if (Array.isArray(rollup) && rollup.length > 0) {
    let failing = false;
    let cancelled = false;
    let pending = false;
    // Beside a cancelled check: one that runs (not one that waits for a person),
    // and one that ended badly in another way.
    let running = false;
    let bad = false;
    for (const c of rollup) {
      const conclusion = (c.conclusion ?? c.state ?? '').toUpperCase();
      const status = (c.status ?? '').toUpperCase();
      if (conclusion === 'FAILURE' || conclusion === 'TIMED_OUT' || conclusion === 'ERROR') {
        failing = true;
      } else if (conclusion === 'CANCELLED') {
        cancelled = true;
      } else if (conclusion === 'PENDING' || (status && status !== 'COMPLETED')) {
        pending = true;
        if (status !== 'WAITING') running = true;
      } else if (conclusion === 'STARTUP_FAILURE' || conclusion === 'ACTION_REQUIRED' || conclusion === 'STALE') {
        bad = true;
      }
    }
    checks = failing || cancelled ? 'failing' : pending ? 'pending' : 'passing';
    if (cancelled && !failing && !bad) cancelledAlone = running ? 'running' : 'settled';
  }
  const status: PrStatus = { number: json.number, state, checks, url: json.url };
  if (cancelledAlone) status.cancelled = cancelledAlone;
  if ((json.mergeable ?? '').toUpperCase() === 'CONFLICTING') status.conflicting = true;
  if (typeof json.headRefOid === 'string' && /^[0-9a-f]{7,64}$/i.test(json.headRefOid)) status.headSha = json.headRefOid;
  return status;
}

export class PrStatusCache {
  /**
   * The bound, FIFO eviction and the identity guard on settled writes live in
   * the store, shared with GitSyncStatusCache. What stays here is this cache's
   * own policy: callers await the fetch, and a failed fetch is a real answer
   * (null) cached for the TTL like any other. `ghMissingAt` stays outside the
   * store: it is process-wide and latched inside `fetch`, so an ENOENT that
   * settles after an `invalidate` still latches.
   */
  private store = new BoundedRevalidatingStore<CacheEntry>();
  /** When gh last failed with ENOENT; lookups stay silent until TTL_MS later, then reprobe. */
  private ghMissingAt: number | null = null;

  constructor(
    private now: () => number = Date.now,
    private exec: (
      cmd: string,
      args: string[],
      opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
    ) => Promise<{ stdout: string }> = execFileAsync,
    private enabled: () => boolean = prStatusEnabled,
  ) {}

  /**
   * PR status for the branch checked out at `cwd`. Resolves null on every
   * failure path (gh missing, not a repo, no PR, auth error) — quiet
   * absence is the contract. `branch` is only a cache-key component; gh
   * itself resolves the PR from the checkout.
   */
  async get(cwd: string, branch: string, opts: { requested?: boolean } = {}): Promise<PrStatus | null> {
    // Settings › Git safety "Show pull request status" off: the background
    // lookups run no `gh`. A lookup the user asked for (the Git page's ship
    // actions, `requested`) still runs.
    if (!opts.requested && !this.enabled()) return null;
    const now = this.now();
    if (this.ghMissingAt !== null && now - this.ghMissingAt < TTL_MS) return null;
    const key = cacheKey(cwd, branch);
    const entry = this.store.peek(key);
    if (entry) {
      if (entry.pending) return entry.pending;
      if (now - entry.fetchedAt < TTL_MS) return entry.value;
    }

    // The entry this fetch belongs to. Held by reference so the settle below
    // can be refused if the map has moved on — the PR-creation `invalidate`,
    // a `clear`, or an eviction, any of which can land while gh runs.
    const next: CacheEntry = {
      value: entry?.value ?? null,
      fetchedAt: entry?.fetchedAt ?? 0,
      pending: null,
    };
    // Installed before the fetch starts, so the entry the settle matches against
    // always exists by then.
    this.store.insert(key, next);
    const pending = (async () => {
      // `fetch` already resolves on every failure path; the catch is a belt on
      // top of that, not a second error rule.
      const { value, failed } = await this.fetch(cwd).catch(() => ({ value: null, failed: true }));
      // Clock read stays outside the mutate, so the mutate is assignments only
      // and cannot throw (this cache's contract is that it never throws).
      const fetchedAt = this.now();
      this.store.settle(key, next, (slot) => {
        slot.value = value;
        slot.failed = failed;
        slot.fetchedAt = fetchedAt;
        slot.pending = null;
      });
      return value;
    })();
    next.pending = pending;
    return pending;
  }

  /**
   * `get` plus whether the null it may return is a failed lookup (gh missing,
   * network, auth) rather than a branch with no PR. A caller that tracks PR
   * transitions keeps its last observation on `failed`.
   */
  async observe(cwd: string, branch: string): Promise<{ pr: PrStatus | null; failed: boolean }> {
    const pr = await this.get(cwd, branch);
    if (pr) return { pr, failed: false };
    const gone = this.ghMissingAt !== null && this.now() - this.ghMissingAt < TTL_MS;
    return { pr: null, failed: gone || this.store.peek(cacheKey(cwd, branch))?.failed === true };
  }

  /** Whether the last lookup for this checkout failed (gh missing, network,
   *  auth) rather than finding no PR: a null from `get` then says nothing. */
  lookupFailed(cwd: string, branch: string): boolean {
    if (this.ghMissingAt !== null && this.now() - this.ghMissingAt < TTL_MS) return true;
    return this.store.peek(cacheKey(cwd, branch))?.failed === true;
  }

  /** Drop a single cache entry (used when the branch changes so the next poll refetches). */
  invalidate(cwd: string, branch: string): void {
    this.store.drop(cacheKey(cwd, branch));
  }

  clear(): void {
    this.store.clear();
  }

  private async fetch(cwd: string): Promise<{ value: PrStatus | null; failed: boolean }> {
    try {
      const { stdout } = await this.exec(
        process.platform === 'win32' ? 'gh.exe' : 'gh',
        ['pr', 'view', '--json', 'number,state,isDraft,url,mergeable,statusCheckRollup,headRefOid'],
        {
          cwd,
          timeout: GH_TIMEOUT_MS,
          // Force non-interactive: gh must never block the metadata poll on
          // a login prompt or pager. getExecEnv() so a Dock-launched macOS app
          // still finds a Homebrew-installed gh.
          env: { ...getExecEnv(), GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' },
          windowsHide: true,
        },
      );
      this.ghMissingAt = null;
      return { value: mapGhPrView(JSON.parse(stdout) as GhPrViewJson), failed: false };
    } catch (err) {
      // ENOENT = gh not installed → silent for TTL_MS, then probe again
      // (gh may be installed while wmux is running).
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.ghMissingAt = this.now();
      }
      // "no pull requests found" exits 1 — also lands here. Quiet absence,
      // told apart from a failed lookup for callers that track transitions.
      const e = err as { stderr?: unknown; message?: unknown };
      const text = `${typeof e?.stderr === 'string' ? e.stderr : ''} ${typeof e?.message === 'string' ? e.message : ''}`;
      return { value: null, failed: !/no (open )?pull requests? found/i.test(text) };
    }
  }
}

/** Process-wide singleton — one TTL window shared by every caller. */
export const prStatusCache = new PrStatusCache();
