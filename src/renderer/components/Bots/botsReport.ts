// ─── A task's report: one card in place of its notices (pure) ─────────────
//
// Main writes several lines about one task: it reported, its gate failed, its
// pull request was merged, its worker paused. The chat shows them as one card
// (BotsReportCard.tsx). No card kind of its own is stored: the card stands
// for the lines main writes anyway, so the phone and an older wmux read what
// they always read, and an old conversation gets the card too.
//
//   - What it shows comes from the task as main holds it now (BotTaskView). A
//     task main holds no more (an ended row goes after a week) is told from
//     its stored lines, with their date.
//   - It stands where the newest of its results stands, so it moves on with
//     the task. A card is held in its place while the owner reads further up
//     (`held`): nothing moves under them.
//   - What a worker wrote and what wmux found are never mixed. An evidence
//     item is "verified" by its worker's word, so its count is the worker's.
import type { BotTaskPrGrade, BotTaskView, BotTaskWords } from '../../../shared/botTask';
import type { RoomCard } from '../../../shared/room';
import { threadKey, type ThreadView, type WorkState, type WorkThread } from '../../../shared/botsWork';

/** The lines that say what became of a task: the card stands at the newest. */
const RESULT = new Set([
  'task.done', 'task.reported', 'task.failed', 'task.cancelled', 'task.stoppedByOwner', 'task.inputRequired', 'task.merged',
  'gate.checked', 'gate.passedNotCompleted', 'gate.passed', 'gate.killed', 'gate.failed', 'gate.skipped', 'gate.busy', 'gate.noBase', 'gate.refused',
  'gate.notRunNoBot', 'gate.notRunNoWorktree', 'gate.notRunNoBaseRef',
  'verify.passed', 'verify.killed', 'verify.failed', 'verify.skipped', 'verify.busy', 'verify.refused',
  'verify.notRunNoBot', 'verify.notRunNoWorktree', 'verify.notRunNoBaseRef',
  'research.completed', 'research.unverified', 'research.notCompleted',
  // The task goes on: its card goes on with it.
  'worker.resumed',
]);
/** Its worker's comings and goings: folded in, no news of the task. A stop
 *  that could not be confirmed, or a worker that did not start, stays a line
 *  of its own: there is something to do about it. */
const FOLDED = new Set([
  'worker.paused', 'worker.pausedResumable', 'worker.idlePausedResumable', 'worker.openIdlePaused', 'worker.openIdlePausedResumable',
  'worker.stopResolved', 'worker.stopResolvedResumable', 'worker.done', 'worker.doneResumable', 'worker.noReport', 'worker.stillNoReport',
]);

/** A gate line's key names its task and the report it graded
 *  (main/factory/verifyPreset.ts verifyGateFactId). */
const GATE_KEY = /^task\.gated:(.+)@(\d+)$/;

/** The task a line of main's is about, when the report card takes it in. */
export function reportTaskOf(card: RoomCard): string | null {
  const code = card.actor.kind === 'system' ? card.notice?.code : undefined;
  if (!code || (!RESULT.has(code) && !FOLDED.has(code))) return null;
  return card.refs?.taskId ?? GATE_KEY.exec(card.clientPostId ?? '')?.[1] ?? null;
}

const isResult = (card: RoomCard): boolean => RESULT.has(card.notice?.code ?? '');

export interface TaskReport {
  taskId: string;
  workspaceId: string;
  /** Every line it stands for, in order. */
  cards: RoomCard[];
  /** The line it stands at. */
  anchor: RoomCard;
  /** The task's own thread, when it holds more than these lines. */
  thread?: ThreadView;
}

/** The conversation's cards with each task's lines taken out but one, the
 *  card its report stands at (`reports`, by that card's id).
 *  `held`: where each report stood (`anchors` of the last call) while the
 *  owner reads further up; `late` then says one has moved on meanwhile. */
