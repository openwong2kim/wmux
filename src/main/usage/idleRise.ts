// Idle rise: evidence for "my Claude usage went up while nothing was running".
//
// An account's 5h or 7d usage (the usage trail, usageTrail.ts) rose by at least
// IDLE_RISE_MIN_POINTS across a span in which no wmux pane that could be on
// that account had a running turn, and no paneless Claude run (Command Deck or
// bot brain, A2A worker, bot command reviewer) was going. Local only: the
// records stay in one file in wmux's data dir and are never sent anywhere.
//
// Never a false accusation, so everything uncertain counts as working:
//   - a running pane whose account is not known (restored over a restart,
//     local mode, WSL, a folder that is no registered account, a pane moved
//     to another account in place) holds every account;
//   - any paneless Claude run holds every account for its span;
//   - each working span is widened by SETTLE_MS on both sides (usage lands
//     after the turn that spent it, and a quiet turn can read idle briefly);
//   - nothing before this process started (+ SETTLE_MS) is judged: wmux was
//     not watching, so a restart mid-span ends the span;
//   - two trail samples more than MAX_GAP_MS apart break the span.
// An idle pane, whatever its account, holds nothing: a plain shell is not work.

import path from 'node:path';
import { atomicReadJSONSync, atomicWriteJSONSync } from '../../daemon/util/atomicWrite';
import { SAME_WINDOW_SLACK_SEC } from '../claude/usageMerge';
import { canonicalAccountFolder } from '../../shared/wslAccountHome';
import { agentRow } from '../../shared/agentIdentity';
import type { UsageTrailSample } from './usageTrail';
import type { IdleRiseRecord } from '../../shared/idleRise';

export type { IdleRiseRecord, IdleRiseWindow } from '../../shared/idleRise';

/** The smallest rise, in percentage points, that is recorded. */
export const IDLE_RISE_MIN_POINTS = 5;
/** Kept per account, newest first. */
export const IDLE_RISE_MAX_RECORDS = 50;
/** Working spans are widened by this on both sides. */
export const SETTLE_MS = 10 * 60 * 1000;
/** Two trail samples further apart than this are not one span. The trail
 *  writes only on change, so a quiet stretch has no samples; past this the
 *  rise could have happened anywhere in a long hole. */
export const MAX_GAP_MS = 6 * 60 * 60 * 1000;
/** A paneless run that never reported its end is closed after this (logged). */
export const BACKGROUND_RUN_MAX_MS = 6 * 60 * 60 * 1000;
/** Activity kept in memory: as far back as a span can reach. */
const ACTIVITY_KEEP_MS = 8 * 24 * 60 * 60 * 1000;

export const IDLE_RISE_FILENAME = 'usage-idle-rise.json';

/** A span in which something may have spent usage. `account` null = any account. */
export interface WorkSpan {
  start: number;
  /** null while it is still going. */
  end: number | null;
  account: string | null;
}

/** A pane's lifetime, for the "panes open" count. */
export interface PaneLife {
  account: string | null;
  open: number;
  close: number | null;
}

export interface DetectInput {
  account: string;
  samples: readonly UsageTrailSample[];
  work: readonly WorkSpan[];
  panes: readonly PaneLife[];
  /** When this process started watching. */
  watchedSince: number;
  minPoints?: number;
}

function sameReset(a: number, b: number): boolean {
  return Math.abs(a - b) <= SAME_WINDOW_SLACK_SEC;
}

function busyBetween(work: readonly WorkSpan[], account: string, from: number, to: number): boolean {
  return work.some((w) => (w.account === null || w.account === account)
    && w.start - SETTLE_MS <= to && (w.end === null || w.end + SETTLE_MS >= from));
}

function panesOpenBetween(panes: readonly PaneLife[], account: string, from: number, to: number): number {
  return panes.filter((p) => p.account === account && p.open <= to && (p.close === null || p.close >= from)).length;
}

/** Every idle rise in one account's trail. Pure: the same input gives the same
 *  records, so re-running it on each trail change updates rather than adds. */
