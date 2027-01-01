// ─── Task Ledger — the status log behind src/shared/ledger.ts ───────────────
//
// A STATUS LOG keyed by WorkTask id. WorkTask (daemon WorkTaskService) stays
// the source of identity and ownership: an entry is only ever created by
// `register`, which mirrors an existing task; the ledger never invents one.
//
// Storage: one JSONL file under the wmux data dir (WMUX_DATA_SUFFIX-scoped
// through the caller-supplied dir, exactly like the deck-* stores). Every
// write — the checks, the append and the in-memory commit — runs inside ONE
// serialized section, so two concurrent updates cannot both pass the
// compare-and-swap against the same snapshot, and memory only changes after
// the line is on disk: a failed append returns `persist_failed`, commits
// nothing and fires no listener. Boot replays the file in order; a truncated
// last line (crash mid-append) is ignored, never fatal, and a `gap` line after
// it says when it was found (`lostUpTo`). Past LEDGER_ROTATE_BYTES
// the file is rotated: the old log is hard-linked to `.1` and a snapshot line
// (every live entry + parked orphan) is renamed over the live path, so at no
// instant is there no ledger; a replay that finds no live file but a `.1`
// recovers from `.1`.
//
// Rules enforced here (the contract lists them; this is the writer):
//   - transitions: `canTransition`; a same-status resubmit is a no-op.
//   - authz: `canActorSet` — the ONE predicate, never re-implemented.
//   - gate results are written by the `system` actor only (`recordGate`,
//     the gate runner), never on a completed or cancelled entry; `update`
//     ignores a caller-supplied gate.
//   - `completed`: only by a `brain`, only from `review_requested` (table),
//     only with a SYSTEM-recorded gate whose exitCode is exactly 0 (a
//     `no_changes` skip counts only for the report it was recorded on:
//     LedgerGateResult.reportRev against LedgerEntry.reportedAtRev) —
//     unless `force: true` with a non-empty `reason`, which is logged on the entry,
//     or the row is a bot's research task (`isResearchDispatch`: main wrote
//     its dispatch; it changes no code, so there is no gate to run).
//   - CAS: every update names the `expectedRev` it read; a stale one is
//     refused.
//   - WorkTask closed/detached → `closeTask` forces `cancelled` unless the
//     entry is already `completed`.
//   - terminal entries older than LEDGER_TERMINAL_RETENTION_MS are pruned
//     from the live map on load and on list (`onPrune` tells the host).
//
// Orphaned events (lane F step 1): a worker lifecycle event whose owner
// workspace has no brain is parked here under `orphaned_event`, bounded by
// count and bytes (oldest dropped, logged), peeked as a backlog when a brain
// boots and acknowledged only once a wake actually delivered it.

import * as fs from 'node:fs';
import { assertNotLiveWmuxPath } from '../../shared/constants';
import { normalizeRepoKey } from '../../shared/repoKey';
import { isOriginPin } from '../../shared/originPin';
import { shownPath } from '../../shared/agreedFiles';
import * as path from 'node:path';
import {
  LEDGER_GATE_TAIL_MAX_BYTES,
  LEDGER_REMOTE_QUESTIONS,
  LEDGER_REMOTE_STATES,
  LEDGER_SCHEMA_VERSION,
  REMOTE_TASK_WORKSPACE_PREFIX,
  LEDGER_TERMINAL_RETENTION_MS,
  LEDGER_TRANSITIONS,
  canActorSee,
  canActorSet,
  canTransition,
  isLedgerStatus,
  isResearchDispatch,
  LEDGER_CHANGED_PATHS_MAX,
  type LedgerActor,
  type LedgerChangedFiles,
  type LedgerCompletion,
  type LedgerConnectorCalls,
  LEDGER_PR_GRADES_MAX,
  LEDGER_PR_GRADE_FAILING_MAX,
  type LedgerPrGrade,
  type LedgerDispatch,
  type LedgerEntry,
  type LedgerGateResult,
  type LedgerRemote,
  type LedgerRemotePool,
  LEDGER_POOL_ATTEMPTS_MAX,
  LEDGER_POOL_REFUSALS_MAX,
  type LedgerRemoteWaiting,
  type LedgerSameFailure,
  type LedgerStatus,
} from '../../shared/ledger';
import { sanitizeConversationFolders } from '../../shared/room';
import { sanitizeRoutineRun } from '../../shared/wake';
import { copySameFailure, nextSameFailure } from './sameFailure';
import { sanitizeTaskCriteria, gradeNonCodeEvidence } from '../../shared/nonCodeTaskEvidence';
import { A2A_REMOTE_MESSAGE_ID_RE, parseA2aRemoteProgress } from '../../shared/a2aRemote';
import { SPAWN_BASE_NOTE_MAX } from '../../shared/a2aSpawn';
import { MAX_FANOUT_DEPTH } from '../../shared/fanoutTaskCaps';
import { FANOUT_SCOPE_ENTRY_MAX_CHARS, FANOUT_SCOPE_MAX_ENTRIES } from '../../shared/fanoutTaskGraph';
import { filesToAdd } from '../../shared/agreedFiles';
import type { CompletionEvidence } from '../../shared/types';

export const LEDGER_FILENAME = 'task-ledger.jsonl';
/** Rotate past this many bytes (spec: 5 MB). */
export const LEDGER_ROTATE_BYTES = 5 * 1024 * 1024;
/** Caps on free text the writer stores (a worker/brain summary, the gate
 *  command line). Bytes, truncated from the end — the head carries the
 *  meaning. */
export const LEDGER_SUMMARY_MAX_BYTES = 2 * 1024;
export const LEDGER_GATE_COMMAND_MAX_BYTES = 512;
/** Orphan backlog bounds (all owners together): oldest dropped past either. */
export const LEDGER_ORPHAN_MAX_COUNT = 200;
export const LEDGER_ORPHAN_MAX_BYTES = 256 * 1024;

export function getTaskLedgerPath(dir: string): string {
  return path.join(dir, LEDGER_FILENAME);
}

/** A worker lifecycle event parked for an owner workspace that had no brain
 *  when it fired. `payload` is opaque to the ledger (the coalescer input the
 *  deck handler built); `seq` is the EventBus seq used to drain in order. */
export interface OrphanedEvent {
  ownerWorkspaceId: string;
  seq: number;
  payload: unknown;
}

/** One accepted transition, as seen by listeners (mission-channel emitter). */
export interface LedgerTransition {
  entry: LedgerEntry;
  /** null on first registration. */
  from: LedgerStatus | null;
  to: LedgerStatus;
  by: LedgerActor;
  summary?: string;
  /** Present when `completed` was forced past a missing/failing gate. */
  forcedReason?: string;
  /** What this write itself supplied (not what the row kept from an earlier
   *  one): its summary as stored, `summaryCut` when the ledger cut it at
   *  LEDGER_SUMMARY_MAX_BYTES, and its evidence as graded. */
  report?: { summary?: string; summaryCut?: true; evidence?: CompletionEvidence };
}

export interface LedgerRegisterInput {
  id: string;
  taskWorkspaceId: string;
  ownerWorkspaceId: string;
  title: string;
  actor?: LedgerActor;
  dispatch?: LedgerDispatch;
  /** A task another PC runs (LedgerEntry.remote); its taskWorkspaceId must
   *  then be `remote:<spawnId>`. */
  remote?: LedgerRemote;
}

export interface LedgerUpdateInput {
  id: string;
  status: string;
  actor: LedgerActor;
  expectedRev: number;
  summary?: string;
  /** The summary is another agent's than the task's bot, which writes as the
   *  same `brain` (the ledger RPC knows which it is). */
  summaryBy?: 'agent';
  force?: boolean;
  reason?: string;
  /** On a move to `completed` only: what ended it (LedgerEntry.completion).
   *  Main's own in-process write; no RPC forwards it. */
  completion?: Extract<LedgerCompletion, { source: 'merge' }>;
  /** On a move to `review_requested` (worker report) or `completed` (system
   *  settle): completion evidence for a research / no-changes task. Validated
   *  with shared/completionEvidence; criteria stay on dispatch. */
  evidence?: CompletionEvidence | unknown;
  /** Ignored on write: the ledger grades `evidence` itself. Kept on the
   *  input type so in-process callers (taskGate) can pass the grade they
   *  already computed without a type error; workers via RPC/MCP never
   *  forward this field, and even if they did it would not stick. */
  verifiedItemCount?: number;
}

export type LedgerUpdateError =
  | 'not_found'
  | 'invalid_status'
  | 'stale_rev'
  | 'not_authorized'
  | 'illegal_transition'
  | 'gate_required'
  | 'force_reason_required'
  | 'persist_failed';

export type LedgerUpdateResult =
  | { ok: true; entry: LedgerEntry; noop?: true }
  | { ok: false; error: LedgerUpdateError; message: string; entry?: LedgerEntry };