export function placeReports(main: readonly RoomCard[], o: {
  cards: readonly RoomCard[];
  threads?: ReadonlyMap<string, ThreadView>;
  work?: ReadonlyMap<string, WorkThread>;
  held?: ReadonlyMap<string, string> | null;
}): { main: RoomCard[]; reports: Map<string, TaskReport>; work: Map<string, WorkThread>; anchors: Map<string, string>; late: boolean } {
  const reports = new Map<string, TaskReport>();
  const work = new Map(o.work);
  const anchors = new Map<string, string>();
  const gone = new Set<string>();
  let late = false;
  for (const c of main) {
    const taskId = reportTaskOf(c);
    // A line that only places a work card is not shown itself.
    if (!taskId || !isResult(c) || work.has(c.id)) continue;
    const key = threadKey(c.workspaceId, `task:${taskId}`);
    if (anchors.has(key)) continue;
    const own = `task:${taskId}`;
    const cards = o.cards.filter((x) => x.workspaceId === c.workspaceId && (x.threadId === c.threadId || x.threadId === own) && reportTaskOf(x) === taskId);
    if (!cards.some((x) => x.id === c.id)) cards.push(c);
    const newest = cards.reduce((best, x) => (isResult(x) && x.at >= best.at ? x : best), c);
    const anchor = cards.find((x) => x.id === o.held?.get(key)) ?? newest;
    if (anchor.id !== newest.id) late = true;
    anchors.set(key, anchor.id);
    const ids = new Set(cards.map((x) => x.id));
    for (const id of ids) gone.add(id);
    // Its worker's own thread was a work card of its own: the report says it
    // all, unless something else stands there.
    for (const [id, w] of o.work ?? []) {
      if (w.workspaceId !== c.workspaceId || w.threadId !== own || !w.all.every((x) => ids.has(x.id))) continue;
      work.delete(id);
    }
    const thread = [...ids].map((id) => o.threads?.get(id)).find((x) => x !== undefined && x.replies + 1 > cards.length);
    reports.set(anchor.id, { taskId, workspaceId: c.workspaceId, cards, anchor, ...(thread ? { thread } : {}) });
  }
  if (reports.size === 0) return { main: [...main], reports, work, anchors, late };
  const order = new Map(o.cards.map((c, i) => [c.id, i]));
  const at = (c: RoomCard): number => order.get(c.id) ?? Infinity;
  const out = main.filter((c) => !gone.has(c.id) || work.has(c.id));
  for (const r of reports.values()) {
    const i = out.findIndex((c) => at(c) > at(r.anchor));
    if (i < 0) out.push(r.anchor);
    else out.splice(i, 0, r.anchor);
  }
  return { main: out, reports, work, anchors, late };
}

/** How the check of a task's code came out. `unpinned`: it passed, but not on
 *  a commit wmux could name (the files changed while it ran). */
export interface ReportCheck {
  state: 'passed' | 'unpinned' | 'failed' | 'killed' | 'notRun' | 'none' | 'notForKind';
  command?: string;
  exit?: number;
  sha?: string;
  tail?: string;
  /** Why it did not run: the last part of `botsPage.report.notRun.*`. */
  why?: string;
  /** The stored line that says it. */
  card?: RoomCard;
  /** It graded an earlier report than the task's present one. */
  earlier?: true;
}

