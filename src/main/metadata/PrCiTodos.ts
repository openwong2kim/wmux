// ─── Failing required checks on the panes' PRs, kept as Inbox to-dos ────────
//
// PrCiRouter fires once on the red edge; a to-do is level state, so this
// keeps its own record, fed on every poll observation of every pane:
// - one to-do per PR head (`url@head`), however many panes show the PR;
// - a pane whose PR is open with failing checks owns its head's to-do; a red
//   head's required checks are read (`lookup`, the merge lane's GraphQL read
//   with isRequired) on first sight and again every few minutes while it
//   stays red, and a head with no failing required check lists no to-do;
// - green checks, a merged or closed PR, another branch or PR, or a closed
//   pane takes the pane off; a to-do with no pane left goes, unless its PR's
//   nudges are paused (PrFixCycles): that one stays, with its cycle count,
//   until you resume the nudges or dismiss it;
// - a failed PR lookup changes nothing (the poll does not call `note`);
// - a task's report whose PR main graded red (prGradeHost) lists that head
//   too, with no pane (`noteGraded`; no fix cycle counted): it goes when a
//   pane shows the PR on another head, not red, merged or closed, or on
//   Dismiss;
// - with "Show pull request status" off, nothing is listed.
// Never throws into the poll.

import { PR_CI_TODO_CHECKS_MAX, prCiTodoKey, type PrCiTodo } from '../../shared/prCiTodo';
import type { PrStatus } from '../../shared/types';
import type { PrFixCycles } from './PrFixCycles';

/** The fix-cycle counts the to-dos show (PrFixCycles), and where a head's
 *  failing required checks are kept for a paused PR no pane shows. */
export type FixCycleView = Pick<PrFixCycles, 'state' | 'paused' | 'noteFailing'>;

/** The failing required check names on the PR's head: an empty list when
 *  none fails, null when they could not be read. */
export type RequiredFailingLookup = (pr: { ptyId: string; url: string; number: number; headSha: string }) => Promise<string[] | null>;

/** A red head whose required checks could not be read is read again after this. */
export const PR_CI_LOOKUP_RETRY_MS = 60_000;
/** A red head that was read is read again after this, while it stays red:
 *  a required check can still fail, or a re-run pass, on the same head. */
export const PR_CI_RECHECK_MS = 5 * 60_000;
const MAX_TODOS = 100;
const MAX_GRADED = 50;

interface Graded {
  prNumber: number;
  headSha: string;
  failing: string[];
  taskTitle: string;
  at: number;
}

interface Head {
  url: string;
  prNumber: number;
  headSha: string;
  /** The panes showing this head red, in the order they were seen. */
  panes: string[];
  /** Undefined until read; [] when no required check fails. */
  failing?: string[];
  readAt?: number;
  reading?: boolean;
  at: number;
}

export class PrCiTodos {
  private heads = new Map<string, Head>();
  /** The head key each pane shows red, if any. */
  private byPane = new Map<string, string>();
  /** Red grades of reported PRs, by PR URL. */
  private graded = new Map<string, Graded>();

  constructor(
    private readonly lookup: RequiredFailingLookup,
    /** Tell the window the list changed. */
    private readonly changed: () => void,
    private readonly enabled: () => boolean,
    private readonly now: () => number = Date.now,
    private readonly cycles: FixCycleView | null = null,
  ) {}

  /** One pane's PR as the poll read it (null: the pane shows no PR). */
  note(ptyId: string, pr: PrStatus | null): void {
    const red = pr && (pr.state === 'open' || pr.state === 'draft') && pr.checks === 'failing' && pr.headSha && pr.url
      ? prCiTodoKey(pr.url, pr.headSha) : null;
    const before = this.byPane.get(ptyId);
    let dirty = false;
    const g = pr?.url ? this.graded.get(pr.url) : undefined;
    if (pr && g && (pr.headSha !== g.headSha || pr.checks !== 'failing' || (pr.state !== 'open' && pr.state !== 'draft'))) {
      this.graded.delete(pr.url);
      dirty = true;
    }
    if (before && before !== red) dirty = this.drop(ptyId, before) || dirty;
    if (red && pr && pr.headSha) {
      this.byPane.set(ptyId, red);
      let head = this.heads.get(red);
      if (!head) {
        head = { url: pr.url, prNumber: pr.number, headSha: pr.headSha, panes: [], at: this.now() };
        this.heads.set(red, head);
        this.trim();
      }
      if (!head.panes.includes(ptyId)) {
        head.panes.push(ptyId);
        dirty = dirty || (head.failing?.length ?? 0) > 0;
      }
      this.maybeRead(red, head, ptyId);
    } else {
      this.byPane.delete(ptyId);
    }
    if (dirty) this.changed();
  }

