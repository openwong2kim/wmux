// ─── Fix cycles on a red pull request (#1904) ───────────────────────────────
//
// A pane's PR that goes red is answered by a nudge to the agent that owns it
// (PrCiRouter → metadata.handler → prOwnerNotify). Without a limit, a PR that
// keeps failing is nudged after every push, forever. This counts the cycles
// per PR and, past "Fix cycles before asking you" (prFixCycleCap), stops the
// nudges and leaves the PR to the owner (its Inbox to-do, PrCiTodos).
//
// - A cycle is the poll's red on a new head of one PR, keyed by the PR's url.
//   A re-run that fails on the same head is the same cycle. A force-push, an
//   "Update branch" or a lane update is a new head, so it counts as one.
// - The verdict for a head is decided once and kept: two panes on one PR, or
//   a restart, read the saved verdict and count nothing again.
// - A head of no known commit is nudged and not counted.
// - Green, merged or closed, from any poll reading, resets the PR. A failed
//   lookup (no reading) changes nothing.
// - The count is a lower bound: the PR status poll caches a reading for up to
//   five minutes, so a head that went red and was replaced within that time
//   is never seen.
// - Kept in <wmux dir>/pr-fix-cycles.json, main its only writer, so a restart
//   neither resets a count nor nudges a paused PR again.

import * as fs from 'fs';
import { writeFileAtomic } from '../surfaces/safeWrite/atomicWrite';
import { PR_CI_TODO_CHECKS_MAX } from '../../shared/prCiTodo';
import { clampPrFixCycleCap } from '../../shared/prFixCycleCap';
import type { PrStatus } from '../../shared/types';

/** What the failing sink does with one red reading. */
export type FixCycleVerdict = 'nudge' | 'escalate' | 'quiet';

export interface FixCycleDecision {
  verdict: FixCycleVerdict;
  /** This call decided the head (false: an earlier one did, so its effects ran then). */
  fresh: boolean;
}

/** A PR whose nudges are paused, for its Inbox to-do. */
export interface PausedPr {
  url: string;
  prNumber: number;
  headSha: string;
  cycles: number;
  /** The required checks failing on that head, as the to-do last read them. */
  failing: string[];
  /** When nudging paused. */
  at: number;
}

const VERDICTS: readonly FixCycleVerdict[] = ['nudge', 'escalate', 'quiet'];
/** A PR not seen red for this long is dropped on load. */
export const PR_FIX_CYCLES_PRUNE_MS = 14 * 24 * 60 * 60_000;
/** The most PRs kept, the most recently updated first. */
export const PR_FIX_CYCLES_MAX_PRS = 200;
/** The most head verdicts one PR keeps: more than any cap allows. */
const HEADS_MAX = 32;
const SAVE_DEBOUNCE_MS = 1_000;

interface Entry {
  prNumber: number;
  cycles: number;
  /** Head sha → the verdict decided for it, oldest first. */
  verdicts: Record<string, FixCycleVerdict>;
  paused: boolean;
  /** The last red head. */
  headSha: string;
  failing: string[];
  pausedAt?: number;
  updatedAt: number;
}

interface FileShape {
  version: 1;
  prs: Record<string, Entry>;
}

export interface PrFixCyclesOptions {
  /** The store's file; null keeps it in memory (tests). */
  file: string | null;
  /** "Fix cycles before asking you": 0 turns the cap off. */
  cap: () => number;
  /** "Show pull request status": while off, nothing is counted or listed. */
  enabled: () => boolean;
  /** The paused list changed (the Inbox reads it again). */
  changed?: () => void;
  now?: () => number;
  write?: (file: string, text: string) => void;
  log?: (message: string) => void;
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

function readEntry(raw: unknown): Entry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const int = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  if (!int(r.prNumber) || !int(r.cycles) || typeof r.paused !== 'boolean' || typeof r.headSha !== 'string'
    || !isStringArray(r.failing) || typeof r.updatedAt !== 'number' || !r.verdicts || typeof r.verdicts !== 'object') return null;
  const verdicts: Record<string, FixCycleVerdict> = {};
  for (const [head, v] of Object.entries(r.verdicts as Record<string, unknown>).slice(-HEADS_MAX)) {
    if (VERDICTS.includes(v as FixCycleVerdict)) verdicts[head] = v as FixCycleVerdict;
  }
  return {
    prNumber: r.prNumber as number,
    cycles: r.cycles as number,
    verdicts,
    paused: r.paused,
    headSha: r.headSha,
    failing: r.failing.slice(0, PR_CI_TODO_CHECKS_MAX),
    ...(typeof r.pausedAt === 'number' ? { pausedAt: r.pausedAt } : {}),
    updatedAt: r.updatedAt,
  };
}

