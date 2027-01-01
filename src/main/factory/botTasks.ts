// ─── A bot's tasks with their stage (FactoryBotRow.tasks) ──────────────────
//
// The Bots page shows each bot's workers. Their stage (shared/botTask.ts) is
// derived here from what main holds itself:
//   - the task ledger row (status, the system-recorded gate);
//   - the task's branch, from the daemon's mission list (cached: a task's
//     branch never changes);
//   - the pull request opened from that branch on the bot's repository, from
//     repo-watch facts (pr.opened → its number; pr.merged / pr.closed after
//     it → its end). No GitHub call is made for this.
// A bot's newest tasks first, at most BOT_TASK_VIEW_MAX, while the ledger
// keeps them (open ones, and ended ones until the ledger prunes them); before
// them the bot's workers still waiting for an agent slot, and on an ended
// task whether its stopped worker can be resumed.

import type { BotProfile } from '../../shared/bot';
import type { Fact } from '../../shared/facts';
import type { LedgerEntry } from '../../shared/ledger';
import { BOT_TASK_SUMMARY_MAX, BOT_TASK_TAIL_MAX, botTaskStage, splitForced, type BotTaskPr, type BotTaskView, type BotTaskWords } from '../../shared/botTask';
import { taskSignedIn, isRemoteTask, isResearchDispatch } from '../../shared/ledger';
import { nonCodeVerificationState } from '../../shared/nonCodeTaskEvidence';
import { normalizeRepoKey } from '../../shared/repoKey';

export const BOT_TASK_VIEW_MAX = 20;

/** The PR facts of the log's window, indexed by repo and branch / number. */
export interface PrIndex {
  /** `<repoKey> <branch>` → the newest PR opened from that branch. */
  opened: Map<string, number>;
  /** `<repoKey>#<n>` → how the PR ended, when it did after it opened. */
  ended: Map<string, 'merged' | 'closed'>;
}

/** Index pr.opened / pr.merged / pr.closed facts (oldest first). Pure. */
export function indexPrFacts(facts: readonly Fact[]): PrIndex {
  const opened = new Map<string, number>();
  const ended = new Map<string, 'merged' | 'closed'>();
  for (const f of facts) {
    const repo = normalizeRepoKey(f.repoKey);
    const n = f.ref?.pr;
    if (!repo || typeof n !== 'number') continue;
    if (f.kind === 'pr.opened') {
      // A task's branch lives on the repository itself; a fork's PR with the
      // same branch name is not the task's.
      if (f.payload?.isCrossRepository !== false) continue;
      const branch = typeof f.payload?.headRefName === 'string' ? f.payload.headRefName : '';
      if (branch) opened.set(`${repo} ${branch}`, n);
      ended.delete(`${repo}#${n}`);
    } else if (f.kind === 'pr.merged' || f.kind === 'pr.closed') {
      ended.set(`${repo}#${n}`, f.kind === 'pr.merged' ? 'merged' : 'closed');
    }
  }
  return { opened, ended };
}

/** The PR from `branch` on `repoKey`, or null. Pure. */
export function prOfBranch(index: PrIndex, repoKey: string | null | undefined, branch: string | null | undefined): BotTaskPr | null {
  const repo = normalizeRepoKey(repoKey);
  if (!repo || !branch) return null;
  const n = index.opened.get(`${repo} ${branch}`);
  if (n === undefined) return null;
  return { number: n, state: index.ended.get(`${repo}#${n}`) ?? 'open' };
}

/** The row's summary without the ledger's mark of a completion without a
 *  passed check, and the reason in that mark. */
function forcedOf(row: LedgerEntry): { words: string; reason?: string } {
  const text = typeof row.summary === 'string' ? row.summary : '';
  if (row.forced) return { words: text.slice(0, row.forced.from), reason: row.forced.reason };
  // From before the row said so: nothing else completes such a task.
  const passed = row.gate?.recordedBy === 'system' && row.gate.exitCode === 0 && !(row.completion?.source === 'merge' && text.endsWith('[forced: merged]'));
  return row.status === 'completed' && !passed && !isResearchDispatch(row.dispatch) ? splitForced(text) : { words: text };
}

/** A row's summary and whose words it is. A task main moved on by itself
 *  (stuck at the start, stopped, its launch failed) carries main's own line;
 *  the mark main puts before a merged task's summary is not the worker's. */