export function detectIdleRises(input: DetectInput): IdleRiseRecord[] {
  const { account, samples, work, panes, watchedSince } = input;
  const minPoints = input.minPoints ?? IDLE_RISE_MIN_POINTS;
  const out: IdleRiseRecord[] = [];
  for (const window of ['5h', '7d'] as const) {
    const pct = (s: UsageTrailSample) => (window === '5h' ? s.s5 : s.s7);
    const reset = (s: UsageTrailSample) => (window === '5h' ? s.r5 : s.r7);
    let run: UsageTrailSample[] = [];
    const flush = () => {
      if (run.length >= 2) {
        const first = run[0];
        const last = run[run.length - 1];
        const points = pct(last) - pct(first);
        if (points >= minPoints) {
          // The tightest bracket the rise is proven inside: from the last
          // sample still at the starting value to the first at the end value.
          let i = 0;
          while (i + 1 < run.length && pct(run[i + 1]) === pct(first)) i++;
          let j = run.length - 1;
          while (j - 1 > i && pct(run[j - 1]) === pct(last)) j--;
          const from = run[i].t;
          const to = run[j].t;
          out.push({ account, window, from, to, points, resetSec: reset(first), panesOpen: panesOpenBetween(panes, account, from, to) });
        }
      }
      run = [];
    };
    for (const s of samples) {
      const prev = run[run.length - 1];
      const joins = !!prev
        && reset(s) > 0 && sameReset(reset(s), reset(prev))
        && s.t - prev.t <= MAX_GAP_MS
        && pct(s) >= pct(prev)
        && !busyBetween(work, account, prev.t, s.t);
      if (!joins) flush();
      // A sample wmux could not have watched up to cannot open a span.
      if (s.t < watchedSince + SETTLE_MS || reset(s) <= 0) continue;
      run.push(s);
    }
    flush();
  }
  return out;
}

/** Merge fresh detections into the stored list for one account: a record for
 *  the same window and reset whose span overlaps is the same rise, updated in
 *  place. Newest first, capped. */
export function mergeIdleRises(stored: readonly IdleRiseRecord[], fresh: readonly IdleRiseRecord[]): IdleRiseRecord[] {
  const kept = stored.filter((old) => !fresh.some((f) => f.window === old.window
    && sameReset(f.resetSec, old.resetSec) && f.from <= old.to && old.from <= f.to));
  return [...kept, ...fresh].sort((a, b) => b.to - a.to).slice(0, IDLE_RISE_MAX_RECORDS);
}

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/g;

/** An account's name with anything email-shaped hidden. */
export function labelWithoutEmail(name: string): string {
  return name.replace(EMAIL, '(email hidden)');
}

