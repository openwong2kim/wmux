// ─── A bot's fan-out task as the owner sees it ─────────────────────────────
//
// The task ledger (shared/ledger.ts) says where a task is in its life; the
// owner wants to know how far its work got. One stage per task, derived by
// main from facts it holds (never from what a worker or a bot says):
//
//   coded             the worker reported its work (review_requested) and no
//                     system gate has passed on it yet;
//   checked           main's own gate passed on that report and the system
//                     completed the task;
//   waiting_to_merge  checked, and a pull request from the task's branch is
//                     open on GitHub (repo-watch facts) and not merged;
//   merged            that pull request was merged.
//
// Before a report a task is `working` or `needs_input`; a task that ended
// without a passing system gate is `closed` (completed by hand), `failed` or
// `cancelled`. A task that waits for an agent slot before its worker starts
// (main/factory/agentSlots.ts) has no ledger row yet: `waiting_slot`; nor has
// one whose worker is being started: `starting`, until the row is there or the
// start failed.

import type { LedgerEntry, LedgerGateResult, LedgerPrGradeValue, LedgerStatus, LedgerAuthor } from './ledger';

export type BotTaskStage =
  | 'working'
  | 'needs_input'
  | 'coded'
  | 'checked'
  | 'waiting_to_merge'
  | 'merged'
  | 'closed'
  | 'failed'
  | 'cancelled'
  | 'waiting_slot'
  | 'starting';

/** The pull request opened from a task's branch, as repo-watch last saw it. */
export interface BotTaskPr {
  number: number;
  state: 'open' | 'merged' | 'closed';
}

/** One task of a bot (FactoryBotRow.tasks). */
export interface BotTaskView {
  taskId: string;
  /** The task's own workspace (the worker's), the key fanoutOrigin uses. */
  taskWorkspaceId: string;
  ownerWorkspaceId: string;
  botId: string;
  title: string;
  status: LedgerStatus;
  stage: BotTaskStage;
  /** The fan-out preset the task ran with. */
  preset?: string;
  /** The last system-recorded gate. `skipped` = nothing ran (no gate
   *  declared, or the task made no commits beyond its base). */
  gate?: {
    exitCode: number | null; at: number; skipped?: 'no_gate_command' | 'no_changes'; headSha?: string;
    /** The command that ran (absent on a skip). */
    command?: string;
    /** It graded an earlier report, not the one the task stands on now. */
    earlier?: true;
    /** The end of what a failed one printed: untrusted text. */
    tail?: string;
  };
  /** The rev of its current report: a gate card keyed with an older one is
   *  about an earlier report. */
  reportRev?: number;
  /** The words of its latest summary, whole, and whose they are. Shown as
   *  plain text. */
  says?: BotTaskWords;
  /** It was completed without a passed check, and the reason given (none on a
   *  signed-in task). Not its worker's words, and not its bot's: a bot cannot
   *  force. Absent on a merged task, whose state says it. */
  forced?: { reason?: string };
  /** When it counts as done, as its bot or its preset said at the start. */
  criteria?: string[];
  /** The files it agreed to change at the start. */
  files?: string[];
  /** What its bot added to them later, each time with when (epoch ms). */
  filesAdded?: { files: string[]; at: number }[];
  /** What its branch changed, as main compared it for its current report:
   *  how many, how many lie outside its agreed files, and the first paths of
   *  each (none on a signed-in task). Absent: not compared. */
  changed?: { count: number; paths: string[]; outsideCount: number; outside: string[] };
  /** The same check failed twice the same way, so its worker is not sent back
   *  until the owner answers; `askId`: the handoff of that question. */
  sameFailure?: { askId?: string };
  pr?: BotTaskPr;
  /** The ledger row's latest summary, one line (≤ BOT_TASK_SUMMARY_MAX): for
   *  `needs_input`, what the worker is waiting for. Written by the worker or
   *  by main; shown as plain text. Absent on a signed-in task: its view
   *  carries counts and status only, as do `says`, `criteria` and the gate's
   *  `tail`. */
  summary?: string;
  /** Non-code task evidence grade (research / no_changes), once the worker
   *  reported. Absent on code tasks graded by the system gate, and before a
   *  report (pending). `missing` = the report recorded no evidence. */
  verification?: {
    state: 'missing' | 'unverified' | 'partial' | 'verified';
    verified: number;
    total: number;
  };
  /** The worker of an ended task (main/factory/workerReclaim.ts): stopped
   *  with a conversation to resume, stopped without one, or resumed. */
  worker?: 'resumable' | 'stopped' | 'resumed';
  /** The workspace the reclaimed worker's pane was last in (a resume may
   *  have opened a new one); it is closed once the task is cleared. */
  workerWorkspaceId?: string;
  /** The ended task's folder was kept because something in it is not
   *  committed (main/factory/taskFolderCleanup.ts); a clean one is removed. */
  folder?: 'kept_dirty';
  /** Its calls to each connection with a Max calls per task (the ledger
   *  row's connectorCalls), each with its connection's name. */
  connectorCalls?: BotTaskConnectorCalls[];
  /** The checks of the PRs its report named, as main graded them after the
   *  report (the ledger row's prGrades). */
  prGrades?: BotTaskPrGrade[];
  /** Its worker has a signed-in connection: what it reads is its bot's alone. */
  signedIn?: true;
  updatedAt: number;
}