export interface LedgerListFilter {
  ownerWorkspaceId?: string;
  taskWorkspaceId?: string;
  id?: string;
  /** Only working / input_required / review_requested. */
  openOnly?: boolean;
}

/** The transitions `actor` may actually make from `entry`'s current status, as
 *  a display string. Empty for a terminal status (nothing is reachable) and for
 *  an actor the authorization rule bars from every reachable one. */
function describeLegalMoves(entry: LedgerEntry, actor: LedgerActor): string {
  const reachable = LEDGER_TRANSITIONS[entry.status as LedgerStatus] ?? [];
  if (reachable.length === 0) return 'none — terminal';
  const mine = reachable.filter((to) => canActorSet(actor, entry, to));
  return mine.length > 0 ? mine.join(', ') : `none — ${actor.kind} may set none of ${reachable.join(', ')}`;
}

export const OPEN_LEDGER_STATUSES: readonly LedgerStatus[] = [
  'working',
  'input_required',
  'review_requested',
];

export function isOpenLedgerStatus(status: LedgerStatus): boolean {
  return OPEN_LEDGER_STATUSES.includes(status);
}

type LedgerLine =
  | { op: 'entry'; entry: LedgerEntry }
  | { op: 'snapshot'; entries: LedgerEntry[]; orphans: OrphanedEvent[]; lostUpTo?: number }
  /** The lines before it that cannot be read were found `at`. */
  | { op: 'gap'; at: number }
  | { op: 'orphaned_event'; event: OrphanedEvent }
  | { op: 'orphans_drained'; ownerWorkspaceId: string; upToSeq: number };

function isGap(v: unknown): v is { op: 'gap'; at: number } {
  const g = v as { op?: unknown; at?: unknown } | null;
  return typeof g === 'object' && g?.op === 'gap' && typeof g.at === 'number' && Number.isFinite(g.at);
}

export interface TaskLedgerOptions {
  /** The wmux data dir (already WMUX_DATA_SUFFIX-scoped by the caller). */
  dir: string;
  now?: () => number;
  rotateBytes?: number;
  retentionMs?: number;
  orphanMaxCount?: number;
  orphanMaxBytes?: number;
  log?: (line: string) => void;
  /** Called with every entry id the retention prune drops, so a host can
   *  release what it keyed on the id. */
  onPrune?: (id: string) => void;
  /** Applied to every entry before it is written or kept: main's host
   *  passes the redaction of stored bot secrets (factory/secretRedaction.ts).
   *  Returns the entry itself when nothing changed. */
  redact?: <T>(value: T) => T;
}

const SYSTEM_ACTOR = (workspaceId = 'daemon'): LedgerActor => ({ kind: 'system', workspaceId });

/** Keep the LAST `maxBytes` of `text` without splitting a UTF-8 sequence:
 *  after cutting, advance past any continuation bytes (10xxxxxx). */
export function truncateTail(text: string, maxBytes: number = LEDGER_GATE_TAIL_MAX_BYTES): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

/** Keep the FIRST `maxBytes` of `text` without splitting a UTF-8 sequence:
 *  back the cut up to the start of the sequence it landed inside. */
export function truncateHead(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/** Whether a row's no-changes skip was recorded for its current report
 *  (LedgerGateResult.reportRev). A row reported before reports were
 *  stamped takes the skip it holds; its next report does not. */
export function noChangesReceiptCurrent(entry: Pick<LedgerEntry, 'gate' | 'reportedAtRev'>): boolean {
  const r = entry.gate?.reportRev;
  return typeof r === 'number' && r === (entry.reportedAtRev ?? r);
}

function boundGate(gate: LedgerGateResult): LedgerGateResult {
  return {
    exitCode: gate.exitCode === null ? null : typeof gate.exitCode === 'number' ? gate.exitCode : null,
    tail: truncateTail(typeof gate.tail === 'string' ? gate.tail : ''),
    at: typeof gate.at === 'number' ? gate.at : Date.now(),
    command: truncateHead(typeof gate.command === 'string' ? gate.command : '', LEDGER_GATE_COMMAND_MAX_BYTES),
    recordedBy: 'system',
    // Carry the no-gate label through so the persisted entry says why exitCode is 0.
    ...(gate.skipped === 'no_gate_command' || gate.skipped === 'no_changes' ? { skipped: gate.skipped } : {}),
    // The HEAD the gate ran on, kept only when it is a full commit SHA.
    ...(typeof gate.headSha === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(gate.headSha) ? { headSha: gate.headSha } : {}),
  };
}

function isEntryShape(v: unknown): v is LedgerEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    typeof e.taskWorkspaceId === 'string' &&
    typeof e.ownerWorkspaceId === 'string' &&
    isLedgerStatus(e.status) &&
    typeof e.rev === 'number' &&
    typeof e.updatedAt === 'number'
  );
}

/** An absolute path (POSIX, a Windows drive or a UNC share) with no control
 *  character. */
function isRecordedGitDir(v: unknown): v is string {
  // eslint-disable-next-line no-control-regex
  return typeof v === 'string' && v.length <= 4096 && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(v) && !/[\x00-\x1f\x7f]/.test(v);
}

function copyDispatch(d: LedgerDispatch): LedgerDispatch {
  return {
    ...(d.workflow && /^wf-[a-f0-9]{24}$/.test(d.workflow.id) && Number.isInteger(d.workflow.step) && d.workflow.step >= 0 && d.workflow.step < 8 ? { workflow: { ...d.workflow } } : {}),
    origin: { kind: d.origin.kind, ...(d.origin.botId ? { botId: d.origin.botId } : {}), ...(typeof d.origin.tainted === 'boolean' ? { tainted: d.origin.tainted } : {}), ...(typeof d.origin.guest === 'boolean' ? { guest: d.origin.guest } : {}) },
    ...(d.preset ? { preset: d.preset } : {}),
    // Only the factory's own spelling of a repository (shared/repoKey.ts).
    ...(typeof d.repoKey === 'string' && normalizeRepoKey(d.repoKey) === d.repoKey ? { repoKey: d.repoKey } : {}),
    ...(isRecordedGitDir(d.gitCommonDir) ? { gitCommonDir: d.gitCommonDir } : {}),
    ...(isRecordedGitDir(d.gitWorktreeDir) ? { gitWorktreeDir: d.gitWorktreeDir } : {}),
    ...(isOriginPin(d.originPin) ? { originPin: d.originPin } : {}),
    ...(d.checkout ? { checkout: { sha: d.checkout.sha, detached: true as const } } : {}),
    ...(typeof d.baseOid === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(d.baseOid) ? { baseOid: d.baseOid } : {}),
    ...(d.threadId ? { threadId: d.threadId } : {}),
    ...(typeof d.askedAt === 'number' && Number.isFinite(d.askedAt) ? { askedAt: d.askedAt } : {}),
    ...(sanitizeConversationFolders(d.readFolders) ? { readFolders: sanitizeConversationFolders(d.readFolders) } : {}),
    ...(sanitizeRoutineRun(d.routineRun) ? { routineRun: sanitizeRoutineRun(d.routineRun) } : {}),
    ...(typeof d.handoffId === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(d.handoffId) ? { handoffId: d.handoffId } : {}),
    ...(Array.isArray(d.connectors) && d.connectors.length > 0 && d.connectors.length <= 8 && d.connectors.every((n) => typeof n === 'string' && /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(n))
      ? { connectors: [...d.connectors] }
      : {}),
    // Which of them went through main's signed-in gateway: a subset of the
    // connections kept above. The task's later checks (its messages, its
    // resume, its result's mark on the bot's conversation) read it here.
    ...(Array.isArray(d.gatewayConnectors) && d.gatewayConnectors.length > 0 && Array.isArray(d.connectors)
      && d.gatewayConnectors.every((n) => typeof n === 'string' && /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(n) && d.connectors!.includes(n))
      ? { gatewayConnectors: [...d.gatewayConnectors] }
      : {}),
    ...(d.browser?.source === 'bot' || d.browser?.source === 'owner_chrome'
      ? { browser: { source: d.browser.source, ...(d.browser.signedIn === true ? { signedIn: true as const } : {}) } }
      : {}),
    ...((() => { const c = sanitizeTaskCriteria(d.criteria); return c ? { criteria: c } : {}; })()),
    ...(d.reconciled === true ? { reconciled: true as const } : {}),
    // A nested task's lineage and stored write scope (#3021), each kept only
    // when well-formed.
    ...(isLineageId(d.root) ? { root: d.root } : {}),
    ...(Array.isArray(d.ancestors) && d.ancestors.length > 0 && d.ancestors.length <= MAX_FANOUT_DEPTH && d.ancestors.every(isLineageId)
      ? { ancestors: [...d.ancestors] }
      : {}),
    ...(typeof d.depth === 'number' && Number.isInteger(d.depth) && d.depth >= 1 && d.depth <= 8 ? { depth: d.depth } : {}),
    ...(isFileList(d.files) ? { files: [...d.files] } : {}),
    ...(d.filesShown === true ? { filesShown: true as const } : {}),
    ...((() => {
      const added = Array.isArray(d.filesAdded) ? d.filesAdded.filter((a) => isFileList(a?.files) && Number.isFinite(a.at)).slice(0, FANOUT_SCOPE_MAX_ENTRIES) : [];
      return added.length > 0 ? { filesAdded: added.map((a) => ({ files: [...a.files], at: a.at })) } : {};
    })()),
  };
}