function wordsOf(row: LedgerEntry): BotTaskWords | undefined {
  let text = forcedOf(row).words.trim();
  // taskGate.ts mergedMark (not imported: it brings the gate runner along).
  const mark = row.completion?.source === 'merge' ? `[merged: PR #${row.completion.pr}]` : '';
  if (mark && text.startsWith(mark)) text = text.slice(mark.length).trim();
  if (!text) return undefined;
  const moved = row.status === 'input_required' || row.status === 'failed' || row.status === 'cancelled';
  const by = row.summaryBy ?? (moved ? row.updatedBy.kind : 'worker');
  // Main's line says why the task waited or ended: past, once it went on.
  if (by === 'system') return moved ? { text, by: 'wmux' } : undefined;
  return { text, by: by === 'brain' ? 'bot' : by };
}

/** Whether the row's gate graded an earlier report than the one it stands on
 *  (or than the work a sent-back worker does now). */
function gateIsEarlier(row: LedgerEntry): boolean {
  if (row.reportedAtRev === undefined) return false;
  return row.gate?.reportRev !== row.reportedAtRev || row.status === 'working' || row.status === 'input_required';
}

/** What its branch changed, when that was compared for the commit it stands
 *  on: the one its gate ran on (none when wmux could not name that). Without a
 *  gate on this report it is the last commit its worker pushed, unless an
 *  earlier report was graded on that. */
function changedOf(row: LedgerEntry, signedIn: boolean): BotTaskView['changed'] {
  const c = row.changed;
  if (!c) return undefined;
  if (row.gate && (row.gate.headSha === c.headSha) === gateIsEarlier(row)) return undefined;
  return { count: c.count, outsideCount: c.outsideCount, ...(signedIn ? { paths: [], outside: [] } : { paths: [...c.paths], outside: [...c.outside] }) };
}

/** One task as the Bots page shows it. Pure. */
export function botTaskView(row: LedgerEntry, pr: BotTaskPr | null): BotTaskView | null {
  // Bot tasks only.
  if (isRemoteTask(row)) return null;
  const botId = row.dispatch?.origin.kind === 'bot' ? row.dispatch.origin.botId : undefined;
  if (!botId) return null;
  const g = row.gate?.recordedBy === 'system' ? row.gate : undefined;
  // What a signed-in task read is its bot's alone: counts and status here.
  const signedIn = taskSignedIn(row);
  const summary = typeof row.summary === 'string' && !signedIn ? row.summary.replace(/\s+/g, ' ').trim().slice(0, BOT_TASK_SUMMARY_MAX) : '';
  const says = signedIn ? undefined : wordsOf(row);
  const reason = row.completion?.source === 'merge' ? undefined : forcedOf(row).reason;
  const criteria = signedIn ? undefined : row.dispatch?.criteria;
  const tail = g && !signedIn && g.exitCode !== 0 ? g.tail.trim().slice(-BOT_TASK_TAIL_MAX) : '';
  // Graded only once the worker reported (the report carries the evidence)
  // and the row still stands on that report: before it, missing evidence is
  // pending, not Not verified.
  const reported = row.reportedAtRev !== undefined && (row.status === 'review_requested' || row.status === 'completed');
  const nonCode = reported && (isResearchDispatch(row.dispatch) || g?.skipped === 'no_changes');
  const total = row.evidence?.items?.length ?? 0;
  const verified = row.verifiedItemCount;
  const verification = nonCode
    ? {
        state: nonCodeVerificationState(verified, total > 0 ? total : verified === undefined ? undefined : 0),
        verified: verified ?? 0,
        total,
      }
    : undefined;
  const changed = changedOf(row, signedIn);
  const connectorCalls = Object.values(row.connectorCalls ?? {})
    .map((c) => ({ name: c.name, calls: c.calls, limit: c.limit, ...(c.reached ? { reached: true as const } : {}) }));
  const prGrades = Object.values(row.prGrades ?? {})
    .map((g) => ({ prNumber: g.prNumber, grade: g.grade, ...(g.failing ? { failing: [...g.failing] } : {}), at: g.at }));
  return {
    taskId: row.id,
    taskWorkspaceId: row.taskWorkspaceId,
    ownerWorkspaceId: row.ownerWorkspaceId,
    botId,
    title: row.title,
    status: row.status,
    stage: botTaskStage(row, pr),
    ...(row.dispatch?.preset ? { preset: row.dispatch.preset } : {}),
    ...(g ? { gate: {
      exitCode: g.exitCode, at: g.at, ...(g.skipped ? { skipped: g.skipped } : { command: g.command }), ...(g.headSha ? { headSha: g.headSha } : {}),
      ...(gateIsEarlier(row) ? { earlier: true as const } : {}), ...(tail ? { tail } : {}),
    } } : {}),
    ...(row.reportedAtRev !== undefined ? { reportRev: row.reportedAtRev } : {}),
    ...(pr ? { pr } : {}),
    ...(summary ? { summary } : {}),
    ...(says ? { says } : {}),
    ...(reason !== undefined ? { forced: signedIn ? {} : { reason } } : {}),
    ...(criteria?.length ? { criteria: [...criteria] } : {}),
    ...(row.dispatch?.files?.length ? { files: [...row.dispatch.files] } : {}),
    ...(row.dispatch?.files?.length && row.dispatch.filesAdded?.length && !signedIn ? { filesAdded: row.dispatch.filesAdded.map((a) => ({ files: [...a.files], at: a.at })) } : {}),
    ...(changed ? { changed } : {}),
    ...(row.sameFailure?.stopped ? { sameFailure: row.sameFailure.askId ? { askId: row.sameFailure.askId } : {} } : {}),
    ...(verification ? { verification } : {}),
    ...(connectorCalls.length > 0 ? { connectorCalls } : {}),
    ...(prGrades.length > 0 ? { prGrades } : {}),
    ...(signedIn ? { signedIn: true as const } : {}),
    updatedAt: row.updatedAt,
  };
}