function isoMinute(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

/** The plain-text report "Copy details" puts on the clipboard (English: it goes into bug reports). */
export function idleRiseReport(record: IdleRiseRecord, accountLabel: string, wmuxVersion: string): string {
  return [
    'Claude usage rose while no wmux Claude agent was working on this account',
    `Account: ${labelWithoutEmail(accountLabel)}`,
    `Window: ${record.window === '5h' ? '5-hour' : '7-day'}`,
    `Span: ${isoMinute(record.from)} – ${isoMinute(record.to)}`,
    `Rise: ${record.points} percentage points`,
    `wmux panes open on this account: ${record.panesOpen}`,
    `wmux version: ${wmuxVersion}`,
    '',
    'Observed by wmux from its own usage readings: no wmux pane on this account had a running Claude turn and no wmux background Claude run was going during the span.',
    'This does not say what used it. Usage from outside wmux (another machine, another terminal, the web or desktop app) is possible.',
  ].join('\n');
}

/** The usage key a pane spawned with this env runs Claude on: 'default' with
 *  no CLAUDE_CONFIG_DIR (or the default folder), a registered Claude account's
 *  id when the folder is its own, otherwise null (not known). A WSL pane's
 *  home is not the Windows folder, so it is not known either. */
export function paneUsageAccount(
  env: Record<string, string | undefined>,
  accounts: ReadonlyArray<{ id: string; vendor: string; configDir: string }>,
  defaultConfigDir: string,
  wsl: boolean,
): string | null {
  if (wsl) return null;
  const name = Object.keys(env).find((k) => k.toUpperCase() === 'CLAUDE_CONFIG_DIR');
  const dir = name ? env[name]?.trim() : '';
  if (!dir) return 'default';
  const folder = canonicalAccountFolder(dir);
  if (folder === canonicalAccountFolder(defaultConfigDir)) return 'default';
  // Only an account whose agent keeps its sign-in in this variable (the registry row says).
  const signsInHere = (vendor: string) => {
    const spec = agentRow(vendor)?.setup?.loginStatus;
    return !!spec && 'accountEnv' in spec && spec.accountEnv === 'CLAUDE_CONFIG_DIR';
  };
  return accounts.find((a) => signsInHere(a.vendor) && canonicalAccountFolder(a.configDir) === folder)?.id ?? null;
}

// ─── Live tracker ────────────────────────────────────────────────────────────

interface IdleRiseFile {
  v: 1;
  records: Record<string, IdleRiseRecord[]>;
}

function isRecord(v: unknown): v is IdleRiseRecord {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  const n = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  return typeof r.account === 'string' && (r.window === '5h' || r.window === '7d')
    && n(r.from) && n(r.to) && n(r.points) && n(r.resetSec) && n(r.panesOpen);
}

function isIdleRiseFile(v: unknown): v is IdleRiseFile {
  if (typeof v !== 'object' || v === null) return false;
  const f = v as Record<string, unknown>;
  return f.v === 1 && typeof f.records === 'object' && f.records !== null && !Array.isArray(f.records);
}

interface PaneState {
  account: string | null;
  /** A known non-Claude agent: its turns do not spend Claude usage. */
  otherAgent: boolean;
  workingSince: number | null;
  /** The open turn ran Claude at some point: an agent change mid-turn never drops it. */
  sawClaude: boolean;
}

const CLAUDE_AGENT_NAME = 'Claude Code';
const WORKING_STATUSES: ReadonlySet<string> = new Set(['running', 'awaiting_input']);

export class IdleRiseTracker {
  private readonly panes = new Map<string, PaneState>();
  private readonly lives = new Map<string, PaneLife>();
  private closedLives: PaneLife[] = [];
  private work: WorkSpan[] = [];
  private readonly background = new Map<number, { start: number; account: string | null; label: string }>();
  private nextRunId = 1;
  private records = new Map<string, IdleRiseRecord[]>();
  private filePath: string | null = null;
  private listener: ((account: string) => void) | null = null;
  /** A rise is stored only once work that starts within SETTLE_MS of its end
   *  could have been seen: the last trail per account, judged again then. */
  private readonly lastTrail = new Map<string, readonly UsageTrailSample[]>();
  private readonly rejudge = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watchedSince: number;

  constructor(private readonly now: () => number = Date.now, private readonly log: (line: string) => void = (l) => console.warn(l)) {
    this.watchedSince = now();
  }

  /** Load and keep the records in this folder. */
  attach(dir: string): void {
    this.filePath = path.join(dir, IDLE_RISE_FILENAME);
    try {
      const file = atomicReadJSONSync(this.filePath, { validate: isIdleRiseFile });
      if (!file) return;
      for (const [account, list] of Object.entries(file.records)) {
        if (Array.isArray(list)) this.records.set(account, list.filter(isRecord).slice(0, IDLE_RISE_MAX_RECORDS));
      }
    } catch (err) {
      this.log(`[idleRise] load failed: ${String(err)}`);
    }
  }

  onChange(listener: ((account: string) => void) | null): void {
    this.listener = listener;
  }

  /** The account a pane was spawned on: a usage key, or null when unknown. */
  notePaneAccount(ptyId: string, account: string | null): void {
    const pane = this.pane(ptyId);
    pane.account = account;
    const life = this.lives.get(ptyId);
    if (life) life.account = account;
    else this.lives.set(ptyId, { account, open: this.now(), close: null });
  }

  /** The pane may now run on another account than it spawned on. */
  notePaneAccountUnknown(ptyId: string): void {
    const pane = this.panes.get(ptyId);
    if (!pane) return;
    // Its turn so far may have been on either: close it as "any account".
    if (pane.workingSince !== null) {
      this.work.push({ start: pane.workingSince, end: this.now(), account: null });
      pane.workingSince = this.now();
    }
    pane.account = null;
    const life = this.lives.get(ptyId);
    if (life) life.account = null;
  }

  /** One status that went through the status funnel (metadata.handler). */
  noteStatus(ptyId: string, status: string | undefined, agentName: string | undefined): void {
    const pane = this.pane(ptyId);
    if (agentName !== undefined) pane.otherAgent = agentName !== '' && agentName !== CLAUDE_AGENT_NAME;
    if (pane.workingSince !== null && !pane.otherAgent) pane.sawClaude = true;
    if (status === undefined) return;
    const working = WORKING_STATUSES.has(status);
    if (working && pane.workingSince === null) {
      pane.workingSince = this.now();
      pane.sawClaude = !pane.otherAgent;
    }
    else if (!working && pane.workingSince !== null) this.endWork(pane);
  }

  notePaneGone(ptyId: string): void {
    const pane = this.panes.get(ptyId);
    if (pane?.workingSince != null) this.endWork(pane);
    this.panes.delete(ptyId);
    const life = this.lives.get(ptyId);
    if (life) {
      life.close = this.now();
      this.closedLives.push(life);
      this.lives.delete(ptyId);
    }
  }

  /** A paneless Claude run started. Returns its end, safe to call more than once. */
  beginBackgroundRun(label: string): () => void {
    const id = this.nextRunId++;
    // Any account: a background launch can fall back to another sign-in.
    this.background.set(id, { start: this.now(), account: null, label });
    return () => {
      const run = this.background.get(id);
      if (!run) return;
      this.background.delete(id);
      this.work.push({ start: run.start, end: this.now(), account: run.account });
    };
  }

  /** Spans in which something may have spent usage, the running ones included. */
  workSpans(): WorkSpan[] {
    const now = this.now();
    for (const [id, run] of this.background) {
      if (now - run.start <= BACKGROUND_RUN_MAX_MS) continue;
      this.log(`[idleRise] background run "${run.label}" reported no end after ${BACKGROUND_RUN_MAX_MS / 3600000}h; closing it`);
      this.background.delete(id);
      this.work.push({ start: run.start, end: run.start + BACKGROUND_RUN_MAX_MS, account: run.account });
    }
    const cutoff = now - ACTIVITY_KEEP_MS;
    this.work = this.work.filter((w) => w.end === null || w.end >= cutoff);
    this.closedLives = this.closedLives.filter((l) => l.close === null || l.close >= cutoff);
    const live: WorkSpan[] = [];
    for (const pane of this.panes.values()) {
      if (pane.workingSince !== null && pane.sawClaude) live.push({ start: pane.workingSince, end: null, account: pane.account });
    }
    for (const run of this.background.values()) live.push({ start: run.start, end: null, account: run.account });
    return [...this.work, ...live];
  }

  /** Re-judge one account's trail (on every trail change for it). */
  noteTrail(account: string, samples: readonly UsageTrailSample[]): void {
    this.lastTrail.set(account, samples);
    const now = this.now();
    const found = detectIdleRises({
      account,
      samples,
      work: this.workSpans(),
      panes: [...this.closedLives, ...this.lives.values()],
      watchedSince: this.watchedSince,
    });
    const fresh = found.filter((r) => r.to + SETTLE_MS <= now);
    const unripe = found.filter((r) => r.to + SETTLE_MS > now);
    if (unripe.length > 0 && !this.rejudge.has(account)) {
      const at = Math.min(...unripe.map((r) => r.to + SETTLE_MS));
      const timer = setTimeout(() => {
        this.rejudge.delete(account);
        const latest = this.lastTrail.get(account);
        if (latest) this.noteTrail(account, latest);
      }, at - now + 1000);
      timer.unref?.();
      this.rejudge.set(account, timer);
    }
    if (fresh.length === 0) return;
    const before = this.records.get(account) ?? [];
    const next = mergeIdleRises(before, fresh);
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    this.records.set(account, next);
    this.save();
    this.listener?.(account);
  }

  /** Stored records, newest first, per account. */
  all(): Record<string, IdleRiseRecord[]> {
    return Object.fromEntries([...this.records].map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
  }

  private pane(ptyId: string): PaneState {
    let pane = this.panes.get(ptyId);
    if (!pane) {
      pane = { account: null, otherAgent: false, workingSince: null, sawClaude: false };
      this.panes.set(ptyId, pane);
    }
    return pane;
  }

  private endWork(pane: PaneState): void {
    if (pane.workingSince === null) return;
    if (pane.sawClaude) this.work.push({ start: pane.workingSince, end: this.now(), account: pane.account });
    pane.workingSince = null;
  }

  private save(): void {
    if (!this.filePath) return;
    try {
      atomicWriteJSONSync(this.filePath, { v: 1, records: Object.fromEntries(this.records) } satisfies IdleRiseFile);
    } catch (err) {
      this.log(`[idleRise] save failed: ${String(err)}`);
    }
  }
}

/** The process's tracker. Fed by the status funnel, the pane creates and the
 *  paneless Claude runs from the start; it judges trails once started. */
export const idleRiseTracker = new IdleRiseTracker();

/** Mark a paneless Claude run (Command Deck / bot brain, A2A worker, bot
 *  command reviewer). Call the returned end on every exit path; it is idempotent. */
export function trackBackgroundClaudeRun(label: string): () => void {
  return idleRiseTracker.beginBackgroundRun(label);
}

/** An SDK `query()` handle whose iteration is one paneless run: it begins at
 *  the call and ends when the iteration finishes, throws or is left (return),
 *  or the query's abort signal fires. Everything else on the handle passes through. */
export function trackedQueryHandle<H extends AsyncIterable<unknown>>(
  handle: H,
  end: () => void,
  signal?: AbortSignal,
): H {
  if (signal) {
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
  }
  return new Proxy(handle, {
    get(target, prop, receiver) {
      if (prop !== Symbol.asyncIterator) {
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      }
      return () => {
        const inner = target[Symbol.asyncIterator]();
        return {
          async next(...args: [] | [unknown]) {
            try {
              const r = await inner.next(...args);
              if (r.done) end();
              return r;
            } catch (err) {
              end();
              throw err;
            }
          },
          async return(value?: unknown) {
            end();
            return inner.return ? inner.return(value) : { done: true as const, value };
          },
          async throw(err?: unknown) {
            end();
            if (inner.throw) return inner.throw(err);
            throw err;
          },
          [Symbol.asyncIterator]() { return this; },
        };
      };
    },
  });
}

/** Wrap an SDK `query` function so each call is tracked as a paneless run. */
export function trackedQueryFn<P extends { options?: Record<string, unknown> }, H extends AsyncIterable<unknown>>(
  query: (params: P) => H,
  label: string,
): (params: P) => H {
  return (params) => {
    const end = trackBackgroundClaudeRun(label);
    let handle: H;
    try {
      handle = query(params);
    } catch (err) {
      end();
      throw err;
    }
    const abort = params.options?.abortController;
    return trackedQueryHandle(handle, end, abort instanceof AbortController ? abort.signal : undefined);
  };
}

/** A spawned Claude process is one paneless run, until it exits, closes or
 *  fails to start. Returns the end (idempotent) for a caller that gives up first. */
export function trackClaudeProcess(proc: { once(event: 'exit' | 'close' | 'error', fn: () => void): unknown }, label: string): () => void {
  const end = trackBackgroundClaudeRun(label);
  proc.once('exit', end);
  proc.once('close', end);
  proc.once('error', end);
  return end;
}