/** A task's list of files as main stores it. */
function isFileList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.length <= FANOUT_SCOPE_MAX_ENTRIES
    && v.every((f) => typeof f === 'string' && f.length > 0 && f.length <= FANOUT_SCOPE_ENTRY_MAX_CHARS && !/\p{Cc}/u.test(f));
}

/** A workspace id as a nested task's lineage records it. */
function isLineageId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && !/\p{Cc}/u.test(v);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SPAWN_ID_RE = /^sp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BRANCH_ON_PC_RE = /^wmux\/remote\/sp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const boundedText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !/\p{Cc}/u.test(v);

/** A LedgerRemote as it may be stored, or null when it is not one. */
export function copyRemote(r: unknown): LedgerRemote | null {
  if (!r || typeof r !== 'object') return null;
  const o = r as Record<string, unknown>;
  if (typeof o.hostId !== 'string' || !UUID_RE.test(o.hostId) || !boundedText(o.pc, 256) || typeof o.spawnId !== 'string' || !SPAWN_ID_RE.test(o.spawnId)) return null;
  if (!boundedText(o.root, 64) || !(LEDGER_REMOTE_STATES as readonly unknown[]).includes(o.state)) return null;
  return {
    hostId: o.hostId, pc: o.pc, spawnId: o.spawnId, root: o.root, state: o.state as LedgerRemote['state'],
    ...(boundedText(o.code, 64) ? { code: o.code } : {}),
    ...(typeof o.linkId === 'string' && UUID_RE.test(o.linkId) ? { linkId: o.linkId } : {}),
    ...(boundedText(o.a2aTaskId, 128) ? { a2aTaskId: o.a2aTaskId } : {}),
    ...(typeof o.branchOnPc === 'string' && BRANCH_ON_PC_RE.test(o.branchOnPc) ? { branchOnPc: o.branchOnPc } : {}),
    ...(boundedText(o.baseNote, SPAWN_BASE_NOTE_MAX) ? { baseNote: o.baseNote } : {}),
    ...(o.withdrawn === true ? { withdrawn: true as const } : {}),
    ...(o.revoked === true ? { revoked: true as const } : {}),
    ...(typeof o.requestDigest === 'string' && /^[0-9a-f]{64}$/.test(o.requestDigest) ? { requestDigest: o.requestDigest } : {}),
    ...(isHomeRepo(o.homeRepo) ? { homeRepo: o.homeRepo } : {}),
    ...(o.from && typeof o.from === 'object' && typeof (o.from as { paneId?: unknown }).paneId === 'string' && PANE_ID_RE.test((o.from as { paneId: string }).paneId)
      ? { from: { paneId: (o.from as { paneId: string }).paneId } } : {}),
    ...(copyWaiting(o.waiting) ? { waiting: copyWaiting(o.waiting)! } : {}),
    ...(typeof o.goneSeenAt === 'number' && Number.isFinite(o.goneSeenAt) && o.goneSeenAt > 0 ? { goneSeenAt: o.goneSeenAt } : {}),
    ...(typeof o.reportId === 'string' && A2A_REMOTE_MESSAGE_ID_RE.test(o.reportId) ? { reportId: o.reportId } : {}),
    ...(copyPool(o.pool) ? { pool: copyPool(o.pool)! } : {}),
    ...(parseA2aRemoteProgress(o.progress) ? { progress: parseA2aRemoteProgress(o.progress)! } : {}),
  };
}

const epochMs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

function copyPool(p: unknown): LedgerRemotePool | null {
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  if (typeof o.attempt !== 'number' || !Number.isInteger(o.attempt) || o.attempt < 0 || o.attempt > LEDGER_POOL_ATTEMPTS_MAX) return null;
  const refusals = Array.isArray(o.refusals)
    ? o.refusals.flatMap((x: unknown) => {
      const r = x && typeof x === 'object' ? x as { hostId?: unknown; at?: unknown } : null;
      return r && typeof r.hostId === 'string' && UUID_RE.test(r.hostId) && epochMs(r.at) ? [{ hostId: r.hostId, at: r.at }] : [];
    }).slice(-LEDGER_POOL_REFUSALS_MAX)
    : [];
  return {
    attempt: o.attempt,
    ...(refusals.length > 0 ? { refusals } : {}),
    ...(epochMs(o.heldSince) ? { heldSince: o.heldSince } : {}),
    ...(typeof o.rootHash === 'string' && /^[0-9a-f]{32}$/.test(o.rootHash) ? { rootHash: o.rootHash } : {}),
  };
}

const PANE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** A recorded home repository: an absolute path (either platform's form) with no control character. */
const isHomeRepo = (v: unknown): v is string =>
  boundedText(v, 4096) && (path.posix.isAbsolute(v) || path.win32.isAbsolute(v));
const isIso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));

function copyWaiting(w: unknown): LedgerRemoteWaiting | null {
  if (!w || typeof w !== 'object') return null;
  const o = w as Record<string, unknown>;
  if ((o.on !== 'question' && o.on !== 'usage-limit') || !isIso(o.since)) return null;
  return {
    on: o.on, since: o.since,
    ...(o.on === 'question' && (LEDGER_REMOTE_QUESTIONS as readonly unknown[]).includes(o.question) ? { question: o.question as LedgerRemoteWaiting['question'] } : {}),
    ...(o.on === 'usage-limit' && isIso(o.resetsAt) ? { resetsAt: o.resetsAt } : {}),
  };
}

/** A loaded row with its `remote` checked: an unreadable one is dropped, the
 *  row kept (its `remote:` workspace id still marks it remote). */
function withCheckedRemote(e: LedgerEntry): LedgerEntry {
  if (e.remote === undefined) return e;
  const remote = copyRemote(e.remote);
  if (remote) return { ...e, remote };
  const { remote: _dropped, ...rest } = e;
  return rest;
}

/** Capped connections one row keeps a count for. A task carries at most
 *  CONNECTOR_LIMITS.PER_FANOUT per dispatch, but a resumed one may call others
 *  and a recreated connection has a new id, so this is a sanity bound only:
 *  a write past it is refused, never one already kept dropped. */
const CONNECTOR_CALLS_MAX = 64;
const CONNECTOR_CALLS_ID_RE = /^con-[0-9a-f]{8}$/;
const CONNECTOR_CALLS_NAME_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

/** One capped connection's call count as it may be stored, or null. */
function copyConnectorCallsOne(v: unknown): LedgerConnectorCalls | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 1_000_000;
  if (typeof o.name !== 'string' || !CONNECTOR_CALLS_NAME_RE.test(o.name)) return null;
  if (!count(o.calls) || !count(o.limit) || o.limit < 1) return null;
  return { name: o.name, calls: o.calls, limit: o.limit, ...(o.reached === true ? { reached: true as const } : {}) };
}

/** A task's capped connection call counts as they may be stored (by
 *  connection id), or null when none is readable. A count keyed by name
 *  (written only by an unreleased build) is not one and is left out. */