export class PrFixCycles {
  private prs = new Map<string, Entry>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** A change not written yet. */
  private dirty = false;
  private readonly now: () => number;

  constructor(private readonly opts: PrFixCyclesOptions) {
    this.now = opts.now ?? Date.now;
    this.load();
  }

  /** One red reading of a pane's PR: nudge its owner, ask the owner (escalate), or say nothing. */
  decide(url: string, prNumber: number, headSha: string | undefined): FixCycleDecision {
    const cap = clampPrFixCycleCap(this.opts.cap());
    if (!this.opts.enabled() || cap === 0 || !headSha) return { verdict: 'nudge', fresh: true };
    let entry = this.prs.get(url);
    const saved = entry?.verdicts[headSha];
    // A head nudged before the pause (a force-push back to it) stays quiet now.
    if (saved) return { verdict: saved === 'nudge' && entry?.paused && cap > 0 ? 'quiet' : saved, fresh: false };
    if (!entry) {
      entry = { prNumber, cycles: 0, verdicts: {}, paused: false, headSha, failing: [], updatedAt: this.now() };
      this.prs.set(url, entry);
    }
    entry.cycles += 1;
    let verdict: FixCycleVerdict = 'nudge';
    if (entry.paused) verdict = 'quiet';
    else if (entry.cycles >= cap) {
      verdict = 'escalate';
      entry.paused = true;
      entry.pausedAt = this.now();
    }
    entry.verdicts[headSha] = verdict;
    const heads = Object.keys(entry.verdicts);
    if (heads.length > HEADS_MAX) delete entry.verdicts[heads[0]];
    entry.prNumber = prNumber;
    if (entry.headSha !== headSha) entry.failing = [];
    entry.headSha = headSha;
    entry.updatedAt = this.now();
    this.trim();
    this.save();
    if (verdict !== 'nudge') this.opts.changed?.();
    return { verdict, fresh: true };
  }

  /** Any poll reading of a pane's PR: green, merged or closed resets its count.
   *  A paused PR that merges or closes stays paused, listed until you resume
   *  or dismiss it; green ends it, since its checks no longer fail. */
  observe(_ptyId: string, pr: PrStatus | null): void {
    if (!pr || !this.opts.enabled()) return;
    if (pr.checks !== 'passing' && pr.state !== 'merged' && pr.state !== 'closed') return;
    const entry = this.prs.get(pr.url);
    if (!entry) return;
    if (entry.paused && pr.checks !== 'passing') return;
    this.prs.delete(pr.url);
    this.save();
    if (entry.paused) this.opts.changed?.();
  }

  /** The required checks the to-do read failing on a PR head. */
  noteFailing(url: string, headSha: string, failing: readonly string[]): void {
    const entry = this.prs.get(url);
    if (!entry || entry.headSha !== headSha) return;
    const next = [...new Set(failing)].slice(0, PR_CI_TODO_CHECKS_MAX);
    if (next.join('\0') === entry.failing.join('\0')) return;
    entry.failing = next;
    this.save();
    if (entry.paused) this.opts.changed?.();
  }