  /** A task's reported PR, graded red by main: listed until a pane shows it
   *  otherwise, or Dismiss. A newer head replaces an older one. */
  noteGraded(pr: { url: string; prNumber: number; headSha: string; failing: string[]; taskTitle: string }): void {
    const before = this.graded.get(pr.url);
    if (before && before.headSha === pr.headSha && before.failing.join('\0') === pr.failing.join('\0')) return;
    this.graded.delete(pr.url);
    this.graded.set(pr.url, {
      prNumber: pr.prNumber, headSha: pr.headSha, failing: pr.failing.slice(0, PR_CI_TODO_CHECKS_MAX),
      taskTitle: pr.taskTitle, at: before?.headSha === pr.headSha ? before.at : this.now(),
    });
    while (this.graded.size > MAX_GRADED) this.graded.delete(this.graded.keys().next().value as string);
    this.changed();
  }

  /** Dismiss a graded PR's to-do: true when there was one. */
  dismissGraded(url: string): boolean {
    if (!this.graded.delete(url)) return false;
    this.changed();
    return true;
  }

  /** The pane closed or moved to another checkout. */
  forget(ptyId: string): void {
    const key = this.byPane.get(ptyId);
    if (key && this.drop(ptyId, key)) this.changed();
  }

  list(): PrCiTodo[] {
    if (!this.enabled()) return [];
    const out: PrCiTodo[] = [];
    for (const [key, h] of this.heads) {
      if (h.panes.length === 0) continue;
      const counted = this.cycles?.state(h.url);
      // A paused PR is listed even before its failing checks are read.
      if (!counted?.paused && (!h.failing || h.failing.length === 0)) continue;
      out.push({
        key, prNumber: h.prNumber, url: h.url, headSha: h.headSha, failing: [...(h.failing ?? [])], ptyId: h.panes[0], at: h.at,
        ...(counted ? { cycles: counted.cycles, nudgesPaused: counted.paused } : {}),
      });
    }
    // Paused, and no pane shows it red now: still listed until resumed or dismissed.
    for (const p of this.cycles?.paused() ?? []) {
      if (out.some((t) => t.url === p.url)) continue;
      out.push({
        key: prCiTodoKey(p.url, p.headSha), prNumber: p.prNumber, url: p.url, headSha: p.headSha, failing: p.failing,
        ptyId: '', at: p.at, cycles: p.cycles, nudgesPaused: true,
      });
    }
    // Graded red from a task's report: a pane or paused row of the PR stands for it.
    for (const [url, g] of this.graded) {
      if (out.some((t) => t.url === url)) continue;
      out.push({
        key: prCiTodoKey(url, g.headSha), prNumber: g.prNumber, url, headSha: g.headSha, failing: [...g.failing],
        ptyId: '', at: g.at, reportedBy: g.taskTitle,
      });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  private drop(ptyId: string, key: string): boolean {
    this.byPane.delete(ptyId);
    const head = this.heads.get(key);
    if (!head) return false;
    head.panes = head.panes.filter((p) => p !== ptyId);
    const shown = (head.failing?.length ?? 0) > 0;
    if (head.panes.length === 0) this.heads.delete(key);
    return shown;
  }

  private maybeRead(key: string, head: Head, ptyId: string): void {
    if (head.reading) return;
    const now = this.now();
    if (head.readAt !== undefined) {
      const wait = head.failing === undefined ? PR_CI_LOOKUP_RETRY_MS : PR_CI_RECHECK_MS;
      if (now - head.readAt < wait) return;
    }
    head.reading = true;
    let got: Promise<string[] | null>;
    try {
      got = this.lookup({ ptyId, url: head.url, number: head.prNumber, headSha: head.headSha });
    } catch {
      got = Promise.resolve(null);
    }
    void got.catch(() => null).then((names) => {
      head.reading = false;
      head.readAt = this.now();
      if (this.heads.get(key) !== head) return;
      const before = head.failing;
      if (names) {
        head.failing = [...new Set(names)].slice(0, PR_CI_TODO_CHECKS_MAX);
        // The same read serves a paused PR's to-do once no pane shows it.
        this.cycles?.noteFailing(head.url, head.headSha, head.failing);
      }
      if ((before?.length ?? 0) > 0 || (head.failing?.length ?? 0) > 0) {
        if (before?.join('\0') !== head.failing?.join('\0')) this.changed();
      }
    });
  }

  private trim(): void {
    while (this.heads.size > MAX_TODOS) {
      const oldest = this.heads.keys().next().value as string;
      const head = this.heads.get(oldest);
      for (const p of head?.panes ?? []) this.byPane.delete(p);
      this.heads.delete(oldest);
    }
  }
}