/** taskId → branch, read from the daemon's mission list of each owner. */
export class TaskBranchCache {
  private readonly known = new Map<string, string | null>();

  constructor(private readonly listMissions: (ownerWorkspaceId: string) => Promise<unknown>, private readonly max = 2000) {}

  /** The branches of `rows` (null: a detached checkout has none). One
   *  mission-list read per owner with a task whose branch is not known yet;
   *  only a branch that was found is kept. */
  async branches(rows: readonly LedgerEntry[]): Promise<Map<string, string | null>> {
    const missing = new Map<string, Set<string>>();
    for (const r of rows) {
      if (this.known.has(r.id)) continue;
      if (r.dispatch?.checkout?.detached) {
        this.remember(r.id, null);
        continue;
      }
      const set = missing.get(r.ownerWorkspaceId) ?? new Set<string>();
      set.add(r.id);
      missing.set(r.ownerWorkspaceId, set);
    }
    await Promise.all([...missing].map(async ([owner, ids]) => {
      let reply: unknown;
      try {
        reply = await this.listMissions(owner);
      } catch {
        return; // read again next time
      }
      const tasks = (reply as { ok?: unknown; tasks?: unknown } | null);
      if (!tasks || tasks.ok !== true || !Array.isArray(tasks.tasks)) return;
      for (const t of tasks.tasks as Array<Record<string, unknown>>) {
        if (!t || typeof t.id !== 'string' || !ids.has(t.id)) continue;
        if (typeof t.branch === 'string' && t.branch) this.remember(t.id, t.branch);
      }
    }));
    const out = new Map<string, string | null>();
    for (const r of rows) if (this.known.has(r.id)) out.set(r.id, this.known.get(r.id) ?? null);
    return out;
  }

  private remember(taskId: string, branch: string | null): void {
    this.known.set(taskId, branch);
    while (this.known.size > this.max) {
      const oldest = this.known.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.known.delete(oldest);
    }
  }
}

export interface BotTaskSources {
  /** Every ledger row. */
  rows: () => LedgerEntry[];
  /** The reclaimed worker of a task (workerReclaim.ts), or null. */
  workerState?: (taskId: string) => BotTaskView['worker'] | null;
  /** The workspace a reclaimed worker's pane was last in, or null. */
  workerWorkspace?: (taskId: string) => string | null;
  /** Whether the ended task's folder was kept for uncommitted changes. */
  folderKept?: (taskId: string) => boolean;
  /** Bot workers waiting for an agent slot (agentSlots.ts), oldest first. */
  waiting?: () => ReadonlyArray<{ taskId: string; title: string; botId: string; ownerWorkspaceId: string; since: number }>;
  /** Bot workers being started, with no ledger row yet (agentSlots.ts). */
  starting?: () => ReadonlyArray<{ taskId: string; title: string; botId: string; ownerWorkspaceId: string; since: number }>;
  branches: (rows: readonly LedgerEntry[]) => Promise<Map<string, string | null>>;
  /** The PR facts in the fact log's window, oldest first ([] when not running). */
  prFacts: () => readonly Fact[];
}