export function copyConnectorCalls(v: unknown): Record<string, LedgerConnectorCalls> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, LedgerConnectorCalls> = {};
  for (const [id, raw] of Object.entries(v as Record<string, unknown>)) {
    if (Object.keys(out).length >= CONNECTOR_CALLS_MAX) break;
    if (!CONNECTOR_CALLS_ID_RE.test(id)) continue;
    const one = copyConnectorCallsOne(raw);
    if (one) out[id] = one;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A capped connection's stored count merged with a newer report: the count
 *  never goes down, and a refusal stays marked unless the new limit is above
 *  the calls stored before it (the owner raised it). Pure. */
export function mergeConnectorCalls(stored: LedgerConnectorCalls | undefined, next: LedgerConnectorCalls): LedgerConnectorCalls {
  const calls = Math.max(stored?.calls ?? 0, next.calls);
  const reached = next.reached === true || (stored?.reached === true && !(next.limit > (stored?.calls ?? 0)));
  return { name: next.name, calls, limit: next.limit, ...(reached ? { reached: true as const } : {}) };
}

/** A loaded row with its `connectorCalls` checked: an unreadable one is
 *  dropped, the row kept. */
function withCheckedCalls(e: LedgerEntry): LedgerEntry {
  if (e.connectorCalls === undefined) return e;
  const connectorCalls = copyConnectorCalls(e.connectorCalls);
  if (connectorCalls) return { ...e, connectorCalls };
  const { connectorCalls: _dropped, ...rest } = e;
  return rest;
}

const PR_GRADE_VALUES = new Set(['green', 'red', 'pending', 'none', 'unsettled', 'closed']);
const PR_GRADE_URL_RE = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d{0,9}$/i;
const PR_GRADE_SHA_RE = /^[0-9a-f]{7,64}$/i;

/** One PR grade as it may be stored, or null. */
function copyPrGradeOne(v: unknown): LedgerPrGrade | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.prNumber !== 'number' || !Number.isInteger(o.prNumber) || o.prNumber < 1) return null;
  if (typeof o.headSha !== 'string' || !PR_GRADE_SHA_RE.test(o.headSha)) return null;
  if (typeof o.grade !== 'string' || !PR_GRADE_VALUES.has(o.grade)) return null;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at < 0) return null;
  const failing = o.grade === 'red' && Array.isArray(o.failing)
    ? o.failing.filter((n): n is string => typeof n === 'string' && n.length > 0).map((n) => n.slice(0, 200)).slice(0, LEDGER_PR_GRADE_FAILING_MAX)
    : [];
  return { prNumber: o.prNumber, headSha: o.headSha, grade: o.grade as LedgerPrGrade['grade'], ...(failing.length > 0 ? { failing } : {}), at: o.at };
}

/** A task's PR grades as they may be stored (by PR URL), or null when none is readable. */
export function copyPrGrades(v: unknown): Record<string, LedgerPrGrade> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, LedgerPrGrade> = {};
  for (const [url, raw] of Object.entries(v as Record<string, unknown>)) {
    if (Object.keys(out).length >= LEDGER_PR_GRADES_MAX) break;
    if (!PR_GRADE_URL_RE.test(url)) continue;
    const one = copyPrGradeOne(raw);
    if (one) out[url] = one;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A loaded row with its `prGrades` checked: an unreadable one is dropped, the row kept. */
function withCheckedPrGrades(e: LedgerEntry): LedgerEntry {
  if (e.prGrades === undefined) return e;
  const prGrades = copyPrGrades(e.prGrades);
  if (prGrades) return { ...e, prGrades };
  const { prGrades: _dropped, ...rest } = e;
  return rest;
}

/** The same for its `sameFailure`. */
function withCheckedSameFailure(e: LedgerEntry): LedgerEntry {
  return e.sameFailure === undefined ? e : { ...e, sameFailure: copySameFailure(e.sameFailure) };
}

/** A record of changed files as it may be stored, or undefined. */
function copyChanged(v: unknown): LedgerChangedFiles | undefined {
  const o = v && typeof v === 'object' ? (v as Partial<LedgerChangedFiles>) : {};
  const paths = (p: unknown): p is string[] => Array.isArray(p) && p.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 1_000);
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (typeof o.headSha !== 'string' || !/^[0-9a-f]{40,64}$/.test(o.headSha) || !count(o.count) || !count(o.outsideCount) || !paths(o.paths) || !paths(o.outside)) return undefined;
  return { headSha: o.headSha, count: o.count, paths: o.paths.slice(0, LEDGER_CHANGED_PATHS_MAX), outsideCount: o.outsideCount, outside: o.outside.slice(0, LEDGER_CHANGED_PATHS_MAX) };
}

/** The same for its `changed`. */
function withCheckedChanged(e: LedgerEntry): LedgerEntry {
  return e.changed === undefined ? e : { ...e, changed: copyChanged(e.changed) };
}

/** The same for its `forced`. */
function withCheckedForced(e: LedgerEntry): LedgerEntry {
  const f = e.forced as Partial<NonNullable<LedgerEntry['forced']>> | null | undefined;
  if (f === undefined || (f && typeof f.reason === 'string' && Number.isSafeInteger(f.from) && (f.from as number) >= 0)) return e;
  return { ...e, forced: undefined };
}

function isOrphanShape(v: unknown): v is OrphanedEvent {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.ownerWorkspaceId === 'string' && typeof o.seq === 'number' && 'payload' in o;
}

function orphanBytes(o: OrphanedEvent): number {
  return Buffer.byteLength(JSON.stringify(o), 'utf8');
}

export class TaskLedger {
  private readonly filePath: string;
  private readonly dir: string;
  private readonly now: () => number;
  private readonly rotateBytes: number;
  private readonly retentionMs: number;
  private readonly orphanMaxCount: number;
  private readonly orphanMaxBytes: number;
  private readonly log: (line: string) => void;
  private readonly onPrune: (id: string) => void;
  private readonly redact: <T>(value: T) => T;
  private readonly entries = new Map<string, LedgerEntry>();
  private orphans: OrphanedEvent[] = [];
  private readonly listeners = new Set<(t: LedgerTransition) => void>();
  /** Every write runs inside this chain — checks, append and commit together. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Includes queued writes, so recovery never waits behind an older mutation. */
  private pendingMutations = 0;
  /** Files the load found and could not read; each counts as a skipped line. */
  private unreadFiles = 0;
  /** Lines the last load skipped (torn tail / malformed): what they held is
   *  not in `list`. */
  readonly skippedLines: number;
  /** A log that is there could not be read at all: what `list` misses is not
   *  known. */
  readonly unreadable: boolean;
  /** Entries of up to then may be missing (lines that could not be read);
   *  0: none. */
  private gapAt = 0;
  /** True when the last load recovered from the rotated `.1` file. */
  readonly recoveredFromRotated: boolean;

  constructor(opts: TaskLedgerOptions) {
    assertNotLiveWmuxPath(opts.dir);
    this.dir = opts.dir;
    this.filePath = getTaskLedgerPath(opts.dir);
    this.now = opts.now ?? Date.now;
    this.rotateBytes = opts.rotateBytes ?? LEDGER_ROTATE_BYTES;
    this.retentionMs = opts.retentionMs ?? LEDGER_TERMINAL_RETENTION_MS;
    this.orphanMaxCount = opts.orphanMaxCount ?? LEDGER_ORPHAN_MAX_COUNT;
    this.orphanMaxBytes = opts.orphanMaxBytes ?? LEDGER_ORPHAN_MAX_BYTES;
    this.log = opts.log ?? (() => undefined);
    this.onPrune = opts.onPrune ?? (() => undefined);
    this.redact = opts.redact ?? (<T>(value: T) => value);
    const loaded = this.replay();
    this.skippedLines = loaded.skipped;
    this.unreadable = this.unreadFiles > 0;
    this.recoveredFromRotated = loaded.recovered;
    this.pruneTerminal();
  }

  get path(): string {
    return this.filePath;
  }

  // ── reads ────────────────────────────────────────────────────────────────

  get lostUpTo(): number {
    return this.gapAt;
  }

  get(id: string): LedgerEntry | null {
    return this.entries.get(id) ?? null;
  }

  /** The entry whose task workspace is `taskWorkspaceId` (a task has exactly
   *  one dedicated workspace; a re-used workspace id resolves to the newest). */
  findByTaskWorkspace(taskWorkspaceId: string): LedgerEntry | null {
    let best: LedgerEntry | null = null;
    for (const e of this.entries.values()) {
      if (e.taskWorkspaceId !== taskWorkspaceId) continue;
      if (!best || e.updatedAt > best.updatedAt) best = e;
    }
    return best;
  }

  /** Same, but only an OPEN entry: a finished task's workspace must not keep
   *  routing events to the brain. */
  findOpenByTaskWorkspace(taskWorkspaceId: string): LedgerEntry | null {
    const e = this.findByTaskWorkspace(taskWorkspaceId);
    return e && isOpenLedgerStatus(e.status) ? e : null;
  }

  list(filter: LedgerListFilter = {}): LedgerEntry[] {
    this.pruneTerminal();
    const out: LedgerEntry[] = [];
    for (const e of this.entries.values()) {
      if (filter.id !== undefined && e.id !== filter.id) continue;
      if (filter.ownerWorkspaceId !== undefined && e.ownerWorkspaceId !== filter.ownerWorkspaceId) continue;
      if (filter.taskWorkspaceId !== undefined && e.taskWorkspaceId !== filter.taskWorkspaceId) continue;
      if (filter.openOnly && !isOpenLedgerStatus(e.status)) continue;
      out.push(e);
    }
    out.sort((a, b) => a.updatedAt - b.updatedAt);
    return out;
  }