/** A task's summary and who wrote it (BotTaskView.says). */
/** Words about a task and whose they are. `agent`: another agent of the
 *  workspace than its bot. No `by`: nothing recorded says, so nobody is named. */
export interface BotTaskWords { text: string; by?: 'worker' | 'bot' | 'agent' | 'wmux' }

const SPEAKER: Readonly<Record<LedgerAuthor, NonNullable<BotTaskWords['by']>>> = { worker: 'worker', brain: 'bot', agent: 'agent', system: 'wmux' };
/** Words with the author recorded for them, and with none where that is not a
 *  known one: never a guess. Pure. */
export function wordsBy(text: string, author: unknown): BotTaskWords {
  return typeof author === 'string' && Object.prototype.hasOwnProperty.call(SPEAKER, author) ? { text, by: SPEAKER[author as LedgerAuthor] } : { text };
}

/** One reported PR's checks (BotTaskView.prGrades). */
export interface BotTaskPrGrade {
  prNumber: number;
  grade: LedgerPrGradeValue;
  /** Red only: the failing check names (repository text). */
  failing?: string[];
  at: number;
}

/** A pending grade older than this was not followed to the end (wmux quit
 *  while it watched): it reads as unsettled. The watch's last read is at 2 h
 *  (main/metadata/PrSettleWatch.ts). */
export const PR_GRADE_PENDING_STALE_MS = 2 * 60 * 60_000 + 15 * 60_000;

/** The grade to show at `now`. Pure. */
export function shownPrGrade(g: Pick<BotTaskPrGrade, 'grade' | 'at'>, now: number): LedgerPrGradeValue {
  return g.grade === 'pending' && now - g.at > PR_GRADE_PENDING_STALE_MS ? 'unsettled' : g.grade;
}

/** One capped connection's calls in a task (BotTaskView.connectorCalls). */
export interface BotTaskConnectorCalls {
  name: string;
  calls: number;
  limit: number;
  /** A call past the limit was refused. */
  reached?: true;
}

/** The space bot task folders use now (Settings › Bots;
 *  main/factory/taskFolderCleanup.ts). */
export interface FactoryTaskFolderUsage {
  bytes: number;
  /** Folders on disk. */
  folders: number;
  /** Of those, ended tasks' folders kept for uncommitted changes. */
  dirty: number;
}

/** What Clean up now did to ended bot tasks' folders. */
export type FactoryTaskFolderCleanResult =
  | { ok: true; removed: number; keptDirty: number; busy: number; failed: number; notRemoved?: Array<{ path: string; reason: string }> }
  | { ok: false; code: string; message: string };

/** Why the owner's Apply to my checkout (main/factory/taskApply.ts) did not
 *  write anything. */
export type FactoryTaskApplyRefusal =
  | 'operator_only' | 'invalid_argument' | 'not_started'
  | 'unknown_task' | 'not_ready' | 'no_repo' | 'other_repo' | 'no_base' | 'no_branch' | 'foreign_head' | 'no_changes'
  | 'merge_in_progress' | 'dirty' | 'diverged' | 'filtered' | 'config_refused' | 'submodule' | 'too_many' | 'busy' | 'git_failed';

/** What Apply to my checkout did: the task's changes written into the bot's
 *  repository folder, unstaged — the `changed`, `created` and `removed`
 *  paths — or why nothing was written (`paths`: the uncommitted ones on
 *  `dirty`, the filtered ones on `filtered`). */
export type FactoryTaskApplyResult =
  | { ok: true; changed: string[]; created: string[]; removed: string[] }
  | { ok: false; code: FactoryTaskApplyRefusal; message: string; paths?: string[] };

/** Longest BotTaskView.summary. */
export const BOT_TASK_SUMMARY_MAX = 300;
/** Longest gate output a view carries, from its end. */
export const BOT_TASK_TAIL_MAX = 3_000;

/** Whether a gate is a system-recorded run that passed (a recorded skip is not). */
export function isSystemGatePass(gate: LedgerGateResult | undefined): boolean {
  return !!gate && gate.recordedBy === 'system' && gate.exitCode === 0 && gate.skipped === undefined;
}

/** The stage of a task from its ledger row and its pull request. Pure. */
export function botTaskStage(entry: Pick<LedgerEntry, 'status' | 'gate'>, pr: BotTaskPr | null): BotTaskStage {
  switch (entry.status) {
    case 'working':
      return 'working';
    case 'input_required':
      return 'needs_input';
    case 'review_requested':
      return pr?.state === 'merged' ? 'merged' : 'coded';
    case 'completed':
      if (pr?.state === 'merged') return 'merged';
      if (!isSystemGatePass(entry.gate)) return 'closed';
      return pr?.state === 'open' ? 'waiting_to_merge' : 'checked';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'working';
  }
}

const FORCED_MARK = '[forced: ';
/** A summary of a task completed without a passed check, and the reason the
 *  ledger put behind it: where the ledger did not say where that begins (a
 *  stored line, a row from before it did), at the last such mark. Pure. */
export function splitForced(text: string): { words: string; reason?: string } {
  const at = text.lastIndexOf(FORCED_MARK);
  return at < 0 ? { words: text } : { words: text.slice(0, at).trimEnd(), reason: text.slice(at + FORCED_MARK.length).replace(/\]$/, '').trim() };
}