/** Each bot's tasks, newest first (≤ BOT_TASK_VIEW_MAX), for `bots`. */
export async function botTaskViews(
  bots: ReadonlyArray<{ id: string; repo?: { repoKey?: string } }>,
  sources: BotTaskSources,
): Promise<Map<string, BotTaskView[]>> {
  const out = new Map<string, BotTaskView[]>();
  if (bots.length === 0) return out;
  const want = new Set(bots.map((b) => b.id));
  let rows: LedgerEntry[] = [];
  try {
    rows = sources.rows();
  } catch {
    rows = [];
  }
  const unregistered = (read: BotTaskSources['waiting'], stage: 'waiting_slot' | 'starting') => {
    try {
      return (read?.() ?? []).map((w) => ({ ...w, stage }));
    } catch {
      return [];
    }
  };
  // Read in the same instant as the rows: a start is in one of the two.
  const hasRow = new Set(rows.map((r) => r.id));
  const pending = [...unregistered(sources.waiting, 'waiting_slot'), ...unregistered(sources.starting, 'starting')].filter((w) => !hasRow.has(w.taskId));
  const byBot = new Map<string, LedgerEntry[]>();
  for (const r of rows) {
    const origin = r.dispatch?.origin;
    if (origin?.kind !== 'bot' || !origin.botId || !want.has(origin.botId)) continue;
    const list = byBot.get(origin.botId) ?? [];
    list.push(r);
    byBot.set(origin.botId, list);
  }
  const shown: LedgerEntry[] = [];
  for (const [botId, list] of byBot) {
    list.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    byBot.set(botId, list.slice(0, BOT_TASK_VIEW_MAX));
    shown.push(...(byBot.get(botId) ?? []));
  }
  if (shown.length === 0 && pending.length === 0) return out;
  let branches = new Map<string, string | null>();
  try {
    branches = await sources.branches(shown);
  } catch {
    branches = new Map();
  }
  let index: PrIndex;
  try {
    index = indexPrFacts(sources.prFacts());
  } catch {
    index = indexPrFacts([]);
  }
  for (const b of bots) {
    const views: BotTaskView[] = pending.filter((w) => w.botId === b.id).map((w) => ({
      taskId: w.taskId, taskWorkspaceId: '', ownerWorkspaceId: w.ownerWorkspaceId, botId: w.botId,
      title: w.title, status: 'working', stage: w.stage, updatedAt: w.since,
    }));
    for (const r of byBot.get(b.id) ?? []) {
      const v = botTaskView(r, prOfBranch(index, b.repo?.repoKey, branches.get(r.id)));
      let worker: BotTaskView['worker'] | null = null;
      let workerWorkspaceId: string | null = null;
      try {
        worker = sources.workerState?.(r.id) ?? null;
        workerWorkspaceId = worker ? sources.workerWorkspace?.(r.id) ?? null : null;
      } catch {
        worker = null;
      }
      let kept = false;
      try {
        kept = sources.folderKept?.(r.id) === true;
      } catch {
        kept = false;
      }
      if (v) views.push({ ...v, ...(worker ? { worker, ...(workerWorkspaceId ? { workerWorkspaceId } : {}) } : {}), ...(kept ? { folder: 'kept_dirty' as const } : {}) });
    }
    if (views.length > 0) out.set(b.id, views);
  }
  return out;
}

let sources: BotTaskSources | null = null;

/** Set by the wiring module on start (null on dispose). */
export function setBotTaskSources(next: BotTaskSources | null): void {
  sources = next;
}

export function getBotTaskSources(): BotTaskSources | null {
  return sources;
}

/** Each named task's pull request, from the repository facts main holds
 *  (no GitHub call). A task with none known is left out. */
export async function liveTaskPrs(bot: BotProfile, taskIds: readonly string[]): Promise<Map<string, BotTaskPr>> {
  const out = new Map<string, BotTaskPr>();
  const sources = getBotTaskSources();
  if (!sources || taskIds.length === 0) return out;
  try {
    const want = new Set(taskIds);
    const rows = sources.rows().filter((r) => want.has(r.id));
    const branches = await sources.branches(rows);
    const index = indexPrFacts(sources.prFacts());
    for (const r of rows) {
      // The repository the task started in, whatever the bot's is now.
      const pr = prOfBranch(index, r.dispatch?.repoKey ?? bot.repo?.repoKey, branches.get(r.id));
      if (pr) out.set(r.id, pr);
    }
  } catch { /* no pull requests shown */ }
  return out;
}