  /** The PR's cycle count and whether its nudges are paused, if it is counted.
   *  With the cap at 0 nothing is paused: every red head is nudged again. */
  state(url: string): { cycles: number; paused: boolean } | undefined {
    if (!this.opts.enabled()) return undefined;
    const entry = this.prs.get(url);
    return entry ? { cycles: entry.cycles, paused: entry.paused && this.capOn() } : undefined;
  }

  /** The PRs whose nudges are paused, oldest pause first. */
  paused(): PausedPr[] {
    if (!this.opts.enabled() || !this.capOn()) return [];
    const out: PausedPr[] = [];
    for (const [url, e] of this.prs) {
      if (!e.paused) continue;
      out.push({ url, prNumber: e.prNumber, headSha: e.headSha, cycles: e.cycles, failing: [...e.failing], at: e.pausedAt ?? e.updatedAt });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  /** "Resume nudges": the count starts over. The paused PR, for its one nudge. */
  resume(url: string): PausedPr | undefined {
    const paused = this.paused().find((p) => p.url === url);
    if (!paused) return undefined;
    this.prs.delete(url);
    this.save();
    this.opts.changed?.();
    return paused;
  }

  /** "Dismiss": the count starts over, with no nudge. */
  dismiss(url: string): boolean {
    if (!this.prs.delete(url)) return false;
    this.save();
    this.opts.changed?.();
    return true;
  }

  /** Write a pending change now (shutdown, tests). */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.opts.file || !this.dirty) return;
    const prs: Record<string, Entry> = {};
    for (const [url, e] of this.prs) prs[url] = e;
    const body: FileShape = { version: 1, prs };
    try {
      (this.opts.write ?? writeFileAtomic)(this.opts.file, `${JSON.stringify(body)}\n`);
      // Only a write that landed is clean: a failed one is tried again.
      this.dirty = false;
    } catch (err) {
      this.opts.log?.(`[pr-fix-cycles] save failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private capOn(): boolean {
    return clampPrFixCycleCap(this.opts.cap()) > 0;
  }

  private save(): void {
    this.dirty = true;
    if (!this.opts.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  private load(): void {
    const file = this.opts.file;
    if (!file) return;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(text) as Partial<FileShape>;
      if (parsed.version !== 1 || !parsed.prs || typeof parsed.prs !== 'object') throw new Error('unknown shape');
      const cutoff = this.now() - PR_FIX_CYCLES_PRUNE_MS;
      for (const [url, raw] of Object.entries(parsed.prs)) {
        const entry = readEntry(raw);
        if (entry && entry.updatedAt >= cutoff) this.prs.set(url, entry);
      }
      this.trim();
    } catch (err) {
      // Kept aside for a look, and the counts start over.
      const aside = `${file}.corrupt-${this.now()}`;
      try { fs.renameSync(file, aside); } catch { /* left in place */ }
      this.opts.log?.(`[pr-fix-cycles] ${file} could not be read (${err instanceof Error ? err.message : String(err)}); moved to ${aside}`);
      this.prs.clear();
    }
  }

  private trim(): void {
    if (this.prs.size <= PR_FIX_CYCLES_MAX_PRS) return;
    const byAge = [...this.prs.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [url] of byAge.slice(0, this.prs.size - PR_FIX_CYCLES_MAX_PRS)) this.prs.delete(url);
  }
}

/** The failing sink's effects, by verdict: a nudge does what every red did
 *  before the cap (the bus event a brain workspace reads, and the owner pane's
 *  line); the first escalation asks the owner instead; anything else says nothing. */
export function routeCiFailing<E extends { url: string; prNumber: number; headSha?: string }>(
  cycles: Pick<PrFixCycles, 'decide'> | null,
  e: E,
  effects: { nudge: (e: E) => void; escalate: (e: E) => void },
): FixCycleVerdict {
  const { verdict, fresh } = cycles?.decide(e.url, e.prNumber, e.headSha) ?? { verdict: 'nudge' as const, fresh: true };
  if (verdict === 'nudge') effects.nudge(e);
  else if (verdict === 'escalate' && fresh) effects.escalate(e);
  return verdict;
}
