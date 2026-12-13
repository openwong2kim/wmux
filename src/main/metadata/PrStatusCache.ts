import { prStatusEnabled } from './prStatusSetting';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PrStatus } from '../../shared/types';
import { normalizeWorktreePath } from '../../shared/workTask';
import { getExecEnv } from '../../shared/execEnv';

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
/** Cache ceiling — evicts oldest entries; sized far above realistic pane counts. */
const MAX_ENTRIES = 256;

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
  const rollup = json.statusCheckRollup;
  if (Array.isArray(rollup) && rollup.length > 0) {
    let failing = false;
    let pending = false;
    for (const c of rollup) {
      const conclusion = (c.conclusion ?? c.state ?? '').toUpperCase();
      const status = (c.status ?? '').toUpperCase();
      if (conclusion === 'FAILURE' || conclusion === 'TIMED_OUT' || conclusion === 'CANCELLED' || conclusion === 'ERROR') {
        failing = true;
      } else if (conclusion === 'PENDING' || (status && status !== 'COMPLETED')) {
        pending = true;
      }
    }
    checks = failing ? 'failing' : pending ? 'pending' : 'passing';
  }
  const status: PrStatus = { number: json.number, state, checks, url: json.url };
  if ((json.mergeable ?? '').toUpperCase() === 'CONFLICTING') status.conflicting = true;
  if (typeof json.headRefOid === 'string' && /^[0-9a-f]{7,64}$/i.test(json.headRefOid)) status.headSha = json.headRefOid;
  return status;
}

export class PrStatusCache {
  private cache = new Map<string, CacheEntry>();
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
    const entry = this.cache.get(key);
    if (entry) {
      if (entry.pending) return entry.pending;
      if (now - entry.fetchedAt < TTL_MS) return entry.value;
    }

    const pending = this.fetch(cwd)
      .then(({ value, failed }) => {
        this.cache.set(key, { value, failed, fetchedAt: this.now(), pending: null });
        return value;
      })
      .catch(() => {
        this.cache.set(key, { value: null, failed: true, fetchedAt: this.now(), pending: null });
        return null;
      });
    this.cache.set(key, {
      value: entry?.value ?? null,
      fetchedAt: entry?.fetchedAt ?? 0,
      pending,
    });
    this.evictIfNeeded();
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
    return { pr: null, failed: gone || this.cache.get(cacheKey(cwd, branch))?.failed === true };
  }

  /** Whether the last lookup for this checkout failed (gh missing, network,
   *  auth) rather than finding no PR: a null from `get` then says nothing. */
  lookupFailed(cwd: string, branch: string): boolean {
    if (this.ghMissingAt !== null && this.now() - this.ghMissingAt < TTL_MS) return true;
    return this.cache.get(cacheKey(cwd, branch))?.failed === true;
  }

  /** Drop a single cache entry (used when the branch changes so the next poll refetches). */
  invalidate(cwd: string, branch: string): void {
    this.cache.delete(cacheKey(cwd, branch));
  }

  clear(): void {
    this.cache.clear();
  }

  private evictIfNeeded(): void {
    while (this.cache.size > MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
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