const GATE_LINE = /^`([^`\n]+)` at ([0-9a-f]{40,64})\b/;
const NOT_RUN: Readonly<Record<string, string>> = {
  busy: 'busy', noBase: 'noBase', refused: 'refused', notRunNoBot: 'noBot', notRunNoWorktree: 'noWorktree', notRunNoBaseRef: 'noBaseRef',
};
const SKIPS = new Set(['deps_missing', 'no_gate_command', 'gate_unavailable', 'no_changes']);

/** What a stored gate line says. */
function checkOfCard(card: RoomCard): ReportCheck | null {
  const m = /^(?:gate|verify)\.(\w+)$/.exec(card.notice?.code ?? '');
  if (!m) return null;
  const line = GATE_LINE.exec(card.body ?? '');
  const ran = { ...(line ? { command: line[1], sha: line[2] } : {}), card };
  switch (m[1]) {
    case 'checked': case 'passed': case 'passedNotCompleted': return { state: line || m[1] === 'passedNotCompleted' ? 'passed' : 'unpinned', ...ran };
    case 'failed': return { state: 'failed', ...(typeof card.notice?.args?.exit === 'number' ? { exit: card.notice.args.exit } : {}), ...ran };
    case 'killed': return { state: 'killed', ...ran };
    case 'skipped': return { state: 'notRun', why: SKIPS.has(String(card.notice?.args?.reason)) ? String(card.notice?.args?.reason) : 'other', card };
    default: return { state: 'notRun', why: NOT_RUN[m[1]] ?? 'other', card };
  }
}

/** The check of the task's present report. A result main could not record on
 *  the task (dependencies missing, no gate on the default branch) stands on
 *  its stored line only, whose key names the report it is about. */
function checkOf(report: TaskReport, task: BotTaskView | undefined): ReportCheck {
  const g = task?.gate;
  const ofView: ReportCheck | null = g ? {
    ...(g.skipped ? { state: 'notRun', why: g.skipped } as const
      : g.exitCode === 0 ? { state: g.headSha ? 'passed' : 'unpinned' } as const
        : g.exitCode === null ? { state: 'killed' } as const
          : { state: 'failed', exit: g.exitCode } as const),
    ...(g.command ? { command: g.command } : {}), ...(g.headSha ? { sha: g.headSha } : {}), ...(g.tail ? { tail: g.tail } : {}),
    ...(g.earlier ? { earlier: true as const } : {}),
  } : null;
  if (ofView && !ofView.earlier) return ofView;
  const open = task?.stage === 'working' || task?.stage === 'needs_input';
  for (const c of [...report.cards].reverse()) {
    const said = checkOfCard(c);
    if (!said) continue;
    const rev = Number(GATE_KEY.exec(c.clientPostId ?? '')?.[2] ?? NaN);
    const now = !task || (!open && (task.reportRev === undefined || !(rev < task.reportRev)));
    // Main's record of a run is fuller than its line.
    if (now) return said;
    return ofView ?? { ...said, earlier: true };
  }
  if (ofView) return ofView;
  return { state: task && (task.signedIn || task.preset === 'research') ? 'notForKind' : 'none' };
}

/** The card's headline, as the last part of `botsPage.report.state.*`. */
export type ReportHead =
  | 'needsInput' | 'workingAgain' | 'sameFailure' | 'checkFailed' | 'reported' | 'notChecked' | 'checkedOpen'
  | 'checked' | 'waitingToMerge' | 'waitingUnchecked' | 'merged' | 'done' | 'doneUnchecked' | 'failed' | 'cancelled' | 'stoppedByOwner';

const MARK: Readonly<Record<ReportHead, WorkState>> = {
  needsInput: 'needsYou', workingAgain: 'working', sameFailure: 'needsYou', checkFailed: 'failed', reported: 'review', notChecked: 'review',
  checkedOpen: 'review', checked: 'done', waitingToMerge: 'done', waitingUnchecked: 'review', merged: 'done', done: 'done', doneUnchecked: 'review',
  failed: 'failed', cancelled: 'cancelled', stoppedByOwner: 'cancelled',
};

export interface ReportView {
  head: ReportHead;
  mark: WorkState;
  title: string;
  /** The newest line's time. */
  at: number;
  /** Told from the stored lines: main holds the task no more. */
  stored: boolean;
  check: ReportCheck;
  says: BotTaskWords | null;
  /** A sentence of wmux's about why it waits (whyKey). */
  why: { code: string; agent?: string } | null;
  signedIn: boolean;
  /** Its worker's evidence: how much of it the worker marked verified. */
  evidence: { verified: number; total: number } | null;
  /** The checks of the pull request from the task's own branch. */
  grade: BotTaskPrGrade | null;
  /** Failed checks of other pull requests its report named. */
  named: BotTaskPrGrade[];
  /** Whether it changes code, so files and a check belong on it. */
  code: boolean;
}

/** The words of ReportView.why. */
export const whyKey = (code: string): string => (code === 'stillNoReport' ? 'room.notice.worker.stillNoReport.body' : `room.notice.task.inputRequired.why.${code}`);

/** Main ends a task line's text with the gate's exit (roomWriter.ts). */
const GATE_EXIT = /(?:^|\n\n)gate exit -?\d+(?: at [0-9a-f]{7})?$/;

function ofCards(report: TaskReport, check: ReportCheck): { head: ReportHead; says: BotTaskWords | null; why: ReportView['why'] } {
  const last = [...report.cards].reverse().find((c) => c.notice?.code.startsWith('task.') && c.notice.code !== 'task.merged');
  const code = last?.notice?.code;
  const args = last?.notice?.args ?? {};
  const why = typeof args.why === 'string' ? { code: args.why, ...(typeof args.agent === 'string' ? { agent: args.agent } : {}) } : null;
  const text = why ? '' : (last?.body ?? '').replace(GATE_EXIT, '').trim();
  const says = text ? { text, by: 'worker' as const } : null;
  const has = (c: string): boolean => report.cards.some((x) => x.notice?.code === c);
  let head: ReportHead;
  if (has('task.merged')) head = 'merged';
  else if (code === 'task.failed') head = 'failed';
  else if (code === 'task.cancelled') head = 'cancelled';
  else if (code === 'task.stoppedByOwner') head = 'stoppedByOwner';
  else if (code === 'task.inputRequired') head = 'needsInput';
  else if (check.state === 'failed' || check.state === 'killed') head = 'checkFailed';
  else if (has('gate.checked')) head = 'checked';
  else if (has('research.completed') || has('research.unverified')) head = 'done';
  else if (check.state === 'notRun') head = 'notChecked';
  else head = code === 'task.done' ? 'doneUnchecked' : 'reported';
  return { head, says, why };
}

function headOf(report: TaskReport, task: BotTaskView, check: ReportCheck): ReportHead {
  const passed = check.state === 'passed' && !check.earlier;
  const failed = (check.state === 'failed' || check.state === 'killed') && !check.earlier;
  switch (task.stage) {
    case 'needs_input': return 'needsInput';
    case 'coded': return task.sameFailure ? 'sameFailure' : failed ? 'checkFailed' : check.state === 'passed' || check.state === 'unpinned' ? (check.earlier ? 'reported' : 'checkedOpen') : check.state === 'notRun' && !check.earlier ? 'notChecked' : 'reported';
    case 'checked': return passed ? 'checked' : 'doneUnchecked';
    case 'waiting_to_merge': return passed ? 'waitingToMerge' : 'waitingUnchecked';
    case 'merged': return 'merged';
    case 'closed': return failed ? 'checkFailed' : check.state === 'notForKind' || task.verification ? 'done' : 'doneUnchecked';
    case 'failed': return failed ? 'checkFailed' : 'failed';
    case 'cancelled': return [...report.cards].reverse().find((c) => c.notice?.code.startsWith('task.'))?.notice?.code === 'task.stoppedByOwner' ? 'stoppedByOwner' : 'cancelled';
    default: return 'workingAgain';
  }
}

/** Everything the card says, from the task as main holds it, else from the
 *  stored lines. Pure. */
export function reportView(report: TaskReport, task: BotTaskView | undefined): ReportView {
  const check = checkOf(report, task);
  const at = report.cards.reduce((m, c) => Math.max(m, c.at), 0);
  const stored = ofCards(report, check);
  const named = [...report.cards].reverse().map((c) => c.notice?.args?.title).find((x): x is string => typeof x === 'string' && x.trim() !== '');
  if (!task) {
    return { head: stored.head, mark: MARK[stored.head], title: named ?? '', at, stored: true, check, says: stored.says, why: stored.why, signedIn: false, evidence: null, grade: null, named: [], code: false };
  }
  const head = headOf(report, task, check);
  const waits = task.stage === 'needs_input';
  // Main's own line for a worker that never reported is worded already.
  const why = stored.why ?? (waits && task.says?.by === 'wmux' && report.cards.some((c) => c.notice?.code === 'worker.stillNoReport') ? { code: 'stillNoReport' } : null);
  const grades = task.prGrades ?? [];
  const v = task.verification;
  return {
    head, mark: MARK[head], title: task.title || named || '', at, stored: false, check,
    // While the worker works on, its last report is no word on the present.
    says: task.stage === 'working' || (waits && why) ? null : task.says ?? null,
    why: waits ? why : null,
    signedIn: task.signedIn === true,
    evidence: v && v.total > 0 ? { verified: v.verified, total: v.total } : null,
    grade: grades.find((g) => g.prNumber === task.pr?.number) ?? null,
    named: grades.filter((g) => g.prNumber !== task.pr?.number && g.grade === 'red'),
    code: !task.signedIn && task.preset !== 'research' && task.preset !== 'verify',
  };
}