  onTransition(listener: (t: LedgerTransition) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ── writes ───────────────────────────────────────────────────────────────

  /** Mirror an existing WorkTask into the ledger as `working`. Idempotent:
   *  an already-registered id returns its live entry and writes nothing.
   *  Rejects when the line could not be persisted (nothing is committed). */
  register(input: LedgerRegisterInput): Promise<LedgerEntry> {
    return this.serialize(async () => {
      const existing = this.entries.get(input.id);
      if (existing) {
        // A row mirrored before its fan-out registered it (the reconciler)
        // gets the dispatch once; a recorded dispatch is never replaced,
        // except the reconciler's own (origin only) by the full one.
        if (input.dispatch && (!existing.dispatch || (existing.dispatch.reconciled === true && input.dispatch.reconciled !== true))) {
          // What the bot added to its list meanwhile stays.
          const added = existing.dispatch?.filesAdded;
          const entry: LedgerEntry = this.redact({ ...existing, dispatch: copyDispatch({ ...input.dispatch, ...(added ? { filesAdded: added } : {}) }) });
          await this.append({ op: 'entry', entry });
          this.entries.set(entry.id, entry);
          return entry;
        }
        return existing;
      }
      const by = input.actor ?? SYSTEM_ACTOR();
      const remote = input.remote === undefined ? undefined : copyRemote(input.remote);
      if (input.remote !== undefined && (!remote || input.taskWorkspaceId !== `${REMOTE_TASK_WORKSPACE_PREFIX}${remote.spawnId}`)) {
        throw new Error(`ledger: the remote record of task ${input.id} is not valid`);
      }
      const entry: LedgerEntry = this.redact({
        schemaVersion: LEDGER_SCHEMA_VERSION,
        id: input.id,
        taskWorkspaceId: input.taskWorkspaceId,
        ownerWorkspaceId: input.ownerWorkspaceId,
        // Redacted before the cut, so a cut never keeps part of a value.
        title: truncateHead(this.redact(input.title), LEDGER_SUMMARY_MAX_BYTES),
        status: 'working',
        rev: 1,
        updatedAt: this.now(),
        updatedBy: by,
        ...(input.dispatch ? { dispatch: copyDispatch(input.dispatch) } : {}),
        ...(remote ? { remote } : {}),
      });
      await this.append({ op: 'entry', entry });
      this.entries.set(entry.id, entry);
      this.emit({ entry, from: null, to: 'working', by });
      return entry;
    });
  }

  /** `guard` is main's in-process commit check, never accepted from RPC data. */
  update(input: LedgerUpdateInput, guard?: () => boolean): Promise<LedgerUpdateResult> {
    return this.serialize(() => this.updateLocked(input, guard));
  }

  /** Main-only recovery admission: a fresh proof must not wait in the queue. */
  updateIfIdle(input: LedgerUpdateInput, guard: () => boolean): Promise<LedgerUpdateResult | null> {
    return this.pendingMutations > 0 ? Promise.resolve(null) : this.update(input, guard);
  }

  private async updateLocked(input: LedgerUpdateInput, guard?: () => boolean): Promise<LedgerUpdateResult> {
    const entry = this.entries.get(input.id);
    if (!entry) return { ok: false, error: 'not_found', message: `no ledger entry for task ${input.id}` };
    // Authorization comes before anything that reads the entry back: a
    // caller that may not see this task learns nothing about it.
    if (!canActorSee(input.actor, entry)) {
      return {
        ok: false,
        error: 'not_authorized',
        message: `${input.actor.kind} ${input.actor.workspaceId} may not change task ${input.id}`,
      };
    }
    if (!isLedgerStatus(input.status)) {
      return { ok: false, error: 'invalid_status', message: `unknown status "${input.status}"`, entry };
    }
    const next = input.status;
    if (input.expectedRev !== entry.rev) {
      return {
        ok: false,
        error: 'stale_rev',
        message: `expectedRev ${input.expectedRev} but the entry is at rev ${entry.rev} — re-read and retry`,
        entry,
      };
    }
    if (!canActorSet(input.actor, entry, next)) {
      return {
        ok: false,
        error: 'not_authorized',
        message: `${input.actor.kind} ${input.actor.workspaceId} may not set ${next} on task ${entry.id}`,
        entry,
      };
    }
    if (!canTransition(entry.status, next)) {
      return {
        ok: false,
        error: 'illegal_transition',
        // Name the legal moves — and only the ones THIS actor may make, or the
        // message advertises a transition the authorization check would refuse
        // one line later. A bare "working → completed is not allowed" told the
        // caller it was wrong and nothing about what to do instead (finding 14).
        // `?? []` because the status is replayed from disk: an unknown/legacy
        // one reaches here (canTransition already refused it) and must not throw.
        message:
          `${entry.status} → ${next} is not an allowed transition ` +
          `(allowed from ${entry.status} for ${input.actor.kind}: ${describeLegalMoves(entry, input.actor)})`,
        entry,
      };
    }
    if (entry.status === next) return { ok: true, entry, noop: true };
    let forcedReason: string | undefined;
    if (next === 'completed') {
      if (input.actor.kind !== 'brain') {
        return {
          ok: false,
          error: 'not_authorized',
          message: 'only the owning brain may mark a task completed',
          entry,
        };
      }
      // Provenance, not just value: the gate must have been RECORDED by the
      // gate runner (system). A gate that arrived on the wire never counts.
      const gate = entry.gate;
      // A no-changes skip holds for the report it was recorded on only: a
      // task sent back and reported again needs a record of its own.
      const staleSkip = gate?.skipped === 'no_changes' && !noChangesReceiptCurrent(entry);
      const gatePassed = gate !== undefined && gate.recordedBy === 'system' && gate.exitCode === 0 && !staleSkip;
      if (!gatePassed && !isResearchDispatch(entry.dispatch)) {
        if (input.force !== true) {
          return {
            ok: false,
            error: 'gate_required',
            message: staleSkip
              ? 'the no-changes skip on this task was recorded for an earlier report; the current report has no gate result yet'
              : gate
              ? `the recorded gate did not pass (exitCode ${String(gate.exitCode)}); run the gate again or force with a reason`
              : 'no gate result recorded for this task; run the gate first or force with a reason',
            entry,
          };
        }
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (!reason) {
          return {
            ok: false,
            error: 'force_reason_required',
            message: 'force: true requires a non-empty reason',
            entry,
          };
        }
        forcedReason = truncateHead(this.redact(reason), LEDGER_SUMMARY_MAX_BYTES);
      }
    }
    const givenFull = typeof input.summary === 'string' && input.summary.trim().length > 0 ? this.redact(input.summary.trim()) : undefined;
    const given = givenFull !== undefined ? truncateHead(givenFull, LEDGER_SUMMARY_MAX_BYTES) : undefined;
    const base = given ?? entry.summary;
    const summary =
      forcedReason !== undefined
        ? truncateHead(`${base ? `${base} ` : ''}[forced: ${forcedReason}]`, LEDGER_SUMMARY_MAX_BYTES)
        : base;
    // Research / no-changes evidence: graded here so a worker cannot claim
    // verifiedItemCount. Each report replaces the evidence (none or malformed
    // clears it, so an earlier report's grade never carries over); on a
    // system/brain completion of a non-code task, grade what is there
    // (0 = Not verified).
    let evidencePatch: { evidence?: LedgerEntry['evidence']; verifiedItemCount?: number } = {};
    const nonCode = isResearchDispatch(entry.dispatch) || entry.gate?.skipped === 'no_changes';
    if (next === 'review_requested') {
      const graded = input.evidence !== undefined ? gradeNonCodeEvidence(input.evidence) : null;
      evidencePatch = graded?.evidence
        ? { evidence: graded.evidence, verifiedItemCount: graded.verifiedItemCount }
        : { evidence: undefined, verifiedItemCount: undefined };
    } else if (next === 'completed' && nonCode) {
      const raw = input.evidence !== undefined ? input.evidence : entry.evidence;
      const graded = gradeNonCodeEvidence(raw);
      // Grade is authoritative. input.verifiedItemCount is ignored for every
      // actor — workers via RPC/MCP must never raise the grade, and the
      // in-process settle (taskGate) passes no evidence, so the ledger's
      // count of the row's current evidence stays the single source of truth.
      evidencePatch = {
        ...(graded.evidence ? { evidence: graded.evidence } : entry.evidence ? { evidence: entry.evidence } : {}),
        verifiedItemCount: graded.verifiedItemCount,
      };
    }

    const updated: LedgerEntry = this.redact({
      ...entry,
      status: next,
      rev: entry.rev + 1,
      updatedAt: this.now(),
      updatedBy: input.actor,
      ...(summary !== undefined ? { summary } : {}),
      // A merge is main's write and heads the words the row had: still theirs.
      ...(given !== undefined && !input.completion ? { summaryBy: input.summaryBy ?? input.actor.kind } : {}),
      ...(forcedReason !== undefined && summary !== undefined ? { forced: { reason: forcedReason, from: Math.min(base ? base.length + 1 : 0, summary.length) } } : {}),
      // A new report: what a no-changes skip is recorded for.
      ...(next === 'review_requested' ? { reportedAtRev: entry.rev + 1 } : {}),
      ...(next === 'completed' && input.completion?.source === 'merge' && Number.isInteger(input.completion.pr) && input.completion.pr > 0
        ? { completion: { source: 'merge' as const, pr: input.completion.pr } }
        : next === 'completed' && input.force !== true && entry.status === 'review_requested'
          && entry.updatedBy.kind === 'system' && entry.gate?.recordedBy === 'system'
          && entry.gate.exitCode === 0 && !entry.gate.skipped && entry.gate.headSha
          && entry.reportedAtRev !== undefined && entry.gate.reportRev === entry.reportedAtRev
          ? { completion: { source: 'gate' as const, headSha: entry.gate.headSha, reportRev: entry.reportedAtRev } }
          : { completion: undefined }),
      ...evidencePatch,
    });
    if (guard && !guard()) return { ok: true, entry, noop: true };
    try {
      await this.append({ op: 'entry', entry: updated });
    } catch (err) {
      return { ok: false, error: 'persist_failed', message: `ledger write failed: ${String(err)}`, entry };
    }
    this.entries.set(updated.id, updated);
    this.emit({
      entry: updated,
      from: entry.status,
      to: next,
      by: input.actor,
      ...(updated.summary !== undefined ? { summary: updated.summary } : {}),
      ...(forcedReason !== undefined ? { forcedReason: this.redact(forcedReason) } : {}),
      report: {
        ...(given !== undefined ? { summary: given, ...(given.length < (givenFull ?? given).length ? { summaryCut: true as const } : {}) } : {}),
        ...(input.evidence !== undefined && updated.evidence ? { evidence: updated.evidence } : {}),
      },
    });
    return { ok: true, entry: updated };
  }

  /** The gate runner's write: attach a gate result to an entry. SYSTEM only —
   *  this is the one provenance `completed` trusts. Bumps the rev (a brain
   *  holding an older rev re-reads and sees the result). No status change,
   *  no transition event.
   *
   *  `expectedRev` is the same compare-and-swap `update()` enforces, and it
   *  belongs INSIDE this serialized section for the same reason: a caller that
   *  read the rev, compared it, and then awaited this call was comparing across
   *  an await, and any write that landed in between was silently overwritten. */
  recordGate(
    id: string,
    gate: LedgerGateResult,
    actor: LedgerActor = SYSTEM_ACTOR(),
    expectedRev?: number,
  ): Promise<LedgerUpdateResult> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry) return { ok: false, error: 'not_found', message: `no ledger entry for task ${id}` };
      if (actor.kind !== 'system') {
        return { ok: false, error: 'not_authorized', message: 'only the gate runner (system) may record a gate result', ...(canActorSee(actor, entry) ? { entry } : {}) };
      }
      if (expectedRev !== undefined && expectedRev !== entry.rev) {
        return {
          ok: false,
          error: 'stale_rev',
          message: `expectedRev ${expectedRev} but the entry is at rev ${entry.rev} — re-read and retry`,
          entry,
        };
      }
      // An ended task keeps the record it ended on: a gate that finishes
      // after the task was completed or cancelled grades nothing.
      if (entry.status === 'completed' || entry.status === 'cancelled') {
        return {
          ok: false,
          error: 'illegal_transition',
          message: `task ${id} is ${entry.status}: a gate result is recorded only on an open task`,
          entry,
        };
      }
      // A no-changes skip is about one report: only on a reported row, and
      // stamped with that report (never with a rev the caller supplies).
      const noChanges = gate.skipped === 'no_changes';
      if (noChanges && entry.status !== 'review_requested') {
        return {
          ok: false,
          error: 'illegal_transition',
          message: `task ${id} is ${entry.status}: a no-changes skip is recorded only on a reported task`,
          entry,
        };
      }
      const bounded = boundGate(this.redact(gate));
      const updated: LedgerEntry = this.redact({
        ...entry,
        sameFailure: nextSameFailure(entry.sameFailure, bounded),
        gate: entry.status === 'review_requested' ? { ...bounded, reportRev: entry.reportedAtRev ?? entry.rev } : bounded,
        rev: entry.rev + 1,
        updatedAt: this.now(),
        updatedBy: actor,
      });
      try {
        await this.append({ op: 'entry', entry: updated });
      } catch (err) {
        return { ok: false, error: 'persist_failed', message: `ledger write failed: ${String(err)}`, entry };
      }
      this.entries.set(id, updated);
      return { ok: true, entry: updated };
    });
  }

  /** A task's worker reopened in a new workspace (a resume whose pane was
   *  gone): the row names that workspace from now on, so the worker there
   *  reads and moves its own task. SYSTEM only; the same compare-and-swap as
   *  `update()`. Bumps the rev; no status change, no transition event. */
  rebindTaskWorkspace(input: {
    id: string;
    taskWorkspaceId: string;
    actor: LedgerActor;
    expectedRev: number;
  }): Promise<LedgerUpdateResult> {
    return this.serialize(async () => {
      const entry = this.entries.get(input.id);
      if (!entry) return { ok: false, error: 'not_found', message: `no ledger entry for task ${input.id}` };
      if (input.actor.kind !== 'system') {
        return { ok: false, error: 'not_authorized', message: 'only the system may move a task to another workspace', ...(canActorSee(input.actor, entry) ? { entry } : {}) };
      }
      // A task another PC runs has no workspace here to move to.
      if (entry.remote || entry.taskWorkspaceId.startsWith(REMOTE_TASK_WORKSPACE_PREFIX)) {
        return { ok: false, error: 'not_authorized', message: `task ${input.id} runs on another PC; it has no workspace here`, entry };
      }
      if (input.expectedRev !== entry.rev) {
        return {
          ok: false,
          error: 'stale_rev',
          message: `expectedRev ${input.expectedRev} but the entry is at rev ${entry.rev} — re-read and retry`,
          entry,
        };
      }
      if (entry.taskWorkspaceId === input.taskWorkspaceId) return { ok: true, entry, noop: true };
      const updated: LedgerEntry = this.redact({
        ...entry,
        taskWorkspaceId: input.taskWorkspaceId,
        rev: entry.rev + 1,
        updatedAt: this.now(),
        updatedBy: input.actor,
      });
      try {
        await this.append({ op: 'entry', entry: updated });
      } catch (err) {
        return { ok: false, error: 'persist_failed', message: `ledger write failed: ${String(err)}`, entry };
      }
      this.entries.set(input.id, updated);
      return { ok: true, entry: updated };
    });
  }

  /** What this PC learned of a task another PC runs: its request's state,
   *  link, or that it was withdrawn here. SYSTEM write; bumps the rev; no
   *  status change, no transition event. Resolves with the row as it is
   *  afterwards, or null for a row that is not remote.
   *
   *  `text`: why the row waits, when only that changed, written with the
   *  patch in one write. Only onto an input_required row as it was read
   *  (`expectedRev`): otherwise only the patch is written, and the next pass
   *  reads the row again. */
  updateRemote(
    id: string,
    patch: Partial<Omit<LedgerRemote, 'hostId' | 'spawnId' | 'homeRepo'>>,
    text?: { summary: string; expectedRev: number },
    /** Only while the row is still in this state on this spawn id: otherwise it is left as it is. */
    expect?: { state: LedgerRemote['state']; spawnId: string },
  ): Promise<LedgerEntry | null> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry?.remote) return null;
      if (expect && (entry.remote.state !== expect.state || entry.remote.spawnId !== expect.spawnId)) return entry;
      // The home repository is the one fanout_start recorded: no patch moves it.
      const remote = copyRemote({ ...entry.remote, ...patch, homeRepo: entry.remote.homeRepo });
      if (!remote) throw new Error(`ledger: the remote record of task ${id} would not be valid`);
      const current = text !== undefined && entry.rev === text.expectedRev && entry.status === 'input_required';
      const summary = current && text.summary.trim().length > 0
        ? truncateHead(this.redact(text.summary.trim()), LEDGER_SUMMARY_MAX_BYTES)
        : entry.summary;
      if (JSON.stringify(remote) === JSON.stringify(entry.remote) && summary === entry.summary) return entry;
      const updated: LedgerEntry = this.redact({
        ...entry, remote, ...(summary !== undefined && summary !== entry.summary ? { summary, summaryBy: 'system' as const } : {}), rev: entry.rev + 1, updatedAt: this.now(), updatedBy: SYSTEM_ACTOR(),
      });
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return updated;
    });
  }

  /** A held pool row (`remote.pool`, state `held`, still open) placed on
   *  another PC: its host, name, spawn id and root id (that PC's id for the
   *  folder) change and it is `sent` again,
   *  as one write. Any other row is left as it is: a row with a request out
   *  is never moved, so a task is asked of one PC at a time. Resolves with
   *  the row afterwards, or null when it was not moved. */
  placeRemote(
    id: string,
    place: { hostId: string; pc: string; spawnId: string; root: string; attempt: number },
    /** A row first held at or before this (epoch ms) is past its time: it is not moved. */
    heldNotBefore?: number,
  ): Promise<LedgerEntry | null> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      const r = entry?.remote;
      if (!entry || !r?.pool || r.state !== 'held' || !isOpenLedgerStatus(entry.status)) return null;
      if (place.attempt <= r.pool.attempt || place.attempt > LEDGER_POOL_ATTEMPTS_MAX) return null;
      if (heldNotBefore !== undefined && r.pool.heldSince !== undefined && r.pool.heldSince <= heldNotBefore) return null;
      // The new placement starts clean: no code, no link, no waiting from the one before.
      const remote = copyRemote({
        hostId: place.hostId, pc: place.pc, spawnId: place.spawnId, root: place.root, state: 'sent',
        ...(r.requestDigest ? { requestDigest: r.requestDigest } : {}), ...(r.from ? { from: r.from } : {}), ...(r.homeRepo ? { homeRepo: r.homeRepo } : {}),
        pool: { ...r.pool, attempt: place.attempt },
      });
      if (!remote) throw new Error(`ledger: the remote record of task ${id} would not be valid`);
      const updated: LedgerEntry = this.redact({ ...entry, remote, rev: entry.rev + 1, updatedAt: this.now(), updatedBy: SYSTEM_ACTOR() });
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return updated;
    });
  }

  /** The origin pin of a task whose dispatch records none (a row written
   *  before pins existed), set once: a recorded pin is never replaced.
   *  Resolves with the pin the row holds afterwards, or null when the row has
   *  no dispatch or `pin` is not a pin. No status change, no rev bump, no
   *  transition event. */
  recordOriginPin(id: string, pin: string): Promise<string | null> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry?.dispatch) return null;
      if (entry.dispatch.originPin) return entry.dispatch.originPin;
      if (!isOriginPin(pin)) return null;
      const updated: LedgerEntry = this.redact({ ...entry, dispatch: copyDispatch({ ...entry.dispatch, originPin: pin }) });
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return pin;
    });
  }

  /** Connected folders whose words main hands a task's worker after its start
   *  (LedgerDispatch.readFolders), added to those it has. No status change, no
   *  rev bump, no transition event. Resolves true once the row holds them;
   *  false for a row with no dispatch. */
  recordReadFolders(id: string, folders: readonly string[]): Promise<boolean> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry?.dispatch) return false;
      const had = entry.dispatch.readFolders;
      if (had && folders.every((f) => had.includes(f))) return true;
      const updated: LedgerEntry = { ...entry, dispatch: copyDispatch({ ...entry.dispatch, readFolders: [...(had ?? []), ...folders] }) };
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return true;
    });
  }

  /** Files a bot lets its task change beside those agreed at the start
   *  (LedgerDispatch.filesAdded), kept apart from them with the time. No
   *  status change, no rev bump, no transition event. Resolves with why not,
   *  or null once the row holds them. */
  addFiles(id: string, files: readonly string[], at: number): Promise<string | null> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry?.dispatch?.files) return 'the task was started with no list of files';
      const fresh = filesToAdd(entry.dispatch, files);
      if ('error' in fresh) return fresh.error;
      if (fresh.length === 0) return null;
      const dispatch = copyDispatch({ ...entry.dispatch, filesAdded: [...(entry.dispatch.filesAdded ?? []), { files: fresh, at }] });
      const updated: LedgerEntry = this.redact({ ...entry, dispatch });
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return null;
    });
  }

  /** A capped connection's call count for a bot task, counted by main's
   *  signed-in gateway (main/connectors/workerGateway.ts), merged in place
   *  (mergeConnectorCalls: never lowered). No status change, no rev bump, no
   *  transition event. Resolves with the row afterwards, or null for an
   *  unknown row, a record that is not one, or a row already holding
   *  CONNECTOR_CALLS_MAX other connections. */
  recordConnectorCalls(id: string, connectorId: string, record: LedgerConnectorCalls): Promise<LedgerEntry | null> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry || !CONNECTOR_CALLS_ID_RE.test(connectorId)) return null;
      const next = copyConnectorCallsOne(record);
      if (!next) return null;
      const kept = entry.connectorCalls ?? {};
      if (!kept[connectorId] && Object.keys(kept).length >= CONNECTOR_CALLS_MAX) return null;
      const connectorCalls = { ...kept, [connectorId]: mergeConnectorCalls(kept[connectorId], next) };
      const updated: LedgerEntry = { ...entry, connectorCalls };
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return updated;
    });
  }

  /** A PR's grade for a task, recorded by main after the task's report
   *  (main/metadata/prGradeHost.ts). Written only when it differs from the
   *  one kept (grade, head or failing names): a repeat keeps the first `at`
   *  (`changed` false). The grade passes the ledger's secret redactor first.
   *  No status change, no rev bump, no transition event. Resolves with the
   *  row afterwards (unchanged on a repeat), or null for an unknown row, a
   *  grade that is not one, or a row already holding LEDGER_PR_GRADES_MAX
   *  other PRs. */
  recordPrGrade(id: string, url: string, grade: LedgerPrGrade): Promise<{ entry: LedgerEntry; changed: boolean } | null> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry || !PR_GRADE_URL_RE.test(url)) return null;
      // Check names are repository text: redacted before they are cut or kept.
      const next = copyPrGradeOne(this.redact(grade));
      if (!next) return null;
      const kept = entry.prGrades ?? {};
      const before = kept[url];
      if (!before && Object.keys(kept).length >= LEDGER_PR_GRADES_MAX) return null;
      if (before && before.grade === next.grade && before.headSha === next.headSha
        && (before.failing ?? []).join('\0') === (next.failing ?? []).join('\0')) return { entry, changed: false };
      const updated: LedgerEntry = { ...entry, prGrades: { ...kept, [url]: next } };
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return { entry: updated, changed: true };
    });
  }

  /** What main found the task's branch to change (LedgerEntry.changed), in
   *  place of the record before. No status change, no rev bump, no transition
   *  event. Resolves with whether the row holds it now. */
  recordChanged(id: string, changed: LedgerChangedFiles): Promise<boolean> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      // Names from a worker's commit: redacted whole, then cut and escaped.
      const kept = (paths: string[]): string[] => this.redact(paths.slice(0, LEDGER_CHANGED_PATHS_MAX)).map(shownPath);
      const next = copyChanged({ ...changed, paths: kept(changed.paths), outside: kept(changed.outside) });
      if (!entry || !next) return false;
      const updated: LedgerEntry = { ...entry, changed: next };
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return true;
    });
  }

  /** Change the row's sameFailure in place: `change` gets the kept one and
   *  gives the new one, null for none, or undefined for no change. No status
   *  change, no rev bump, no transition event. Resolves with whether it
   *  changed. */
  changeSameFailure(id: string, change: (kept: LedgerSameFailure) => LedgerSameFailure | null | undefined): Promise<boolean> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      const next = entry?.sameFailure ? change(entry.sameFailure) : undefined;
      if (!entry || next === undefined) return false;
      const updated: LedgerEntry = { ...entry, sameFailure: next ?? undefined };
      await this.append({ op: 'entry', entry: updated });
      this.entries.set(id, updated);
      return true;
    });
  }

  /** WorkTask closed or detached: force-terminate the entry (`cancelled`)
   *  unless it already reached `completed`. Returns the resulting entry, or
   *  null for an unknown id; the previous entry when the write failed. */
  closeTask(id: string, actor: LedgerActor = SYSTEM_ACTOR(), summary = 'WorkTask closed'): Promise<LedgerEntry | null> {
    return this.serialize(async () => {
      const entry = this.entries.get(id);
      if (!entry) return null;
      if (entry.status === 'completed' || entry.status === 'cancelled') return entry;
      const updated: LedgerEntry = this.redact({
        ...entry,
        status: 'cancelled',
        rev: entry.rev + 1,
        updatedAt: this.now(),
        updatedBy: actor,
        summary: truncateHead(this.redact(summary), LEDGER_SUMMARY_MAX_BYTES),
        summaryBy: actor.kind,
      });
      try {
        await this.append({ op: 'entry', entry: updated });
      } catch (err) {
        this.log(`[ledger] closeTask ${id} not persisted: ${String(err)}`);
        return entry;
      }
      this.entries.set(id, updated);
      this.emit({ entry: updated, from: entry.status, to: 'cancelled', by: actor, summary: updated.summary });
      return updated;
    });
  }

  // ── orphaned events (worker events with no brain to receive them) ────────

  /** Park an event. Bounded: past the count or byte cap the OLDEST parked
   *  events are dropped (and logged) before this one is appended. */
  recordOrphanedEvent(event: OrphanedEvent): Promise<void> {
    return this.serialize(async () => {
      const clean = this.redact(event);
      const next = [...this.orphans, clean];
      let bytes = next.reduce((n, o) => n + orphanBytes(o), 0);
      let dropped = 0;
      while (next.length > 1 && (next.length > this.orphanMaxCount || bytes > this.orphanMaxBytes)) {
        const gone = next.shift() as OrphanedEvent;
        bytes -= orphanBytes(gone);
        dropped += 1;
      }
      if (dropped > 0) {
        this.log(`[ledger] orphan backlog over cap — dropped ${dropped} oldest parked event(s)`);
      }
      await this.append({ op: 'orphaned_event', event: clean });
      this.orphans = next;
    });
  }

  /** The backlog for one owner workspace, in seq order. Non-destructive: the
   *  caller acknowledges what a wake actually delivered (`ackOrphanedEvents`). */
  peekOrphanedEvents(ownerWorkspaceId: string): OrphanedEvent[] {
    return this.orphans
      .filter((o) => o.ownerWorkspaceId === ownerWorkspaceId)
      .sort((a, b) => a.seq - b.seq);
  }

  /** Drop the parked events of `ownerWorkspaceId` at or below `upToSeq` —
   *  they reached a brain. */
  ackOrphanedEvents(ownerWorkspaceId: string, upToSeq: number): Promise<void> {
    return this.serialize(async () => {
      const remaining = this.orphans.filter(
        (o) => !(o.ownerWorkspaceId === ownerWorkspaceId && o.seq <= upToSeq),
      );
      if (remaining.length === this.orphans.length) return;
      await this.append({ op: 'orphans_drained', ownerWorkspaceId, upToSeq });
      this.orphans = remaining;
    });
  }

  /** Resolves once every queued write (and any rotation) has settled. */
  flush(): Promise<void> {
    return this.queue.then(() => undefined, () => undefined);
  }

  // ── internals ────────────────────────────────────────────────────────────

  /** Run `fn` after every earlier write, and before every later one. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    this.pendingMutations++;
    const run = this.queue.then(fn, fn).finally(() => { this.pendingMutations--; });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private emit(t: LedgerTransition): void {
    for (const l of this.listeners) {
      try {
        l(t);
      } catch (err) {
        this.log(`[ledger] transition listener threw: ${String(err)}`);
      }
    }
  }

  private pruneTerminal(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [id, e] of this.entries) {
      if ((e.status === 'completed' || e.status === 'cancelled') && e.updatedAt < cutoff) {
        this.entries.delete(id);
        try {
          this.onPrune(id);
        } catch {
          // a host hook must not break the prune
        }
      }
    }
  }

  /** Append one line (caller holds the write section). Rejects on failure;
   *  the caller then commits nothing. */
  private async append(line: LedgerLine): Promise<void> {
    const text = `${JSON.stringify(line)}\n`;
    await fs.promises.mkdir(this.dir, { recursive: true });
    await fs.promises.appendFile(this.filePath, text, 'utf8');
    const stat = await fs.promises.stat(this.filePath);
    if (stat.size > this.rotateBytes) {
      try {
        await this.rotate(line);
      } catch (err) {
        // The append itself succeeded; a failed rotation only delays the
        // next one. Never fail the write for it.
        this.log(`[ledger] rotation failed: ${String(err)}`);
      }
    }
  }

  /** Keep the old log as `.1` (hard link, so it exists before anything moves)
   *  and rename a fresh snapshot over the live path — no instant without a
   *  ledger. Refuses when the snapshot itself would exceed the cap: rotating
   *  would immediately need rotating again, so the log is left to grow and a
   *  warning is logged instead. `justAppended` is the line the snapshot must
   *  already reflect — the caller commits it to memory only after append
   *  returns, so it is folded in here. */
  private async rotate(justAppended: LedgerLine): Promise<void> {
    const entries = new Map(this.entries);
    let orphans = [...this.orphans];
    if (justAppended.op === 'entry') entries.set(justAppended.entry.id, justAppended.entry);
    else if (justAppended.op === 'orphaned_event') orphans.push(justAppended.event);
    else if (justAppended.op === 'orphans_drained') {
      orphans = orphans.filter(
        (o) => !(o.ownerWorkspaceId === justAppended.ownerWorkspaceId && o.seq <= justAppended.upToSeq),
      );
    }
    const snapshot: LedgerLine = { op: 'snapshot', entries: [...entries.values()], orphans, ...(this.gapAt > 0 ? { lostUpTo: this.gapAt } : {}) };
    const text = `${JSON.stringify(snapshot)}\n`;
    if (Buffer.byteLength(text, 'utf8') > this.rotateBytes) {
      this.log('[ledger] snapshot would exceed the rotation cap — not rotating');
      return;
    }
    const rotated = `${this.filePath}.1`;
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.promises.writeFile(tmp, text, 'utf8');
    await fs.promises.rm(rotated, { force: true });
    await fs.promises.link(this.filePath, rotated);
    await fs.promises.rename(tmp, this.filePath);
  }

  /** Replay the log into memory. Falls back to the rotated `.1` file when the
   *  live file is missing (a crash between the two rotation steps). */
  private replay(): { skipped: number; recovered: boolean } {
    let raw: string | null = this.readLog(this.filePath);
    let recovered = false;
    if (raw === null) {
      raw = this.readLog(`${this.filePath}.1`);
      if (raw === null) return { skipped: this.unreadFiles, recovered: false };
      recovered = true;
      this.log('[ledger] live log missing — recovering from the rotated .1 file');
    }
    const lines = raw.split('\n');
    let skipped = this.unreadFiles;
    let found = false;
    for (const line of lines) {
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // A torn last line is the crash-mid-append case; anything else
        // malformed is skipped the same way rather than poisoning the boot.
        skipped += 1;
        found = true;
        continue;
      }
      // One whose time was noted is not found again at each start.
      if (isGap(parsed)) found = false;
      this.apply(parsed);
    }
    if (found) this.noteGap(recovered);
    if (skipped > 0) this.log(`[ledger] replay skipped ${skipped} unreadable line(s)`);
    return { skipped, recovered };
  }

  /** Note, once, that lines could not be read. On a line of its own: the next
   *  entry would else go on in the torn one and be lost with it. */
  private noteGap(recovered: boolean): void {
    this.gapAt = this.now();
    // No live file yet: one with this line alone would hide the rotated one.
    if (recovered) return;
    try {
      fs.appendFileSync(this.filePath, `\n${JSON.stringify({ op: 'gap', at: this.gapAt } satisfies LedgerLine)}\n`, 'utf8');
    } catch (err) {
      this.log(`[ledger] could not note the unreadable line(s): ${String(err)}`);
    }
  }

  private readLog(p: string): string | null {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log(`[ledger] read of ${p} failed: ${String(err)}`);
        this.unreadFiles += 1;
      }
      return null;
    }
  }

  private apply(parsed: unknown): void {
    if (!parsed || typeof parsed !== 'object') return;
    const line = parsed as Partial<LedgerLine> & { op?: string };
    switch (line.op) {
      case 'entry': {
        const e = (line as { entry?: unknown }).entry;
        if (isEntryShape(e)) this.entries.set(e.id, withCheckedForced(withCheckedChanged(withCheckedSameFailure(withCheckedPrGrades(withCheckedCalls(withCheckedRemote(e)))))));
        return;
      }
      case 'snapshot': {
        const s = line as { entries?: unknown; orphans?: unknown };
        this.entries.clear();
        if (Array.isArray(s.entries)) {
          for (const e of s.entries) if (isEntryShape(e)) this.entries.set(e.id, withCheckedForced(withCheckedChanged(withCheckedSameFailure(withCheckedPrGrades(withCheckedCalls(withCheckedRemote(e)))))));
        }
        this.orphans = Array.isArray(s.orphans) ? s.orphans.filter(isOrphanShape) : [];
        const lost = (line as { lostUpTo?: unknown }).lostUpTo;
        if (typeof lost === 'number' && Number.isFinite(lost)) this.gapAt = Math.max(this.gapAt, lost);
        return;
      }
      case 'gap':
        if (isGap(parsed)) this.gapAt = Math.max(this.gapAt, parsed.at);
        return;
      case 'orphaned_event': {
        const ev = (line as { event?: unknown }).event;
        if (isOrphanShape(ev)) this.orphans.push(ev);
        return;
      }
      case 'orphans_drained': {
        const d = line as { ownerWorkspaceId?: unknown; upToSeq?: unknown };
        if (typeof d.ownerWorkspaceId === 'string' && typeof d.upToSeq === 'number') {
          this.orphans = this.orphans.filter(
            (o) => !(o.ownerWorkspaceId === d.ownerWorkspaceId && o.seq <= (d.upToSeq as number)),
          );
        }
        return;
      }
      default:
        return;
    }
  }
}
