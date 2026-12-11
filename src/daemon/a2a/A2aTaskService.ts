/**
 * A2aTaskService — A2A 태스크의 **데몬측 정본**(envelope-design §5 D11).
 *
 * 종전 A2A 정본은 렌더러 인메모리 스토어(a2aSlice)였다 — 30분 GC 비내구라 채널과
 * 비대칭이었다. 본 서비스가 정본을 데몬 append-only 로그로 이동한다:
 *   - projection-first: 태스크 맵 projection을 들고, 모든 전이를 `domain:'a2a'`
 *     envelope로 **먼저 커밋(append→true)한 뒤 projection에 적용**한다. append가
 *     false(배치 롤백)면 projection은 건드리지 않는다 — 로그가 정본이므로.
 *   - `VALID_TRANSITIONS`(types.ts) 데몬측 강제(성공 종단='completed').
 *   - 완료증거(evidence): §6.M PR-B 게이트 **활성**. 종단 전이(completed/failed)는
 *     구조화 증거를 강제한다(validateCompletionEvidence) — completed=summary+≥1
 *     well-formed 아이템, failed=summary(사유). normalizeCompletionEvidenceWire로
 *     먼저 재검증(sanitize)한 뒤 게이트가 판정한다. verified≥1은 게이트가 아니라
 *     completed의 **등급**(E9)이다 — verifiedItemCount는 정직 산출·표기만 한다.
 *   - per-task 직렬화(뮤텍스)로 collect→append→apply 일관성.
 *   - clientMsgId류 멱등(§4): (taskId, idempotencyKey) LRU — 재시도는 append 없이
 *     원본 결과 반환(동일 키 재시도 → 로그 1건).
 *   - 30분 GC 시멘틱은 projection 레벨 유지(a2aSlice 현행 준수, 로그 절단 아님).
 *
 * authContext 스탬핑(§7 PR5): verifiedWorkspaceId는 서버핀 authz 앵커(호출자 제공),
 * principalId는 저장된 task 좌표에서 **서버 유도**한 display/routing 스탬프(위조 불가 —
 * 발신자 주장값은 신뢰하지 않는다, §7:356), trustTier는 'semi-trusted' 고정(§7 표:
 * A2A execute = 우리가 spawn한 ClaudeWorker). principalId/trustTier는 authz가 아니다 —
 * 권한 앵커는 verifiedWorkspaceId뿐이다(§7:358).
 */

import { makeEnvelope } from '../../shared/eventlog';
import type {
  AuthContext,
  EventEnvelope,
  EventEnvelopeDraft,
} from '../../shared/eventlog';
import { panePrincipalId } from '../../shared/principals';
import type {
  Artifact,
  CompletionEvidence,
  Message,
  Task,
  TaskState,
  WmuxTaskMetadata,
} from '../../shared/types';
import { validateMessage, validateTransition, VALID_TRANSITIONS, TERMINAL_STATES } from '../../shared/types';
import {
  isVerifiedItem,
  normalizeCompletionEvidenceWire,
  validateCompletionEvidence,
} from '../../shared/completionEvidence';
import { isTaskEnded, isVerifiedTaskSender } from '../../shared/a2aReopen';
import { companyCancelRefusal, companyDoneRefusal, isCompanyTask, type CompanySeat } from '../../shared/company';
import { isReceiverPaneGone } from '../../shared/a2aOrphanedTask';
import { idleFor } from '../../shared/a2aTaskCleanup';
import {
  COMPANY_BLOCKED_BY_REFUSAL,
  COMPANY_BLOCKERS_MAX,
  COMPANY_HOLD_KEY,
  companyBlockersOf,
  companyBriefOfHistory,
  companyHoldAtCreate,
  companyHoldOf,
  companyHoldPhase,
  companyHoldWithholds,
  companyNotGivenRefusal,
  isCompanyHoldReason,
  type CompanyHoldMarker,
  type CompanyHoldReason,
} from '../../shared/companyHold';
import type {
  A2aCompanyMarkPayload,
  A2aRemoteMarkPayload,
  A2aTaskCancelPayload,
  A2aTaskCreatePayload,
  A2aTaskMessagePayload,
  A2aTaskTransitionPayload,
} from '../../shared/a2aEventlog';
import { isRemoteTaskId, type A2aRemoteErrorCode, type A2aRemoteReceipt, type A2aRemoteTaskMarkerV1 } from '../../shared/a2aRemote';
import { A2A_REMOTE_APPROVAL_NOTES_MAX, isRemoteWorkspaceId, localSideOf, readHeldReason, type A2aRemoteApprovalNote, type A2aRemoteHeldReason, type A2aRemoteInboxItem, type A2aRemoteTaskState } from '../../shared/a2aRemoteDelivery';
import { parseGatedSubmitProof, sameGatedSubmitProof, type GatedSubmitProof } from '../../shared/ptyMessageDelivery';
import { TASK_SUPERVISOR_REVOKED, type TaskSupervisorGrant } from '../../shared/a2aTaskSupervisor';
import { supervisorWireRow, type A2aSupervisorWireRow } from '../../shared/a2aSupervisorRow';

/** a2aSlice 현행 값 준수(캐시와 동일 시멘틱). */
const GC_MAX_AGE_MS = 30 * 60 * 1000; // 30분
const GC_MAX_TASKS = 500;
/**
 * A remote task that failed or was canceled is kept this long instead: its
 * reason (`status.evidence.summary`) is often the only word the other PC
 * sent, and an agent may look for it hours later.
 */
const GC_REMOTE_ENDED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Ids collected recently, so a query for one says it ended rather than "not found" (bounded). */
const GC_EVICTED_KEEP_MS = 24 * 60 * 60 * 1000;
const GC_EVICTED_MAX = 1000;
/** §4: 멱등 LRU cap/stream — 채널 상수(CHANNEL_IDEMPOTENCY_CAP=1000)와 동형. */
const IDEMPOTENCY_CAP = 1000;

/**
 * 완료증거 게이트(§6.M PR-B) 거부 코드 → 사람용 액션 힌트(설계 §⑤). 코드는 기계 파싱용
 * 안정 식별자, 힌트는 발신 에이전트가 무엇을 붙여 재시도할지 아는 사람용 문구다.
 * shared/completionEvidence는 주석 외 불변(스키마는 envelope PR5 소유 — X9)이라
 * 힌트 매핑은 강제 지점(데몬·렌더러 폴백)에 각각 로컬로 둔다.
 */
function evidenceGateHint(code: string): string {
  switch (code) {
    case 'completion_evidence_missing':
      return "status 'completed' requires structured completion evidence (summary + >=1 well-formed item)";
    case 'completion_evidence_empty_summary':
      return "status 'completed' requires a non-empty evidence summary";
    case 'completion_evidence_no_items':
      return "status 'completed' requires >=1 well-formed evidence item (command|inspection|artifact)";
    case 'completion_evidence_invalid_item':
      return 'evidence has a malformed item (command items need a non-empty command; every item needs a non-empty summary)';
    case 'completion_evidence_too_large':
      return 'evidence exceeds size caps (items/strings/files/total bytes)';
    case 'completion_evidence_bad_file_path':
      return 'evidence.files must be repo-relative paths (no absolute, drive, ADS, url-scheme, or ".." segments)';
    case 'failure_reason_missing':
      return "status 'failed' requires an evidence summary (the failure reason)";
    case 'cancel_reason_missing':
      return "status 'canceled' requires an evidence summary (why the task is dropped)";
    default:
      return 'attach valid completion evidence and retry';
  }
}

/**
 * The status message an `a2a.task.update` caller sent (a string on the wire),
 * as the transition stores it; undefined when none was sent. Throws on an
 * empty or over-long message, the same check main runs before it forwards one.
 */
export function statusMessageFromWire(raw: unknown, mintId: () => string): Message | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error('message must be a string');
  return { kind: 'message', messageId: mintId(), role: 'agent', parts: [{ kind: 'text', text: validateMessage(raw) }] };
}

/** append + readAllRecords만 요구하는 최소 로그 인터페이스(AppendOnlyLog 만족). */
export interface A2aLogLike {
  append(draft: EventEnvelopeDraft): Promise<boolean>;
  readAllRecords(): EventEnvelope[];
}

export interface A2aTaskServiceOptions {
  log: A2aLogLike;
  /** envelope origin(§8). machineId·daemonEpoch는 부트에서 확정. */
  origin: { machineId: string; daemonEpoch: number };
  /** GC/타임스탬프 주입(테스트). 기본 Date.now. */
  now?: () => number;
  /** The task supervisor grant main last sent (daemon/a2a/supervisorGrant.ts); none when absent. */
  supervisorGrant?: () => TaskSupervisorGrant;
}

/**
 * A cancel made as the task supervisor. Main verified the calling pane and
 * stamped the epoch of its own grant; the cancel is refused unless the grant
 * this daemon holds names the same workspace with the same epoch.
 */
export interface SupervisorCancel {
  reason: string;
  grantEpoch: number;
  /** Called once the cancel is appended (never on a dry run, a replay or an ended task). */
  onCommitted?: (task: Task) => void;
}

/** 한 페인 좌표(선택적 pane-granular authz). */
export interface PaneAddr {
  paneId?: string;
  surfaceId?: string;
}

export interface CreateTaskInput {
  id?: string;
  title: string;
  from: { workspaceId: string; name: string; paneId?: string; surfaceId?: string; ptyId?: string; displayName?: string };
  to: { workspaceId: string; name: string; paneId?: string; surfaceId?: string; ptyId?: string; displayName?: string };
  history?: Message[];
  artifacts?: Artifact[];
  /** Cross-host A2A: stored as `metadata.remote` (and replayed with the task). */
  remote?: A2aRemoteTaskMarkerV1;
  /** The sender named the title (it is not taken from the message). Set by main only. */
  titleExplicit?: true;
  /**
   * Company mode, set by main only: the sender held this task back for its
   * blockers, so it always gets a hold marker, released at create when every
   * blocker has completed meanwhile (companyHoldAtCreate).
   */
  holdForBlockers?: true;
  /**
   * Company mode, set by main only: the sender's brief would make one more
   * staff seat on this PC work while every working slot is taken. A company
   * task with no hold from blockers then gets a released marker with none,
   * owed from the start, and main writes it to its seat once a slot frees.
   */
  holdForSlot?: true;
}

export interface CreateTaskOptions {
  /**
   * Cross-host A2A only: an existing task with the same id whose first message
   * text differs is a `conflict` (same idempotency key, different payload),
   * instead of the default "keep the existing task".
   */
  conflictOnBodyMismatch?: boolean;
}

export interface TransitionInput {
  taskId: string;
  to: TaskState;
  /** 서버핀된 호출자 workspace(수신자여야 함). */
  callerWorkspaceId: string;
  /** 알려진 경우의 호출자 페인(pane-granular authz). 헤드리스면 null/undefined. */
  callerAddr?: PaneAddr | null;
  /**
   * 호출자가 페인 신원(senderPtyId)을 주장했는가. S-C2 pane-granular authz는
   * 렌더러 페인 트리에서만 판정 가능하다(ptyId→pane 해석은 렌더러 소유) — 페인
   * 핀 태스크(to.paneId)에 페인 신원 호출자가 오면 데몬은 soft-defer하고 main이
   * 렌더러 검증 경로로 폴백한다(오늘의 판정 지점 보존, 서버측 이관은 PR5/§7).
   */
  callerHasPaneIdentity?: boolean;
  /**
   * The caller must prove its pane to move a pane-pinned task (external
   * callers). Without it, a caller that simply omits senderPtyId fell back to
   * workspace authz and could move another pane's task. Trusted in-process
   * lanes and the headless ClaudeWorker do not set it.
   */
  requirePaneIdentity?: boolean;
  /** The human's lane or an in-process first-party caller (set by main). */
  trustedLane?: boolean;
  /**
   * The caller's pane (`callerAddr`) seat in its workspace's company, read by
   * main from the pane tree in the same read as `callerAddr`; absent outside
   * a company.
   */
  callerCompanySeat?: CompanySeat;
  /**
   * Live pane ids of the caller's workspace (stashed included), resolved by
   * main from the pane tree in the same read as `callerAddr` — so it carries
   * the same trust as `callerAddr`. When it is known and lacks the task's
   * `to.paneId`, the addressed pane is gone and a verified pane of the receiver
   * workspace may move the task (#1598). Absent = unknown: no relaxation.
   */
  livePaneIds?: readonly string[];
  /** 사람용 상태 메시지(있을 때만). */
  message?: Message;
  /** §6.M 완료증거(raw). 서비스가 재정규화(sanitize)해 저장 — 게이트 없음. */
  evidence?: unknown;
  /** §4 멱등키(clientMsgId류). 재시도 흡수. */
  idempotencyKey?: string;
}

export interface CancelTaskInput {
  taskId: string;
  callerWorkspaceId: string;
  /** The caller's pane, resolved by main from its senderPtyId. */
  callerPaneId?: string;
  /** The human's lane or an in-process first-party caller (set by main). */
  trustedLane?: boolean;
  idempotencyKey?: string;
  /** Run every check, change nothing: a bulk cancel's dry run (#3068). */
  dryRun?: boolean;
  /** In-process only (the retention sweep): checked under the task lock; false leaves the task alone. */
  stillEligible?: (task: Task) => boolean;
  /** As the task supervisor (`callerWorkspaceId` and `callerPaneId` are the supervisor's verified pane). */
  supervisor?: SupervisorCancel;
}

export type OpErr = { ok: false; error: string };
/**
 * 전이/취소/생성 성공 결과는 커밋된 태스크 스냅샷을 동반한다 — 렌더러 캐시가 이 값을
 * **재검증 없이 verbatim 적용**한다(§6.M C6, a2aSlice.applyDaemonTaskUpdate).
 */
export type TransitionOk = { ok: true; verifiedItemCount?: number; task: Task };
/** `dryRun`: the cancel was allowed and not made (CancelTaskInput.dryRun). */
export type CancelOk = { ok: true; task: Task; dryRun?: true };
/** `existed`: the id was already present and nothing was appended (idempotent create). */
export type CreateOk = { ok: true; taskId: string; task: Task; existed?: true };
/** Same id, different payload (only with `conflictOnBodyMismatch` / remote ops). */
export type ConflictErr = { ok: false; error: string; conflict: true };
/** Remote op result: `duplicate` = the same message was already applied, nothing appended. */
export type RemoteOpOk = { ok: true; task: Task; duplicate: boolean; reopened?: true };
export type ReopenOk = { ok: true; reopened: boolean; task: Task };

export interface QueryFilters {
  status?: TaskState;
  role?: 'user' | 'agent';
  updatedSince?: string;
}

export interface SupervisorQuery {
  callerWorkspaceId: string;
  grantEpoch: number;
  status?: TaskState;
  updatedSince?: string;
  /** Only tasks either of whose sides is one of these; every local task when absent. */
  workspaceIds?: readonly string[];
}

/**
 * Who asks a query, as main resolved it: the caller's pane, or the human's
 * lane (`trusted`). A held company task not given to its seat yet is left
 * out for its receiving side (companyHoldWithholds).
 */
export interface QueryCaller {
  paneId?: string;
  trusted?: boolean;
}

/** Peer state message ids remembered per task (dedupe window). */
export const REMOTE_STATE_IDS_MAX = 64;

export class A2aTaskService {
  private readonly log: A2aLogLike;
  private readonly origin: { machineId: string; daemonEpoch: number };
  private readonly now: () => number;
  private readonly supervisorGrant: () => TaskSupervisorGrant;

  /** projection: taskId → Task(정본 상태의 인메모리 뷰, 로그에서 재파생 가능). */
  private readonly tasks = new Map<string, Task>();
  /** per-task 직렬화 체인(collect→append→apply 일관성). */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** §4 멱등: streamId(taskId) → (idempotencyKey → 원본 결과). LRU cap. */
  private readonly idempotency = new Map<string, Map<string, TransitionOk | CancelOk>>();
  /** Cross-host A2A: taskId → (peer messageId → state it asked for). Dedupe + conflict. */
  private readonly remoteStates = new Map<string, Map<string, TaskState>>();

  constructor(opts: A2aTaskServiceOptions) {
    this.log = opts.log;
    this.origin = opts.origin;
    this.now = opts.now ?? Date.now;
    this.supervisorGrant = opts.supervisorGrant ?? (() => null);
  }

  /** Whether the grant this daemon holds is the one main stamped (the same workspace and epoch). */
  private supervisorHolds(workspaceId: string, grantEpoch: number): boolean {
    const grant = this.supervisorGrant();
    return grant !== null && grant.workspaceId === workspaceId && grant.epoch === grantEpoch;
  }

  /** The supervisor's refusal for `task`: a task another PC holds a side of, or a company task. */
  private supervisorTaskRefusal(task: Task): string | null {
    if (sharedWithAnotherPc(task)) {
      return 'a task shared with another PC is not canceled by the task supervisor';
    }
    if (isCompanyTask(task.history)) return 'a company task is not canceled by the task supervisor';
    return null;
  }

  // ── 부트 복원 (cross-restart projection) ────────────────────────────

  /**
   * 로그의 `domain:'a2a'` 레코드를 순서대로 replay해 projection 복원.
   * 비내구→내구 전환의 핵심 가치: 재시작 후 태스크가 살아남는다. 부트 1회 호출.
   */
  restoreFromLog(): void {
    for (const rec of this.log.readAllRecords()) {
      if (rec.domain !== 'a2a') continue;
      this.applyPayload(rec.payload);
      this.restoreIdempotency(rec); // E: 크로스-재시작 멱등 재시드
      this.restoreRemoteState(rec.payload);
    }
    // Before the GC below: a blocker that ended long ago is still in the
    // projection here, so a hold can be checked against it.
    this.reconcileCompanyHolds();
    // A: 부트 직후 GC — 30분 경과 종단 태스크를 즉시 정리한다. 로그는 영구이므로
    // 이게 없으면 restore가 역대 전 종단 태스크를 매 부트 부활시켜(projection 무한
    // 성장) query에 노출한다. GC는 projection만 바운드(로그 절단은 §9 컴팩션 몫).
    this.gcTerminalTasks();
  }

  /**
   * E(패널): 재시작 후 같은 idempotencyKey 재시도가 원본 결과를 반환하도록 멱등 LRU를
   * replay에서 재구성한다. 없으면 재시도가 캐시 미스→invalid transition(태스크가 이미
   * 전진)으로 변질된다. transition/cancel만 키를 싣는다(create는 결정적 id로 멱등).
   */
  private restoreIdempotency(rec: EventEnvelope): void {
    if (!rec.idempotencyKey) return;
    const p = rec.payload as { kind?: unknown; taskId?: unknown; verifiedItemCount?: unknown };
    if (p.kind !== 'task.transition' && p.kind !== 'task.cancel') return;
    if (typeof p.taskId !== 'string') return;
    const task = this.tasks.get(p.taskId);
    if (!task) return;
    const result: TransitionOk | CancelOk =
      p.kind === 'task.transition'
        ? {
            ok: true,
            task,
            ...(typeof p.verifiedItemCount === 'number' ? { verifiedItemCount: p.verifiedItemCount } : {}),
          }
        : { ok: true, task };
    this.idempotencyRecord(
      p.taskId,
      rec.idempotencyKey,
      p.kind === 'task.transition' ? 'transition' : 'cancel',
      result,
    );
  }

  /** Re-seed the remote-state dedupe from a replayed transition/cancel. */
  private restoreRemoteState(payload: unknown): void {
    const p = payload as { kind?: unknown; taskId?: unknown; to?: unknown; remoteMessageId?: unknown; remoteAsked?: unknown } | null;
    if (!p || typeof p.taskId !== 'string' || typeof p.remoteMessageId !== 'string') return;
    if (!this.tasks.has(p.taskId)) return;
    if (p.kind === 'task.transition' && typeof p.to === 'string') {
      // A report keys on the state the peer asked for, so its redelivery stays a duplicate.
      this.recordRemoteState(p.taskId, p.remoteMessageId, p.remoteAsked === 'completed' ? 'completed' : p.to as TaskState);
    } else if (p.kind === 'task.cancel') {
      this.recordRemoteState(p.taskId, p.remoteMessageId, 'canceled');
    }
  }

  /**
   * payload를 projection에 적용(append 성공 후에만 호출). kind가 닫힌 union이라
   * 미지 kind(executor-lifecycle 예약 슬롯 등)는 안전하게 무시한다(fail-closed).
   */
  private applyPayload(payload: unknown): void {
    if (payload === null || typeof payload !== 'object') return;
    const p = payload as { kind?: unknown };
    if (p.kind === 'task.create') {
      const { task } = payload as A2aTaskCreatePayload;
      if (task && typeof task.id === 'string' && !this.tasks.has(task.id)) {
        this.tasks.set(task.id, task);
      }
      return;
    }
    if (p.kind === 'task.transition') {
      const t = payload as A2aTaskTransitionPayload;
      const task = this.tasks.get(t.taskId);
      if (!task) return;
      const before = task.status;
      const rm = remoteMarkerOf(task);
      // A reopen by the remote sender keeps what it reopened from, until anything else moves the task.
      if (rm) delete rm.reopenedBy;
      if (rm && t.reopened === 'sender_message' && t.reopenedBy) rm.reopenedBy = { messageId: t.reopenedBy, status: before };
      task.status = {
        state: t.to,
        timestamp: t.timestamp,
        ...(t.message ? { message: t.message } : {}),
        ...(t.evidence ? { evidence: t.evidence } : {}),
      };
      task.metadata.updatedAt = t.timestamp;
      // Ended here again: no follow-up of ours still waits for the peer's `working` (one left over is never taken later).
      // A completion that takes a follow-up (followedAgain) takes that one only.
      if ((TERMINAL_STATES as readonly string[]).includes(t.to) && !t.followedAgain) {
        const m = remoteMarkerOf(task);
        if (m) delete m.followUpsOpen;
      }
      // Reopened by its sender: whatever this PC tells the peer next is new to it, even a state it was told before.
      if (t.reopened === 'sender_message' && !t.remoteMessageId) {
        const m = remoteMarkerOf(task);
        if (m) delete m.stateSync;
      }
      if (t.remoteMessageId) {
        // The peer's `completed` held here as a report: its item says completed.
        const report = t.remoteAsked === 'completed' && t.to === 'input-required';
        addInboxItem(task, t.remoteMessageId, 'state', report ? 'completed' : t.to, report);
        // The peer told us this state: nothing to tell it back.
        const m = remoteMarkerOf(task);
        if (m) {
          m.stateSync = t.to;
          // The peer's `working` takes the follow-up it was for: another needs another follow-up.
          if (t.followedAgain && m.followUpsOpen !== undefined) {
            if (m.followUpsOpen > 1) m.followUpsOpen -= 1;
            else delete m.followUpsOpen;
          }
          // The peer's latest state replaces a report it made earlier.
          if (report) m.reported = t.remoteMessageId;
          else delete m.reported;
        }
        // Every report stays in the history: a later one replaces the status.
        const reportMessage = report ? t.message : undefined;
        if (reportMessage && !task.history.some((h) => h.messageId === reportMessage.messageId)) task.history.push(reportMessage);
      } else {
        // A state set on this PC (the done on a report, a forced end) ends the report.
        const m = remoteMarkerOf(task);
        if (m) delete m.reported;
        if (m && t.peerCanceled) m.cancelOwed = true;
      }
      return;
    }
    if (p.kind === 'task.cancel') {
      const c = payload as A2aTaskCancelPayload;
      const task = this.tasks.get(c.taskId);
      if (!task) return;
      task.status = {
        state: 'canceled',
        timestamp: c.timestamp,
        ...(c.supervisor ? { actedBy: { workspaceId: c.supervisor.workspaceId, reason: c.supervisor.reason } } : {}),
      };
      task.metadata.updatedAt = c.timestamp;
      const cm = remoteMarkerOf(task);
      if (cm) delete cm.followUpsOpen;
      if (c.remoteMessageId) {
        addInboxItem(task, c.remoteMessageId, 'state', 'canceled');
        const m = remoteMarkerOf(task);
        if (m) m.stateSync = 'canceled';
      }
      return;
    }
    if (p.kind === 'task.message') {
      const m = payload as A2aTaskMessagePayload;
      const task = this.tasks.get(m.taskId);
      if (!task || !m.message || typeof m.message.messageId !== 'string') return;
      if (task.history.some((h) => h.messageId === m.message.messageId)) return;
      task.history.push(m.message);
      task.metadata.updatedAt = m.timestamp;
      if (m.remoteInbound) addInboxItem(task, m.message.messageId, m.message.metadata?.['wmuxNotice'] ? 'notice' : 'reply', undefined, false, m.timestamp);
      // This PC's own message on a task reopened by its sender: the agent works on it.
      const rb = m.remoteInbound ? undefined : remoteMarkerOf(task)?.reopenedBy;
      if (rb) rb.touched = true;
      return;
    }
    if (p.kind === 'remote.mark') {
      const r = payload as A2aRemoteMarkPayload;
      const task = this.tasks.get(r.taskId);
      const marker = remoteMarkerOf(task);
      if (!task || !marker) return;
      const target: A2aRemoteTaskState | A2aRemoteInboxItem | undefined = r.messageId
        ? marker.inbox?.find((i) => i.messageId === r.messageId)
        : marker;
      if (!target) return;
      // A note of another PC's decision: kept apart, nothing else on the task moves (updatedAt included).
      if (r.approvalNote) {
        if (r.messageId !== undefined || (marker.approvalNotes ?? []).some((x) => x.messageId === r.approvalNote!.messageId)) return;
        marker.approvalNotes = [...(marker.approvalNotes ?? []), { ...r.approvalNote, at: r.timestamp }].slice(-A2A_REMOTE_APPROVAL_NOTES_MAX);
        return;
      }
      // Since a reopen by the sender: a delivery, or a paste left unconfirmed, of any message on the task, may have
      // reached the agent. An attempt alone does not: one refused (cleared with nothing written) reached nothing, and
      // one still in flight is read from the items when the undo is decided.
      if (marker.reopenedBy && (r.delivered === true || r.held === 'delivery-unconfirmed')) marker.reopenedBy.touched = true;
      if (r.stateSync !== undefined || r.sent !== undefined || r.read || r.receiptSync !== undefined || r.remoteReceipt !== undefined || r.replyAcked
        || r.stateRefused || r.stateAccepted) {
        // Something new of ours is queued for the peer: not all of it has arrived yet.
        if (r.stateSync !== undefined || r.sent !== undefined) delete marker.replyDeliveredAt;
        if (r.replyAcked && !marker.replyDeliveredAt) marker.replyDeliveredAt = r.timestamp;
        if (r.stateSync !== undefined) marker.stateSync = r.stateSync;
        if (r.sent !== undefined && !(marker.sent ?? []).includes(r.sent)) {
          (marker.sent ??= []).push(r.sent);
          (marker.sentAt ??= {})[r.sent] = r.timestamp;
          // Counted only for a reply that went with the request: one `working` of the peer's is taken for it.
          if (r.followUp) marker.followUpsOpen = (marker.followUpsOpen ?? 0) + 1;
        }
        if (r.read && !marker.readAt) marker.readAt = r.timestamp;
        if (r.receiptSync !== undefined) marker.receiptSync = r.receiptSync;
        // A read implies the hand-over, even when the peer's 'delivered' never came.
        if (r.remoteReceipt !== undefined && !marker.remoteDeliveredAt) marker.remoteDeliveredAt = r.timestamp;
        if (r.remoteReceipt === 'read' && !marker.remoteReadAt) marker.remoteReadAt = r.timestamp;
        if (r.stateRefused) marker.stateRefused = { state: r.stateRefused.state, code: r.stateRefused.code, at: r.timestamp };
        if (r.stateAccepted) delete marker.stateRefused;
        return;
      }
      if (r.rejected !== undefined || r.notice !== undefined) {
        const item = target as A2aRemoteInboxItem;
        if (r.rejected) {
          // The hold it had stays on the record: a delivery-unconfirmed one may have reached the pane.
          item.rejected = { reason: r.rejected, at: r.timestamp, notice: 'pending', ...(item.held ? { held: item.held } : {}) };
          delete item.held;
          delete item.attempted;
          item.delivered = false;
        } else if (item.rejected && r.notice) item.rejected.notice = r.notice;
        return;
      }
      if (r.attempted !== undefined) {
        if (r.attempted) target.attempted = true;
        else delete target.attempted;
        return;
      }
      if (r.delivered === true) {
        target.delivered = true;
        delete target.attempted;
        delete target.held;
        delete target.heldAt;
        // The pty written to is the local pane's occupant from now on.
        if (r.ptyId) task.metadata[localSideOf(task)].ptyId = r.ptyId;
        // What main submitted for this delivery, when it said (a log line read back is parsed again).
        const submit = parseGatedSubmitProof(r.submit);
        if (submit && r.ptyId && submit.ptyId === r.ptyId) target.submit = submit;
        else delete target.submit;
      } else if (r.held) {
        target.delivered = false;
        delete target.attempted;
        delete target.submit;
        const held = readHeldReason(r.held);
        // The first hold's time stays through a change of reason, so the 24 h clock never starts again.
        if (!target.heldAt) target.heldAt = r.timestamp;
        target.held = held;
        // A paste that may have landed stays known through any later hold (an inbox item only).
        if (held === 'delivery-unconfirmed' && r.messageId) (target as A2aRemoteInboxItem).unconfirmed = true;
      }
      return;
    }
    if (p.kind === 'company.mark') {
      const c = payload as A2aCompanyMarkPayload;
      const marker = companyHoldOf(this.tasks.get(c.taskId));
      if (marker) applyCompanyMark(marker, c);
      return;
    }
    // executor-lifecycle / 미지 kind: 예약 슬롯 — projection 무시.
  }

  // ── mutation ───────────────────────────────────────────────────────

  /**
   * 태스크 생성 → `task.create` envelope append → projection 시드.
   * 멱등(A3): 동일 id가 이미 있으면 append 없이 기존 유지(완료 태스크 부활 방지).
   */
  createTask(input: CreateTaskInput, opts: CreateTaskOptions = {}): Promise<CreateOk | ConflictErr | OpErr> {
    const id = input.id ?? this.generateTaskId();
    return this.withTaskLock(id, async () => {
      // A3 멱등: 결정적 id(chmention-*) 재배달은 기존 상태를 보존.
      const existing = this.tasks.get(id);
      if (existing) {
        // Checked inside the task lock, so two concurrent deliveries of one
        // message cannot both pass as "new".
        if (opts.conflictOnBodyMismatch && firstMessageText(existing.history) !== firstMessageText(input.history ?? [])) {
          return { ok: false, error: `a2a.task.create: conflict: task ${id} exists with a different body`, conflict: true };
        }
        return { ok: true, taskId: id, task: existing, existed: true };
      }

      const nowIso = this.isoNow();
      // A company task on this PC whose brief names blockers not completed
      // yet is held until they are (shared/companyHold.ts). The marker rides
      // in the create payload, so a replay takes it as decided here.
      const brief = companyBriefOfHistory(input.history ?? []);
      const blockers = companyBlockersOf(brief);
      if (blockers.length > COMPANY_BLOCKERS_MAX) {
        return { ok: false, error: `a2a.task.create: ${COMPANY_BLOCKED_BY_REFUSAL.tooMany(blockers.length)}` };
      }
      if (blockers.includes(id)) return { ok: false, error: `a2a.task.create: ${COMPANY_BLOCKED_BY_REFUSAL.self(id)}` };
      const local = !input.remote && !isRemoteWorkspaceId(input.from.workspaceId) && !isRemoteWorkspaceId(input.to.workspaceId);
      // Main checked these blockers a moment ago: one gone since ended long
      // ago and was evicted, and a hold on it would never release.
      const gone = local && input.holdForBlockers ? blockers.find((b) => !this.tasks.has(b)) : undefined;
      if (gone !== undefined) return { ok: false, error: `a2a.task.create: ${COMPANY_BLOCKED_BY_REFUSAL.gone(gone)}` };
      const blockerHold = local
        ? companyHoldAtCreate(brief, (blockerId) => this.tasks.get(blockerId)?.status, input.holdForBlockers ? nowIso : undefined)
        : null;
      const hold = blockerHold ?? (local && input.holdForSlot && brief ? { blockedBy: [], waitingOn: [], releasedAt: nowIso } : null);
      const metadata: WmuxTaskMetadata = {
        title: input.title,
        ...(input.titleExplicit ? { titleExplicit: true as const } : {}),
        from: input.from,
        to: input.to,
        createdAt: nowIso,
        updatedAt: nowIso,
        ...(input.remote ? { remote: { ...input.remote } } : {}),
        ...(hold ? { [COMPANY_HOLD_KEY]: hold } : {}),
      };
      const task: Task = {
        kind: 'task',
        id,
        status: { state: 'submitted', timestamp: nowIso },
        history: input.history ?? [],
        artifacts: input.artifacts ?? [],
        metadata,
      };
      const payload: A2aTaskCreatePayload = { kind: 'task.create', task };
      // create의 행위자 = 발신자(from) — principalId를 from pane 좌표에서 서버 유도.
      const committed = await this.log.append(
        this.envelope(payload, input.from.workspaceId, this.derivePrincipalId(task, 'from', input.from.workspaceId)),
      );
      if (!committed) {
        return { ok: false, error: 'a2a.task.create: daemon log append failed (uncommitted)' };
      }
      this.applyPayload(payload);
      // A blocker that ended while this create was written found no task to
      // settle yet: settle against the blockers' states now.
      if (hold) await this.settleHold(task);
      return { ok: true, taskId: id, task };
    });
  }

  /**
   * 상태 전이 — 데몬 정본 게이트. 권한 + VALID_TRANSITIONS + 완료증거 게이트(PR-B) 강제.
   * append(true) 후에만 projection 적용. 멱등키가 있으면 재시도 흡수(로그 1건).
   */
  async transition(input: TransitionInput): Promise<TransitionOk | OpErr> {
    const res = await this.withTaskLock<TransitionOk | OpErr>(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      if (!task) return { ok: false, error: `a2a.task.update: task not found: ${input.taskId}` };

      // A company task this PC sent to another PC is marked done here, on the
      // report that PC made: by the sending workspace's coordinator (a resolved
      // pane in that seat now, as for a local seat's report) or by the trusted
      // lane for that workspace. The state it must be in is checked after the
      // idempotency hit, so a retried done returns its first result.
      const remoteDone = isRemoteWorkspaceId(task.metadata.to.workspaceId)
        && input.callerWorkspaceId === task.metadata.from.workspaceId
        && (input.trustedLane === true || (input.callerCompanySeat === 'coordinator' && !!input.callerAddr?.paneId))
        && isCompanyTask(task.history);
      // 권한: 수신자 workspace만 상태 갱신 가능(a2aSlice 현행 계약).
      if (!remoteDone && task.metadata.to.workspaceId !== input.callerWorkspaceId) {
        return { ok: false, error: `a2a.task.update: caller ${input.callerWorkspaceId} is not the receiver` };
      }
      // A held company task not given to its seat yet is not its receiver's;
      // its sender and the human may still move it.
      const hold = companyHoldOf(task);
      if (hold && companyHoldWithholds(task, {
        workspaceId: input.callerWorkspaceId,
        ...(input.callerAddr?.paneId ? { paneId: input.callerAddr.paneId } : {}),
        trusted: input.trustedLane === true,
      })) {
        return { ok: false, error: `a2a.task.update: ${companyNotGivenRefusal(hold)}` };
      }
      // pane-granular authz(S-C2): 호출자 페인이 알려졌고(callerAddr) 태스크가 특정
      // 수신 페인에 핀됐으면(to.paneId) 그 페인이어야 한다. callerAddr 부재(헤드리스
      // ClaudeWorker)면 ws-authz — 이 불변식이 워커 완료 전이를 막지 않게 한다.
      // #1598: a pinned task whose receiver pane no longer exists is adopted by
      // any verified pane of the receiver workspace (checked above), instead of
      // being stuck forever. A live receiver pane keeps the rule.
      // A company task is marked done by the company's coordinator, which is
      // not the receiver pane: its done skips this pane check (the workspace
      // check above still holds).
      // A seat counts only with the pane it was read for.
      const callerSeat = input.callerCompanySeat && !input.callerAddr?.paneId ? 'staff' : input.callerCompanySeat;
      const coordinatorDone = callerSeat === 'coordinator' && input.to === 'completed' && isCompanyTask(task.history);
      if (
        !coordinatorDone
        && input.callerAddr && task.metadata.to.paneId && task.metadata.to.paneId !== input.callerAddr.paneId
        && !isReceiverPaneGone(task.metadata.to, input.callerWorkspaceId, input.livePaneIds)
      ) {
        return { ok: false, error: 'a2a.task.update: caller pane is not the addressed receiver pane' };
      }
      // S-C2 soft-defer: 페인 핀 태스크 + 페인 신원 주장 호출자인데 callerAddr가
      // 해석되지 않은 경우(ptyId→pane 해석은 렌더러 소유) — 데몬이 ws-authz로
      // 통과시키면 오늘의 페인 게이트(a2aSlice)가 우회된다. 렌더러 검증 경로로
      // 폴백하도록 soft 거부한다(main의 A2A_DAEMON_SOFT_ERRORS 계약).
      if (input.callerHasPaneIdentity && !input.callerAddr && task.metadata.to.paneId) {
        return { ok: false, error: 'a2a.task.update: pane-authz deferred to renderer (pane-pinned task)' };
      }
      if (input.requirePaneIdentity && !input.callerAddr && task.metadata.to.paneId) {
        return { ok: false, error: 'a2a.task.update: this task is pinned to a pane; only that pane can update it (no verified pane identity)' };
      }
      // A company task ends as canceled only through its creator's cancel.
      if (input.to === 'canceled') {
        const refusal = companyCancelRefusal(task, {
          workspaceId: input.callerWorkspaceId,
          paneId: input.callerAddr?.paneId,
          trusted: input.trustedLane === true,
        });
        if (refusal) return { ok: false, error: `a2a.task.update: ${refusal}` };
      }
      // A company task is marked done by its coordinator or the human, never by
      // the seat that did the work (it reports with input-required).
      if (input.to === 'completed') {
        const refusal = companyDoneRefusal(task, { trusted: input.trustedLane === true, seat: callerSeat });
        if (refusal) return { ok: false, error: `a2a.task.update: ${refusal}` };
      }
      // §4 멱등: 앞서 커밋된 동일 키면 append 없이 원본 결과. 위치는 authz·soft-defer
      // **뒤**(리뷰 codex 델타: 히트가 authz를 앞지르면 키를 아는 비참여자가 커밋 스냅샷을
      // 재생 조회 — authz 우회), validateTransition **앞**(종단 재시도가 invalid
      // transition으로 변질되지 않게). 정당한 재시도는 동일 입력이라 authz를 항상 재통과.
      const cached = this.idempotencyHit(input.taskId, input.idempotencyKey, 'transition');
      if (cached) return cached as TransitionOk;
      if (remoteDone && !(input.to === 'completed' && task.status.state === 'input-required' && remoteMarkerOf(task)?.reported !== undefined)) {
        return {
          ok: false,
          error: 'a2a.task.update: a task sent to another PC is marked done here only on its report (input-required after that PC completed it)',
        };
      }
      // VALID_TRANSITIONS 데몬측 강제(성공 종단='completed').
      if (!validateTransition(task.status.state, input.to)) {
        const from = task.status.state;
        const allowed = VALID_TRANSITIONS[from];
        const guidance = allowed.length
          ? `allowed next: [${allowed.join(', ')}]`
          : `'${from}' is a terminal state with no further transitions`;
        return { ok: false, error: `a2a.task.update: invalid transition ${from} -> ${input.to}. ${guidance}.` };
      }

      // evidence 정규화(§6.M): untrusted wire를 재검증(sanitize)한다. malformed shape는
      // 렌더러 wire 경계(useRpcBridge completion_evidence_malformed)와 동형으로 거부한다
      // — 조용히 드롭하면 렌더러(거부)와 데몬(커밋)이 갈라진다(split). 미지 kind·타입
      // 혼동 아이템은 여기서 malformed로 죽고, shape는 맞지만 well-formed가 아닌
      // 아이템(빈 command 등)은 아래 게이트가 completion_evidence_invalid_item으로 잡는다.
      let evidence: CompletionEvidence | undefined;
      let verifiedItemCount: number | undefined;
      if (input.evidence !== undefined) {
        const normalized = normalizeCompletionEvidenceWire(input.evidence);
        if (!normalized) {
          return {
            ok: false,
            error: 'a2a.task.update: completion_evidence_malformed: evidence must be a plain object with string summary and well-formed items',
          };
        }
        evidence = normalized;
      }

      // 완료증거 게이트(§6.M PR-B — 활성). 종단 전이(completed/failed)는 구조화 증거를
      // 강제한다. pane-authz·불법 전이 거부(위)가 게이트보다 먼저라 게이트는 합법 전이에만
      // 도달한다(기존 에러 메시지·도그푸드 어서션 보존). verified≥1은 게이트가 아니라
      // 등급(E9) — verdict가 verifiedItemCount를 정직 산출한다(0 허용).
      // A receiver's cancel needs a reason (evidence.summary), like failed.
      if (input.to === 'completed' || input.to === 'failed' || input.to === 'canceled') {
        const verdict = validateCompletionEvidence(input.to, evidence);
        if (!verdict.ok) {
          return { ok: false, error: `a2a.task.update: ${verdict.code}: ${evidenceGateHint(verdict.code)}` };
        }
        verifiedItemCount = verdict.verifiedItemCount;
      } else if (evidence !== undefined) {
        // 비종단 전이(working/input-required)는 게이트 비대상 — evidence 수용 + 등급 카운트만.
        verifiedItemCount = evidence.items.filter(isVerifiedItem).length;
      }

      const payload: A2aTaskTransitionPayload = {
        kind: 'task.transition',
        taskId: input.taskId,
        to: input.to,
        timestamp: this.isoNow(),
        ...(input.message ? { message: input.message } : {}),
        ...(evidence ? { evidence } : {}),
        ...(verifiedItemCount !== undefined ? { verifiedItemCount } : {}),
      };
      // transition의 행위자 = 수신자(authz가 callerWorkspaceId===to.workspaceId 강제) —
      // principalId를 저장된 to pane 좌표에서 서버 유도(위조 불가).
      const authWs = input.callerWorkspaceId;
      // The coordinator marking a seat's report done acts as its own pane.
      const principalId = coordinatorDone && input.callerAddr?.paneId
        ? panePrincipalId(authWs, input.callerAddr.paneId)
        : this.derivePrincipalId(task, 'to', authWs);
      const committed = await this.log.append(
        this.envelope(payload, authWs, principalId, input.idempotencyKey),
      );
      if (!committed) {
        return { ok: false, error: 'a2a.task.update: daemon log append failed (uncommitted)' };
      }
      this.applyPayload(payload);

      const result: TransitionOk = {
        ok: true,
        ...(verifiedItemCount !== undefined ? { verifiedItemCount } : {}),
        task, // 커밋된 projection 스냅샷 — 캐시 verbatim 적용의 원본(C6)
      };
      this.idempotencyRecord(input.taskId, input.idempotencyKey, 'transition', result);
      return result;
    });
    if (res.ok) await this.settleDependentsOf(input.taskId);
    return res;
  }

  /**
   * 취소 — sender/receiver 모두 가능. VALID_TRANSITIONS(→canceled) 강제.
   */
  async cancelTask(input: CancelTaskInput): Promise<CancelOk | OpErr> {
    const res = await this.withTaskLock<CancelOk | OpErr>(input.taskId, async () => {
      const supervisor = input.supervisor;
      // The grant first, so a revoked one is said even for a task that is gone (a bulk cancel stops on it).
      if (supervisor && (!input.callerPaneId || !this.supervisorHolds(input.callerWorkspaceId, supervisor.grantEpoch))) {
        return { ok: false, error: `a2a.task.cancel: ${TASK_SUPERVISOR_REVOKED}` };
      }
      const task = this.tasks.get(input.taskId);
      if (!task) return { ok: false, error: `a2a.task.cancel: task not found: ${input.taskId}` };

      const isSender = task.metadata.from.workspaceId === input.callerWorkspaceId;
      const isReceiver = task.metadata.to.workspaceId === input.callerWorkspaceId;
      if (supervisor) {
        // In place of the sender/receiver check: the tasks it never reaches.
        const refusal = this.supervisorTaskRefusal(task);
        if (refusal) return { ok: false, error: `a2a.task.cancel: ${refusal}` };
      } else {
        if (!isSender && !isReceiver) {
          return { ok: false, error: `a2a.task.cancel: caller ${input.callerWorkspaceId} is not sender or receiver` };
        }
        const companyRefusal = companyCancelRefusal(task, {
          workspaceId: input.callerWorkspaceId,
          paneId: input.callerPaneId,
          trusted: input.trustedLane === true,
        });
        if (companyRefusal) return { ok: false, error: `a2a.task.cancel: ${companyRefusal}` };
      }
      if (input.stillEligible && !input.stillEligible(task)) {
        return { ok: false, error: 'a2a.task.cancel: no longer eligible' };
      }
      // A dry run reads and writes nothing: no idempotency replay, no log
      // entry, and every success carries dryRun so no follow-up runs either.
      if (input.dryRun === true) {
        if ((TERMINAL_STATES as readonly string[]).includes(task.status.state)) return { ok: true, task, dryRun: true };
        if (!validateTransition(task.status.state, 'canceled')) {
          return { ok: false, error: `a2a.task.cancel: cannot cancel task in state ${task.status.state}` };
        }
        return { ok: true, task, dryRun: true };
      }
      // §4 멱등: transition과 대칭 — 히트는 authz 뒤(비참여자 키 재생 조회 차단),
      // op 네임스페이스 분리(transition 키로 cancel 결과를 재생하지 못하게 — codex 델타).
      const cached = this.idempotencyHit(input.taskId, input.idempotencyKey, 'cancel');
      if (cached) return cached as CancelOk;
      // G(패널): 이미 종단이면 멱등 no-op 성공 — 취소의 목적(종단 도달)이 이미
      // 충족됐다. reject하면 종전 렌더러 passthrough 경로 대비 회귀다(호출자는
      // 취소를 눌렀는데 에러를 받는다). 로그 append 없이 현 상태 반환.
      if ((TERMINAL_STATES as readonly string[]).includes(task.status.state)) {
        return { ok: true, task };
      }
      if (!validateTransition(task.status.state, 'canceled')) {
        return { ok: false, error: `a2a.task.cancel: cannot cancel task in state ${task.status.state}` };
      }

      const payload: A2aTaskCancelPayload = {
        kind: 'task.cancel',
        taskId: input.taskId,
        timestamp: this.isoNow(),
        // Written here from the verified caller, never taken from the wire.
        ...(supervisor && input.callerPaneId ? {
          supervisor: { workspaceId: input.callerWorkspaceId, paneId: input.callerPaneId, reason: supervisor.reason, grantEpoch: supervisor.grantEpoch },
        } : {}),
      };
      // cancel의 행위자 = sender 또는 receiver — 위에서 판정한 역할로 pane을 선택한다
      // (self-address task에선 sender 우선 — 취소는 통상 발신자 행위). principalId를 그
      // 측 pane 좌표에서 서버 유도.
      const principalId = supervisor && input.callerPaneId
        ? panePrincipalId(input.callerWorkspaceId, input.callerPaneId)
        : this.derivePrincipalId(task, isSender ? 'from' : 'to', input.callerWorkspaceId);
      const committed = await this.log.append(
        this.envelope(payload, input.callerWorkspaceId, principalId, input.idempotencyKey),
      );
      if (!committed) {
        return { ok: false, error: 'a2a.task.cancel: daemon log append failed (uncommitted)' };
      }
      this.applyPayload(payload);
      supervisor?.onCommitted?.(task);
      const result: CancelOk = { ok: true, task };
      this.idempotencyRecord(input.taskId, input.idempotencyKey, 'cancel', result);
      return result;
    });
    if (res.ok && res.dryRun !== true) await this.settleDependentsOf(input.taskId);
    return res;
  }

  /**
   * Retention (#3068): close every task still `submitted` with no change for
   * `olderThanMs`, each canceled as the workspace that sent it, with no pane
   * and no trusted lane, so a company task only its creating pane may cancel
   * is refused and left as it is.
   */
  async sweepStaleSubmitted(olderThanMs: number, nowMs: number = this.now()): Promise<{ closed: string[]; refused: number; seen: number; skipped: number }> {
    // A task another PC sent is that PC's to close, not this one's.
    const stale = [...this.tasks.values()].filter((t) =>
      t.status.state === 'submitted'
      && !isRemoteWorkspaceId(t.metadata.from.workspaceId)
      && idleFor(t.metadata.updatedAt, olderThanMs, nowMs));
    const closed: string[] = [];
    let refused = 0;
    let skipped = 0;
    // Each cancel awaits, so a task may have started or been reopened since
    // the list was made: eligibility is checked again under its lock.
    const stillStale = (t: Task) => t.status.state === 'submitted' && idleFor(t.metadata.updatedAt, olderThanMs, this.now());
    for (const task of stale) {
      const res = await this.cancelTask({ taskId: task.id, callerWorkspaceId: task.metadata.from.workspaceId, stillEligible: stillStale });
      if (res.ok && res.task.status.state === 'canceled') closed.push(task.id);
      else if (!res.ok && res.error === 'a2a.task.cancel: no longer eligible') skipped += 1;
      else refused += 1;
    }
    return { closed, refused, seen: stale.length, skipped };
  }

  /**
   * Reopen an ended task because its sender wrote to it again. A message on a
   * completed/failed/canceled task is new work for the receiver, so the task
   * goes back to `submitted` and shows up in the receiver's inbox like a new
   * one. Only the sender may do this. A task that has not ended is left as it
   * is (a `working` task stays `working`), and that is not an error.
   *
   * VALID_TRANSITIONS has no edge out of a terminal state, so this entry point
   * bypasses it on purpose, the same posture as failTasksForWorkspaceRemoved;
   * the regular transition API still refuses terminal -> submitted. The commit
   * is a plain `task.transition` payload (plus a `reopened` marker), so a log
   * replayed by an older daemon still lands on `submitted`.
   *
   * `handBack` (main only): the sender's message on a company task its seat
   * reported (`input-required`) hands the work back, and the task goes to
   * `working` again, so it counts toward its seat's working slot. That edge
   * is in VALID_TRANSITIONS; it is committed here because the actor is the
   * sender, not the seat. Any other state is left as it is.
   */
  reopenTask(input: { taskId: string; callerWorkspaceId: string; callerPaneId?: string; handBack?: boolean }): Promise<ReopenOk | OpErr> {
    return this.withTaskLock(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      if (!task) return { ok: false, error: `a2a.task.reopen: task not found: ${input.taskId}` };
      // Only a provable sender: in a same-workspace task that means the `from`
      // pane itself (main resolves callerPaneId from the caller's pane tree).
      if (!isVerifiedTaskSender(task.metadata, input.callerWorkspaceId, input.callerPaneId)) {
        return { ok: false, error: 'a2a.task.reopen: caller is not the verified sender of this task' };
      }
      const handBack = input.handBack === true && task.status.state === 'input-required' && isCompanyTask(task.history);
      if (!handBack && !(TERMINAL_STATES as readonly string[]).includes(task.status.state)) {
        return { ok: true, reopened: false, task };
      }
      const payload: A2aTaskTransitionPayload = {
        kind: 'task.transition',
        taskId: input.taskId,
        to: handBack ? 'working' : 'submitted',
        timestamp: this.isoNow(),
        reopened: 'sender_message',
      };
      const committed = await this.log.append(
        this.envelope(payload, input.callerWorkspaceId, this.derivePrincipalId(task, 'from', input.callerWorkspaceId)),
      );
      if (!committed) {
        return { ok: false, error: 'a2a.task.reopen: daemon log append failed (uncommitted)' };
      }
      this.applyPayload(payload);
      return { ok: true, reopened: true, task };
    });
  }

  /**
   * B(패널·완료증거 설계 §③ E10) — workspace teardown 전용 강제-실패 진입점.
   * 수신 workspace가 제거되면 그 workspace로 향한 non-terminal 태스크는 어떤
   * 전진도 불가하다(수신자 소멸). `VALID_TRANSITIONS`를 **의도적으로 우회**해
   * (submitted/input-required→failed는 그래프상 불가) failed로 커밋한다 —
   * 일반 transition API는 이 전이를 여전히 거부한다(진입점이 그래프 완화가 아님).
   *
   * 이게 없으면 teardown이 렌더러 캐시에서만 태스크를 죽이고 데몬 정본엔 미도달 →
   * 재시작 시 restoreFromLog가 죽은 태스크를 working/submitted로 부활시켜 정본이
   * 실제와 어긋난다(내구성 정본 주장 훼손). 데몬 부트 게이트가 workspace 제거를
   * 아는 유일 지점(a2a.channel.purgeMembership 핸들러)에서 호출된다.
   *
   * @returns 실제로 failed로 커밋된 태스크 수.
   */
  async failTasksForWorkspaceRemoved(
    workspaceId: string,
    reason: string,
    onFailed?: (task: Task) => void,
  ): Promise<number> {
    // 스냅샷 후 순회 — 락 안에서 status가 바뀌므로 순회 중 Map 변형 회피.
    const targets = [...this.tasks.values()].filter(
      (t) =>
        t.metadata.to.workspaceId === workspaceId &&
        !(TERMINAL_STATES as readonly string[]).includes(t.status.state),
    );
    let failed = 0;
    for (const target of targets) {
      // eslint-disable-next-line no-await-in-loop -- per-task 직렬화(정상 전이와 순서 보장)
      const ok = await this.withTaskLock(target.id, async () => {
        // 락 대기 중 정상 전이로 종단됐으면 멱등 skip(이중 커밋 방지).
        const cur = this.tasks.get(target.id);
        if (!cur || (TERMINAL_STATES as readonly string[]).includes(cur.status.state)) return false;
        const payload: A2aTaskTransitionPayload = {
          kind: 'task.transition',
          taskId: target.id,
          to: 'failed',
          timestamp: this.isoNow(),
          forced: 'workspace_removed',
          // 합성 완료증거(§③ E10): 실패 사유만(items 없음). force-fail은 완료증거
          // 게이트(PR-B)를 **의도적으로 우회**하는 데몬 네이티브 진입점이라
          // validateCompletionEvidence를 거치지 않는다 — 수신자 소멸 태스크를 그대로 커밋.
          evidence: { summary: reason, items: [] },
        };
        // 데몬 강제-실패(teardown): 제거되는 수신 workspace를 authz 앵커로, principalId는
        // 수신 pane(to) 좌표에서 서버 유도(cur는 위 가드로 non-null).
        const committed = await this.log.append(
          this.envelope(payload, workspaceId, this.derivePrincipalId(cur, 'to', workspaceId)),
        );
        if (!committed) return false;
        this.applyPayload(payload);
        return true;
      });
      if (ok) {
        failed++;
        // Main records the transition on the task's work link (its report).
        const task = this.tasks.get(target.id);
        if (task) {
          try { onFailed?.(task); } catch { /* a reader's failure never undoes the commit */ }
        }
        // eslint-disable-next-line no-await-in-loop -- after this task's lock, before the next one
        await this.settleDependentsOf(target.id);
      }
    }
    return failed;
  }

  // ── cross-host A2A ─────────────────────────────────────────────────

  /**
   * Record main's delivery outcome for an inbound remote task (no
   * `messageId`; inbound only) or for one reply/state item the peer sent into a
   * remote task (`messageId`): `delivered` (clears a hold; the pty written to
   * rides along) or a `held` reason. A mark that changes nothing
   * appends nothing. `updatedAt` is left alone: this is delivery bookkeeping,
   * not a task change an agent's incremental query should see.
   */
  markRemote(input: {
    taskId: string;
    messageId?: string;
    delivered?: boolean;
    held?: A2aRemoteHeldReason;
    ptyId?: string;
    /** With `delivered` and `ptyId`: what main submitted to that pty; recorded on the unit, nothing acts on it. */
    submit?: GatedSubmitProof;
    attempted?: boolean;
    stateSync?: TaskState;
    sent?: string;
    /** With `sent`: that reply went with the request to follow the task again (counted in `followUpsOpen`). */
    followUp?: true;
    /** Inbound: our side read it (first time only). */
    read?: true;
    /** Inbound: this receipt was queued for the peer. */
    receiptSync?: A2aRemoteReceipt;
    /** Outbound: the peer's receipt arrived. */
    remoteReceipt?: A2aRemoteReceipt;
    /** The peer acked every reply / state of ours queued on this task (#1922). */
    replyAcked?: true;
    /** The peer refused this state of ours (it disagrees); the task keeps its own. */
    stateRefused?: { state: TaskState; code: A2aRemoteErrorCode };
    /** The peer took a state of ours: a refusal recorded before is over. */
    stateAccepted?: true;
    /**
     * With `replyAcked`: true while something of ours on the task is still
     * owed. Asked inside the task lock, so a reply queued after the ack keeps
     * the task undelivered.
     */
    stillOwed?: () => boolean;
    /** Item-level: dropped undelivered because its hold expired (the task stays open). */
    rejected?: 'held-expired';
    /** Item-level, on a rejected item: its notice went to the peer, or cannot go. */
    notice?: 'sent' | 'not-sent';
    /** With `attempted` on a held item: main offers it again, or that offer wrote nothing (the hold and its time stay). */
    reoffer?: true;
    /**
     * Inbound, task-level: another PC's decision carried out on a prompt here.
     * A note only: `updatedAt`, the history, holds and a reopen are left as they are. Once per message id.
     */
    approvalNote?: Omit<A2aRemoteApprovalNote, 'at'>;
  }): Promise<{ ok: true; task: Task } | OpErr> {
    return this.withTaskLock(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      const marker = remoteMarkerOf(task);
      if (!task || !marker) return { ok: false, error: `a2a.remote.mark: remote task not found: ${input.taskId}` };
      if (input.approvalNote !== undefined) {
        const n = input.approvalNote;
        if (input.messageId !== undefined || marker.direction !== 'inbound') return { ok: false, error: 'a2a.remote.mark: an approval note is task-level, on an inbound task' };
        if ((marker.approvalNotes ?? []).some((x) => x.messageId === n.messageId)) return { ok: true, task };
        const note = { messageId: n.messageId, decision: n.decision, tool: n.tool, text: n.text };
        const payload: A2aRemoteMarkPayload = { kind: 'remote.mark', taskId: input.taskId, approvalNote: note, timestamp: this.isoNow() };
        const ws = task.metadata[localSideOf(task)].workspaceId;
        const committed = await this.log.append(this.envelope(payload, ws, this.derivePrincipalId(task, localSideOf(task), ws)));
        if (!committed) return { ok: false, error: 'a2a.remote.mark: daemon log append failed (uncommitted)' };
        this.applyPayload(payload);
        return { ok: true, task };
      }
      let target: A2aRemoteTaskState | A2aRemoteInboxItem | undefined = marker;
      if (input.messageId !== undefined) {
        target = marker.inbox?.find((i) => i.messageId === input.messageId);
        if (!target) return { ok: false, error: `a2a.remote.mark: no inbound item ${input.messageId} on ${input.taskId}` };
      } else if (marker.direction !== 'inbound' && input.stateSync === undefined && input.sent === undefined && input.remoteReceipt === undefined
        && input.replyAcked === undefined && input.stateRefused === undefined && input.stateAccepted === undefined) {
        return { ok: false, error: 'a2a.remote.mark: only an inbound remote task has a delivery state' };
      }
      if ((input.read || input.receiptSync !== undefined) && marker.direction !== 'inbound') {
        return { ok: false, error: 'a2a.remote.mark: only an inbound remote task is read or acknowledged' };
      }
      if (input.remoteReceipt !== undefined && marker.direction !== 'outbound') {
        return { ok: false, error: 'a2a.remote.mark: only an outbound remote task takes the peer\'s receipt' };
      }
      const receipts = input.read === true || input.receiptSync !== undefined || input.remoteReceipt !== undefined;
      const bookkeeping = input.stateSync !== undefined || input.sent !== undefined || receipts || input.replyAcked === true
        || input.stateRefused !== undefined || input.stateAccepted === true;
      if (bookkeeping && input.messageId !== undefined) return { ok: false, error: 'a2a.remote.mark: stateSync/sent/receipts are task-level' };
      if (input.followUp && input.sent === undefined) return { ok: false, error: 'a2a.remote.mark: followUp goes with sent' };
      const itemMark = input.rejected !== undefined || input.notice !== undefined;
      if (itemMark && input.messageId === undefined) return { ok: false, error: 'a2a.remote.mark: rejected/notice are item-level' };
      if (input.delivered !== true && !input.held && input.attempted === undefined && !bookkeeping && !itemMark) {
        return { ok: false, error: 'a2a.remote.mark: nothing to mark' };
      }
      if (input.replyAcked && input.stillOwed?.()) return { ok: true, task };
      const side = task.metadata[localSideOf(task)];
      let unchanged: boolean;
      let body: Partial<A2aRemoteMarkPayload>;
      if (bookkeeping) {
        unchanged = (input.stateSync === undefined || marker.stateSync === input.stateSync)
          && (input.sent === undefined || (marker.sent ?? []).includes(input.sent))
          && (input.read !== true || !!marker.readAt)
          && (input.receiptSync === undefined || receiptRank(marker.receiptSync) >= receiptRank(input.receiptSync))
          && (input.remoteReceipt === undefined || (input.remoteReceipt === 'read' ? !!marker.remoteReadAt : !!marker.remoteDeliveredAt))
          && (input.replyAcked !== true || !!marker.replyDeliveredAt)
          && input.stateRefused === undefined
          && (input.stateAccepted !== true || !marker.stateRefused);
        body = {
          ...(input.stateSync !== undefined ? { stateSync: input.stateSync } : {}),
          ...(input.sent !== undefined ? { sent: input.sent } : {}),
          ...(input.sent !== undefined && input.followUp ? { followUp: true as const } : {}),
          ...(input.read ? { read: true as const } : {}),
          ...(input.receiptSync !== undefined ? { receiptSync: input.receiptSync } : {}),
          ...(input.remoteReceipt !== undefined ? { remoteReceipt: input.remoteReceipt } : {}),
          ...(input.replyAcked ? { replyAcked: true as const } : {}),
          ...(input.stateRefused ? { stateRefused: { state: input.stateRefused.state, code: input.stateRefused.code } } : {}),
          ...(input.stateAccepted ? { stateAccepted: true as const } : {}),
        };
      } else if (itemMark) {
        const item = target as A2aRemoteInboxItem;
        if (input.rejected) {
          // Only a unit still owed and held can be dropped; one delivered meanwhile stays delivered.
          if (item.delivered === true || item.rejected) return { ok: true, task };
          // main may be writing it right now (offered again): not dropped under it; the next sweep looks again.
          if (item.attempted) return { ok: false, error: `a2a.remote.mark: item ${input.messageId} has an attempt in flight` };
          if (!item.held) return { ok: false, error: `a2a.remote.mark: item ${input.messageId} is not held` };
          unchanged = false;
          body = { rejected: input.rejected };
        } else {
          if (!item.rejected) return { ok: false, error: `a2a.remote.mark: item ${input.messageId} was not rejected` };
          unchanged = item.rejected.notice === input.notice;
          body = { notice: input.notice };
        }
      } else if (input.delivered === true) {
        // Only a proof for the pty this mark names; a mark that adds, changes or clears one is not a repeat.
        const submit = input.ptyId && input.submit?.ptyId === input.ptyId ? input.submit : undefined;
        unchanged = target.delivered === true && (!input.ptyId || side.ptyId === input.ptyId)
          && sameGatedSubmitProof(target.submit, submit);
        body = { delivered: true, ...(input.ptyId ? { ptyId: input.ptyId } : {}), ...(submit ? { submit } : {}) };
      } else if (input.held) {
        unchanged = target.delivered !== true && target.held === input.held;
        body = { held: input.held };
      } else {
        // An attempt only matters while the unit is still owed (a held one only when main offers it again).
        const reoffer = input.reoffer === true && input.messageId !== undefined;
        // An offer again of an item that is no longer held (delivered, or dropped and its sender told): refused, so
        // main does not write it.
        if (reoffer && input.attempted && (!target.held || target.delivered === true || (target as A2aRemoteInboxItem).rejected)) {
          return { ok: false, error: `a2a.remote.mark: item ${input.messageId} is no longer held` };
        }
        if (target.delivered === true || (target.held && !reoffer) || (target as A2aRemoteInboxItem).rejected) return { ok: true, task };
        unchanged = (target.attempted === true) === input.attempted;
        body = { attempted: input.attempted, ...(reoffer ? { reoffer: true as const } : {}) };
      }
      if (unchanged) return { ok: true, task };
      const payload: A2aRemoteMarkPayload = {
        kind: 'remote.mark',
        taskId: input.taskId,
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        ...body,
        timestamp: this.isoNow(),
      };
      const ws = side.workspaceId;
      const committed = await this.log.append(this.envelope(payload, ws, this.derivePrincipalId(task, localSideOf(task), ws)));
      if (!committed) return { ok: false, error: 'a2a.remote.mark: daemon log append failed (uncommitted)' };
      this.applyPayload(payload);
      return { ok: true, task };
    });
  }

  /**
   * Remote tasks with delivery work main can do now: an inbound task neither
   * delivered nor held (and not ended), or any reply/state item the peer sent
   * that is neither delivered nor held. Held work is NOT here: it waits for a
   * person (`listRemoteHeld`) or the hold TTL, never for the backstop.
   */
  listRemotePending(): Task[] {
    const out: Task[] = [];
    for (const task of this.tasks.values()) {
      const marker = remoteMarkerOf(task);
      if (!marker) continue;
      const ended = (TERMINAL_STATES as readonly string[]).includes(task.status.state);
      const taskWork = marker.direction === 'inbound' && marker.delivered !== true && !marker.held && !ended;
      const itemWork = (marker.inbox ?? []).some((i) => i.delivered !== true && !i.held && !i.rejected);
      if (taskWork || itemWork) out.push(task);
    }
    return out;
  }

  /** Remote tasks, not ended, holding a task-level or item-level hold. */
  listRemoteHeld(): Task[] {
    const out: Task[] = [];
    for (const task of this.tasks.values()) {
      const marker = remoteMarkerOf(task);
      if (!marker || (TERMINAL_STATES as readonly string[]).includes(task.status.state)) continue;
      if (marker.held || (marker.inbox ?? []).some((i) => !!i.held)) out.push(task);
    }
    return out;
  }

  /** Every task that has not ended, local or remote. */
  listOpen(): Task[] {
    return [...this.tasks.values()].filter((t) => !(TERMINAL_STATES as readonly string[]).includes(t.status.state));
  }

  /** Every remote task, ended or not (the outbound sync walks these). */
  listRemote(): Task[] {
    return [...this.tasks.values()].filter((t) => remoteMarkerOf(t) !== undefined);
  }

  /** Remote tasks on `linkId` that have not ended. */
  listRemoteByLink(linkId: string): Task[] {
    return [...this.tasks.values()].filter(
      (t) => remoteMarkerOf(t)?.linkId === linkId && !(TERMINAL_STATES as readonly string[]).includes(t.status.state),
    );
  }

  /**
   * Fail a remote task that can no longer be served here: a hold a person
   * rejected (or that expired), or its link ended. Like
   * failTasksForWorkspaceRemoved this bypasses VALID_TRANSITIONS and the
   * evidence gate (submitted -> failed is not a graph edge), and the receiver
   * authz: either side ends its own copy. An ended task is left as it is, and
   * so is a report the peer made (it finished the task there).
   */
  async forceFailRemote(input: {
    taskId: string;
    reason: string;
    forced: 'remote_held_rejected' | 'remote_link_ended' | 'remote_refused';
    /** A task this PC sent: the other PC is owed a cancel once it has failed here (recorded in the same write). */
    peerCanceled?: true;
    /** A refusal applied again (delivery `reconcileRefusals`): a task that changed after this time has moved on and is left as it is. */
    unchangedSince?: string;
  }): Promise<{ ok: true; task: Task; failed: boolean } | OpErr> {
    const res = await this.withTaskLock<{ ok: true; task: Task; failed: boolean } | OpErr>(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      if (!task || !remoteMarkerOf(task)) return { ok: false, error: `a2a.remote.fail: remote task not found: ${input.taskId}` };
      if ((TERMINAL_STATES as readonly string[]).includes(task.status.state)) return { ok: true, task, failed: false };
      if (input.unchangedSince !== undefined && task.metadata.updatedAt > input.unchangedSince) return { ok: true, task, failed: false };
      if (remoteMarkerOf(task)?.reported !== undefined) return { ok: true, task, failed: false };
      const payload: A2aTaskTransitionPayload = {
        kind: 'task.transition',
        taskId: input.taskId,
        to: 'failed',
        timestamp: this.isoNow(),
        forced: input.forced,
        evidence: { summary: input.reason, items: [] },
        ...(input.peerCanceled && remoteMarkerOf(task)?.direction === 'outbound' ? { peerCanceled: true as const } : {}),
      };
      const side = localSideOf(task);
      const ws = task.metadata[side].workspaceId;
      const committed = await this.log.append(this.envelope(payload, ws, this.derivePrincipalId(task, side, ws)));
      if (!committed) return { ok: false, error: 'a2a.remote.fail: daemon log append failed (uncommitted)' };
      this.applyPayload(payload);
      return { ok: true, task, failed: true };
    });
    if (res.ok && res.failed) await this.settleDependentsOf(input.taskId);
    return res;
  }

  /**
   * Undo a reopen whose cause never reached an agent: an inbound task its remote sender reopened (`working` after it
   * ended `completed`) goes back to `completed`, with the status it had, when all of these hold:
   *   - nothing has moved it since the reopen, and `messageId` is the message that reopened it;
   *   - that message was not delivered: dropped when its hold expired (`held-expired`), or still owed when the link
   *     ended (`link-ended`), and never one whose paste may have landed (`delivery-unconfirmed`, or an attempt in
   *     flight);
   *   - no message after it was delivered.
   * `undone: false` when any of that does not hold; the task is left as it is.
   */
  async undoReopen(input: { taskId: string; messageId: string; reason: 'held-expired' | 'link-ended' }): Promise<{ ok: true; task: Task; undone: boolean } | OpErr> {
    const res = await this.withTaskLock<{ ok: true; task: Task; undone: boolean } | OpErr>(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      const marker = remoteMarkerOf(task);
      if (!task || !marker) return { ok: false, error: `a2a.remote.undo: remote task not found: ${input.taskId}` };
      const reopen = marker.reopenedBy;
      const inbox = marker.inbox ?? [];
      const item = inbox.find((i) => i.messageId === input.messageId);
      // Dropped unread (its hold expired), or, on a link end, still owed or dropped; never one whose paste may be in
      // the pane (left unconfirmed at any time, or an attempt in flight).
      const neverReached = item !== undefined && item.delivered !== true && !item.attempted && !item.unconfirmed
        && item.held !== 'delivery-unconfirmed' && item.rejected?.held !== 'delivery-unconfirmed'
        && (item.rejected?.reason === 'held-expired' || (input.reason === 'link-ended' && !item.rejected));
      // Since the reopen nothing may have reached the agent or come from it (`touched`: a delivery, attempt or
      // unconfirmed paste of ANY message on the task, earlier ones included, or a message of the agent's). On an
      // expiry, no other message from the sender is still owed either: the task stays open for it (it would be
      // stranded on a task that ended, never delivered or expired). On a link end nothing owed can come any more.
      const stillOwed = input.reason === 'held-expired'
        && inbox.some((i) => i.kind === 'reply' && i.messageId !== input.messageId && i.delivered !== true && !i.rejected);
      // A paste of any message in flight right now may land.
      const inFlight = inbox.some((i) => i.attempted === true);
      const undo = marker.direction === 'inbound' && task.status.state === 'working' && reopen?.messageId === input.messageId
        && neverReached && !reopen.touched && !stillOwed && !inFlight;
      if (!undo || !reopen) return { ok: true, task, undone: false };
      const payload: A2aTaskTransitionPayload = {
        kind: 'task.transition',
        taskId: input.taskId,
        to: 'completed',
        timestamp: this.isoNow(),
        ...(reopen.status.message ? { message: reopen.status.message } : {}),
        ...(reopen.status.evidence ? { evidence: reopen.status.evidence } : {}),
        reopenUndone: input.reason,
      };
      const side = localSideOf(task);
      const ws = task.metadata[side].workspaceId;
      const committed = await this.log.append(this.envelope(payload, ws, this.derivePrincipalId(task, side, ws)));
      if (!committed) return { ok: false, error: 'a2a.remote.undo: daemon log append failed (uncommitted)' };
      this.applyPayload(payload);
      return { ok: true, task, undone: true };
    });
    // Ended again: what waits on it moves on, as for any other end.
    if (res.ok && res.undone) await this.settleDependentsOf(input.taskId);
    return res;
  }

  /**
   * Append one message to a remote task on `linkId` (a reply, either way).
   * `actorWorkspaceId` is the side writing it: `remote:<linkId>` for one the
   * peer sent, the local workspace for one of ours. Keyed by
   * `message.messageId`: the same id with the same text is a duplicate, with a
   * different text a conflict.
   *
   * `reopenCompleted`: a new message from the sender of an inbound task that
   * ended `completed` is new work for this PC's agent, as `reopenTask` has it
   * for a local task: the task goes back to `working` (a synced state, so the
   * sender sees it move, and the agent's answer is then a valid `completed`).
   * Never from `failed` or `canceled`, and a duplicate reopens nothing.
   */
  appendRemoteMessage(input: {
    taskId: string;
    linkId: string;
    actorWorkspaceId: string;
    message: Message;
    reopenCompleted?: boolean;
  }): Promise<RemoteOpOk | ConflictErr | OpErr> {
    return this.withTaskLock(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      if (!task || remoteMarkerOf(task)?.linkId !== input.linkId) {
        return { ok: false, error: `a2a.remote.message: no task ${input.taskId} on link ${input.linkId}` };
      }
      const seen = task.history.find((h) => h.messageId === input.message.messageId);
      if (seen) {
        if (firstMessageText([seen]) === firstMessageText([input.message])) return { ok: true, task, duplicate: true };
        return { ok: false, error: `a2a.remote.message: conflict: message ${input.message.messageId} exists with a different body`, conflict: true };
      }
      // Decided before anything is written, and the reopen goes first: a message that was not written is sent again
      // (and finds the task working), so the reopen is never lost between the two appends.
      const fromSender = input.actorWorkspaceId === `remote:${input.linkId}` && task.metadata.from.workspaceId === input.actorWorkspaceId;
      const reopen = input.reopenCompleted === true && fromSender && remoteMarkerOf(task)?.direction === 'inbound' && task.status.state === 'completed';
      if (reopen) {
        // A plain transition with the marker, as reopenTask commits it: a replayed log lands on `working` too.
        const transition: A2aTaskTransitionPayload = {
          kind: 'task.transition',
          taskId: input.taskId,
          to: 'working',
          timestamp: this.isoNow(),
          reopened: 'sender_message',
          reopenedBy: input.message.messageId,
        };
        const reopened = await this.log.append(
          this.envelope(transition, input.actorWorkspaceId, this.derivePrincipalId(task, 'from', input.actorWorkspaceId)),
        );
        if (!reopened) return { ok: false, error: 'a2a.remote.message: daemon log append failed (uncommitted)' };
        this.applyPayload(transition);
      }
      const payload: A2aTaskMessagePayload = {
        kind: 'task.message',
        taskId: input.taskId,
        message: input.message,
        timestamp: this.isoNow(),
        ...(input.actorWorkspaceId === `remote:${input.linkId}` ? { remoteInbound: true as const } : {}),
      };
      const side = task.metadata.from.workspaceId === input.actorWorkspaceId ? 'from' : 'to';
      const committed = await this.log.append(
        this.envelope(payload, input.actorWorkspaceId, this.derivePrincipalId(task, side, input.actorWorkspaceId)),
      );
      if (!committed) return { ok: false, error: 'a2a.remote.message: daemon log append failed (uncommitted)' };
      this.applyPayload(payload);
      return reopen ? { ok: true, task, duplicate: false, reopened: true } : { ok: true, task, duplicate: false };
    });
  }

  /**
   * Apply a state change the PEER host sent for a task on `linkId`, acting as
   * `remote:<linkId>` under the ordinary rules: `canceled` needs the peer to be
   * the task's sender or receiver; any other state needs it to be the
   * receiver, and VALID_TRANSITIONS holds.
   *
   * The completion-evidence gate is bypassed on purpose, like
   * failTasksForWorkspaceRemoved: the wire carries no evidence (it stays on the
   * host that did the work), so a terminal state is recorded with a
   * summary-only evidence and `forced: 'remote_state'`. Requiring items here
   * would make every remote completion unrecordable; inventing items would be
   * a false claim.
   *
   * Keyed by the peer's `messageId`: the same id asking for the same state is a
   * duplicate, a different state a conflict.
   *
   * On a company task this host sent, or the first task of an agent its
   * fan-out started (marked so when this host made it), the peer's `completed` is committed as
   * `input-required` (`remoteAsked: 'completed'`), with its message and
   * evidence: a report this host marks done (transition). The dedupe, the
   * graph check and the evidence verdict read the asked state.
   */
  async applyRemoteState(input: {
    taskId: string;
    linkId: string;
    messageId: string;
    to: TaskState;
    summary?: string;
    /** The peer's status message (sanitized peer text). */
    message?: string;
    /** The peer's completion evidence (wire-normalized, sanitized), re-checked here like local evidence. */
    evidence?: CompletionEvidence;
    /** The peer advertises `reopen.1`: its `working` on a task that ended `completed` here may follow a follow-up of ours. */
    peerReopens?: boolean;
  }): Promise<RemoteOpOk | ConflictErr | OpErr> {
    const res = await this.withTaskLock<RemoteOpOk | ConflictErr | OpErr>(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      if (!task || remoteMarkerOf(task)?.linkId !== input.linkId) {
        return { ok: false, error: `a2a.remote.state: no task ${input.taskId} on link ${input.linkId}` };
      }
      const prior = this.remoteStates.get(input.taskId)?.get(input.messageId);
      if (prior !== undefined) {
        if (prior === input.to) return { ok: true, task, duplicate: true };
        return { ok: false, error: `a2a.remote.state: conflict: message ${input.messageId} already asked for ${prior}`, conflict: true };
      }
      const remoteWs = `remote:${input.linkId}`;
      const timestamp = this.isoNow();
      if (input.to === 'canceled') {
        const isSender = task.metadata.from.workspaceId === remoteWs;
        if (!isSender && task.metadata.to.workspaceId !== remoteWs) {
          return { ok: false, error: 'a2a.remote.state: the peer is not a party to this task' };
        }
        // Already over: nothing changes, and the id is not kept (a peer
        // repeating cancels under new ids must not grow memory).
        if ((TERMINAL_STATES as readonly string[]).includes(task.status.state)) {
          return { ok: true, task, duplicate: true };
        }
        const payload: A2aTaskCancelPayload = { kind: 'task.cancel', taskId: input.taskId, timestamp, remoteMessageId: input.messageId };
        const committed = await this.log.append(
          this.envelope(payload, remoteWs, this.derivePrincipalId(task, isSender ? 'from' : 'to', remoteWs)),
        );
        if (!committed) return { ok: false, error: 'a2a.remote.state: daemon log append failed (uncommitted)' };
        this.applyPayload(payload);
        this.recordRemoteState(input.taskId, input.messageId, input.to);
        return { ok: true, task, duplicate: false };
      }
      if (task.metadata.to.workspaceId !== remoteWs) {
        return { ok: false, error: 'a2a.remote.state: only the receiver may move this task' };
      }
      const current = task.status.state;
      // A company task's `completed` is held here as a report (input-required)
      // until this host marks it done, and so is a fan-out task's (its marker
      // was set here when the task was made). Every check below reads the
      // state the peer asked for, not the one committed.
      const report = input.to === 'completed' && (isCompanyTask(task.history) || remoteMarkerOf(task)?.fanout === true);
      // A receiver's `failed` is taken from any open state: the peer ends the
      // task on its side (e.g. a person rejected it while it was still
      // `submitted`, which has no graph edge to `failed`), and our copy must
      // not stay open behind it. `completed` and `input-required` are taken
      // from `submitted` too: only the latest state is synced, so a fast peer
      // can skip `working`. After a report, the peer asking a question
      // replaces it.
      // The peer follows the task again for a follow-up of ours sent after it ended `completed` (once per follow-up).
      const followedAgain = current === 'completed' && input.to === 'working' && followsAgain(task, input.peerReopens === true)
        && (remoteMarkerOf(task)?.followUpsOpen ?? 0) > 0;
      // The peer's `completed` on a task still `completed` here, with a follow-up of ours open: the peer followed it
      // again and ended it before its `working` reached us (its answer, or the result it had when the follow-up never
      // reached its agent). It is taken like any completion, and takes that follow-up; nothing is refused.
      const followUpTaken = current === 'completed' && input.to === 'completed' && followsAgain(task, input.peerReopens === true)
        && (remoteMarkerOf(task)?.followUpsOpen ?? 0) > 0;
      const allowed = followedAgain || followUpTaken
        || input.to === 'failed'
        || validateTransition(current, input.to)
        || (current === 'submitted' && (input.to === 'completed' || input.to === 'input-required'))
        || (current === 'input-required' && input.to === 'input-required' && remoteMarkerOf(task)?.reported !== undefined);
      if (!allowed) {
        return { ok: false, error: `a2a.remote.state: invalid transition ${current} -> ${input.to}` };
      }
      if (!followedAgain && !followUpTaken && (TERMINAL_STATES as readonly string[]).includes(current)) {
        return { ok: false, error: `a2a.remote.state: invalid transition ${current} -> ${input.to}` };
      }
      const terminal = input.to === 'completed' || input.to === 'failed';
      const summary = input.summary?.trim() || `${input.to} on the remote host (evidence stays there)`;
      // The peer's evidence counts only when it passes the same gate a local
      // completion does; otherwise the summary alone stands, as from an older peer.
      const ended = input.to === 'completed' || input.to === 'failed' ? input.to : undefined;
      const verdict = ended && input.evidence ? validateCompletionEvidence(ended, input.evidence) : undefined;
      const evidence: CompletionEvidence | undefined = terminal
        ? (verdict?.ok ? input.evidence : { summary, items: [] })
        : undefined;
      const message: Message | undefined = input.message
        ? { kind: 'message', messageId: input.messageId, role: 'agent', parts: [{ kind: 'text', text: input.message }] }
        : undefined;
      const payload: A2aTaskTransitionPayload = {
        kind: 'task.transition',
        taskId: input.taskId,
        to: report ? 'input-required' : input.to,
        timestamp,
        ...(message ? { message } : {}),
        ...(evidence ? { forced: 'remote_state' as const, evidence } : {}),
        ...(verdict?.ok ? { verifiedItemCount: verdict.verifiedItemCount } : {}),
        remoteMessageId: input.messageId,
        ...(report ? { remoteAsked: 'completed' as const } : {}),
        // A `working` that answers a follow-up of ours takes it: the task followed again after it completed here, or
        // a fan-out report held here that the peer's agent took up again.
        ...(followedAgain || followUpTaken || (input.to === 'working' && remoteMarkerOf(task)?.reported !== undefined && followsAgain(task, input.peerReopens === true)
          && (remoteMarkerOf(task)?.followUpsOpen ?? 0) > 0)
          ? { followedAgain: true as const }
          : {}),
      };
      const committed = await this.log.append(this.envelope(payload, remoteWs, this.derivePrincipalId(task, 'to', remoteWs)));
      if (!committed) return { ok: false, error: 'a2a.remote.state: daemon log append failed (uncommitted)' };
      this.applyPayload(payload);
      this.recordRemoteState(input.taskId, input.messageId, input.to);
      return { ok: true, task, duplicate: false };
    });
    if (res.ok && !res.duplicate) await this.settleDependentsOf(input.taskId);
    return res;
  }

  // ── company: tasks held on their blockers ──────────────────────────

  /**
   * Record main's delivery of a released company task
   * (`A2A_COMPANY_RPC.mark`): `attempted` (only while the task is still owed),
   * `delivered` (final; also taken on a held task, which a person had sent)
   * or a `held` reason (ignored once delivered). Refused on a task without a
   * hold marker, an ended task and a task still waiting on a blocker. A mark
   * that changes nothing appends nothing. `updatedAt` is left alone: this is
   * delivery bookkeeping, as in markRemote.
   */
  markCompany(input: {
    taskId: string;
    attempted?: boolean;
    delivered?: true;
    ptyId?: string;
    held?: CompanyHoldReason;
  }): Promise<{ ok: true; task: Task } | OpErr> {
    return this.withTaskLock<{ ok: true; task: Task } | OpErr>(input.taskId, async () => {
      const task = this.tasks.get(input.taskId);
      const marker = companyHoldOf(task);
      if (!task || !marker) return { ok: false, error: `a2a.company.mark: no held company task ${input.taskId}` };
      if (isTaskEnded(task)) return { ok: false, error: `a2a.company.mark: task ${input.taskId} has ended` };
      if (companyHoldPhase(marker) === 'waiting') {
        return { ok: false, error: `a2a.company.mark: task ${input.taskId} is still waiting on ${marker.waitingOn.join(', ')}` };
      }
      let change: Pick<A2aCompanyMarkPayload, 'attempted' | 'delivered' | 'ptyId' | 'held'>;
      if (input.delivered === true) {
        if (marker.delivered) return { ok: true, task };
        change = { delivered: true, ...(input.ptyId ? { ptyId: input.ptyId } : {}) };
      } else if (input.held !== undefined) {
        if (marker.delivered || marker.held === input.held) return { ok: true, task };
        change = { held: input.held };
      } else if (input.attempted !== undefined) {
        // An attempt only matters while the task is still owed.
        if (marker.delivered || marker.held || (marker.attempted === true) === input.attempted) return { ok: true, task };
        change = { attempted: input.attempted };
      } else {
        return { ok: false, error: 'a2a.company.mark: nothing to mark' };
      }
      if (!(await this.appendCompanyMark(task, change))) {
        return { ok: false, error: 'a2a.company.mark: daemon log append failed (uncommitted)' };
      }
      return { ok: true, task };
    });
  }

  /**
   * Released company tasks owed a delivery: not delivered, not held, not
   * ended. One marked `attempted` is listed too: main holds it as
   * `delivery-unconfirmed` and never writes it again on its own. Each hold is
   * first brought in line with its blockers (reconcileHoldsWithBlockers).
   */
  listCompanyPending(): Task[] {
    this.reconcileHoldsWithBlockers();
    return [...this.tasks.values()].filter((t) => {
      const marker = companyHoldOf(t);
      return !!marker && !isTaskEnded(t) && companyHoldPhase(marker) === 'owed';
    });
  }

  /**
   * Company tasks not ended that still wait on a blocker, or are held for a
   * person. Each hold is first brought in line with its blockers.
   */
  listCompanyHeld(): Task[] {
    this.reconcileHoldsWithBlockers();
    return [...this.tasks.values()].filter((t) => {
      const marker = companyHoldOf(t);
      if (!marker || isTaskEnded(t)) return false;
      const phase = companyHoldPhase(marker);
      return phase === 'waiting' || phase === 'held';
    });
  }

  /**
   * After replay, before eviction: bring each hold in line with its
   * blockers (reconcileHoldsWithBlockers), then hold a released task left
   * `attempted` (main was writing it and never confirmed) as
   * `delivery-unconfirmed`: a person decides, and it is never written again
   * on its own. In memory only: the log keeps every blocker's end, so each
   * restore derives the same result.
   */
  private reconcileCompanyHolds(): void {
    this.reconcileHoldsWithBlockers();
    for (const task of this.tasks.values()) {
      const marker = companyHoldOf(task);
      if (!marker || isTaskEnded(task)) continue;
      if (marker.attempted && companyHoldPhase(marker) === 'owed') {
        applyCompanyMark(marker, { kind: 'company.mark', taskId: task.id, held: 'delivery-unconfirmed', timestamp: task.metadata.updatedAt });
      }
    }
  }

  /**
   * In memory, nothing appended: bring each open held task in line with the
   * blockers the projection shows ended, oldest end first. A completed one is
   * dropped (its drop mark was lost: a crash, or a log that refused it), the
   * last one releasing the task at its completion time; one that failed or
   * was canceled is noted. Run on restore and before each company list, so
   * a lost mark costs one pull of main's bridge, not a daemon restart.
   */
  private reconcileHoldsWithBlockers(): void {
    for (const task of this.tasks.values()) {
      const marker = companyHoldOf(task);
      if (!marker || isTaskEnded(task)) continue;
      const blockers = marker.waitingOn
        .map((id) => this.tasks.get(id))
        .filter((b): b is Task => !!b && isTaskEnded(b))
        .sort((a, b) => a.status.timestamp.localeCompare(b.status.timestamp));
      for (const blocker of blockers) {
        const change = this.holdChangeFor(marker, blocker.id);
        if (change) applyCompanyMark(marker, { kind: 'company.mark', taskId: task.id, ...change, timestamp: blocker.status.timestamp });
      }
    }
  }

  /**
   * The change a hold owes for one blocker it waits on, from the blocker's
   * status in the projection: a drop when it completed, a note when it ended
   * failed or canceled and that end is not noted yet (an end after a reopen
   * is a new one), else none.
   */
  private holdChangeFor(marker: CompanyHoldMarker, blockerId: string): Pick<A2aCompanyMarkPayload, 'drop' | 'blockerEnded'> | undefined {
    if (!marker.waitingOn.includes(blockerId)) return undefined;
    const status = this.tasks.get(blockerId)?.status;
    const state = status?.state;
    if (state === 'completed') return { drop: blockerId };
    if (!status || (state !== 'failed' && state !== 'canceled')) return undefined;
    const noted = marker.blockerEnded?.some((e) => e.id === blockerId && e.state === state && e.at === status.timestamp);
    return noted ? undefined : { blockerEnded: { id: blockerId, state, at: status.timestamp } };
  }

  /**
   * After `blockerId` committed a state: settle every open task held on it,
   * each under its own lock. Called once the blocker's lock is released, so
   * this never holds two task locks at once. A failure here leaves the mark
   * for the next restore's reconcile; the blocker's own commit stands.
   */
  private async settleDependentsOf(blockerId: string): Promise<void> {
    const blocker = this.tasks.get(blockerId);
    if (!blocker || !isTaskEnded(blocker)) return;
    const dependents = [...this.tasks.values()].filter((t) => !isTaskEnded(t) && companyHoldOf(t)?.waitingOn.includes(blockerId));
    for (const dependent of dependents) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one dependent's lock at a time
        await this.withTaskLock(dependent.id, async () => {
          const task = this.tasks.get(dependent.id);
          if (task) await this.settleHold(task, blockerId);
        });
      } catch {
        // Left for the next restore's reconcile.
      }
    }
  }

  /**
   * Bring an open held task's marker in line with its blockers' states now
   * (only `only` when given): a completed blocker is dropped, and the last one
   * dropped releases the task; one that ended failed or canceled is noted.
   * Each change is one `company.mark`. Run with the task's lock held.
   */
  private async settleHold(task: Task, only?: string): Promise<void> {
    for (const blockerId of [...(companyHoldOf(task)?.waitingOn ?? [])]) {
      if (only !== undefined && blockerId !== only) continue;
      const marker = companyHoldOf(task);
      if (!marker || isTaskEnded(task)) continue;
      const change = this.holdChangeFor(marker, blockerId);
      if (!change) continue;
      // eslint-disable-next-line no-await-in-loop -- one mark per blocker, in order
      if (!(await this.appendCompanyMark(task, change))) return;
    }
  }

  /** Append one `company.mark` for `task` and apply it. False when the log did not take it. */
  private async appendCompanyMark(task: Task, change: Omit<A2aCompanyMarkPayload, 'kind' | 'taskId' | 'timestamp'>): Promise<boolean> {
    const payload: A2aCompanyMarkPayload = { kind: 'company.mark', taskId: task.id, ...change, timestamp: this.isoNow() };
    // Delivery bookkeeping for the seat the task is for: stamped as its side.
    const ws = task.metadata.to.workspaceId;
    if (!(await this.log.append(this.envelope(payload, ws, this.derivePrincipalId(task, 'to', ws))))) return false;
    this.applyPayload(payload);
    return true;
  }

  private recordRemoteState(taskId: string, messageId: string, to: TaskState): void {
    let seen = this.remoteStates.get(taskId);
    if (!seen) {
      seen = new Map();
      this.remoteStates.set(taskId, seen);
    }
    seen.set(messageId, to);
    // Bounded per task: the oldest ids go first (a resend that old is a new state).
    while (seen.size > REMOTE_STATE_IDS_MAX) seen.delete(seen.keys().next().value as string);
  }

  // ── read ───────────────────────────────────────────────────────────

  getTask(taskId: string): Task | undefined {
    return this.tasks.get(taskId);
  }

  /**
   * `caller` given: a held company task not given to its seat yet is left
   * out when the caller is on its receiving side (see QueryCaller).
   */
  queryTasks(workspaceId: string, filters?: QueryFilters, caller?: QueryCaller): Task[] {
    const out: Task[] = [];
    for (const task of this.tasks.values()) {
      const isSender = task.metadata.from.workspaceId === workspaceId;
      const isReceiver = task.metadata.to.workspaceId === workspaceId;
      if (!isSender && !isReceiver) continue;
      if (caller && companyHoldWithholds(task, { workspaceId, ...caller })) continue;
      if (filters?.role === 'user' && !isSender) continue;
      if (filters?.role === 'agent' && !isReceiver) continue;
      if (filters?.status && task.status.state !== filters.status) continue;
      // 증분 커서(A9): ISO-8601 문자열 사전순=시간순. strictly-after.
      if (filters?.updatedSince && !(task.metadata.updatedAt > filters.updatedSince)) continue;
      out.push(task);
    }
    return out;
  }

  /**
   * Every local task's row for the task supervisor (shared/a2aSupervisorRow.ts),
   * or a refusal unless the grant held here is the one main stamped.
   */
  querySupervisorTasks(q: SupervisorQuery): { ok: true; rows: A2aSupervisorWireRow[] } | OpErr {
    if (!this.supervisorHolds(q.callerWorkspaceId, q.grantEpoch)) {
      return { ok: false, error: `a2a.task.query: ${TASK_SUPERVISOR_REVOKED}` };
    }
    const named = q.workspaceIds ? new Set(q.workspaceIds) : null;
    const rows: A2aSupervisorWireRow[] = [];
    for (const task of this.tasks.values()) {
      if (named && !named.has(task.metadata.from.workspaceId) && !named.has(task.metadata.to.workspaceId)) continue;
      if (q.status && task.status.state !== q.status) continue;
      if (q.updatedSince && !(task.metadata.updatedAt > q.updatedSince)) continue;
            rows.push(supervisorWireRow(task, {
        ...(sharedWithAnotherPc(task) ? { remote: true as const } : {}),
        ...(isCompanyTask(task.history) ? { company: true as const } : {}),
        ...(companyHoldOf(task) ? { held: true as const } : {}),
      }));
    }
    return { ok: true, rows };
  }

  /**
   * Ids of the tasks a query from `caller` in `workspaceId` leaves out (any
   * filter aside): main drops its own cached copies of them.
   */
  withheldTaskIds(workspaceId: string, caller: QueryCaller): string[] {
    return [...this.tasks.values()].filter((t) => companyHoldWithholds(t, { workspaceId, ...caller })).map((t) => t.id);
  }

  /** 관측용(테스트/디버그): 현재 projection 태스크 수. */
  get taskCount(): number {
    return this.tasks.size;
  }

  // ── GC (projection 레벨, 로그 절단 아님) ────────────────────────────

  /**
   * 30분 초과 종단 태스크 제거 + 하드캡 초과 시 **오래된 종단분만** 축출.
   *
   * a2aSlice(UI 캐시)의 GC와 달리 **비종단(활성) 태스크는 절대 축출하지 않는다**
   * (패널 델타): 이건 데몬 정본 projection이라 활성 태스크를 지우면 라이브
   * 태스크를 잃는다(query/transition이 'task not found'). 종단분만으로 캡에 못
   * 미치면 projection은 캡을 넘긴 채 유지된다 — 활성 작업 보존이 정답이고, 실제
   * 동시 태스크 수가 자연 바운드다. 로그 상주분 절단은 §9 컴팩션 몫(여기 아님).
   */
  gcTerminalTasks(): void {
    const now = this.now();
    for (const [id, task] of this.tasks) {
      if (
        (TERMINAL_STATES as readonly string[]).includes(task.status.state) &&
        !this.keepsEnded(task) &&
        now - new Date(task.metadata.updatedAt).getTime() > keepEndedMs(task)
      ) {
        this.tasks.delete(id);
        this.idempotency.delete(id);
        this.remoteStates.delete(id);
        this.noteEvicted(task, now);
      }
    }
    if (this.tasks.size <= GC_MAX_TASKS) return;
    let toRemove = this.tasks.size - GC_MAX_TASKS;
    // 종단 태스크만 축출 후보 — 활성은 절대 지우지 않는다(정본 무결성).
    const terminalOldest = [...this.tasks.values()]
      .filter((t) => (TERMINAL_STATES as readonly string[]).includes(t.status.state) && !this.keepsEnded(t))
      .sort((a, b) => new Date(a.metadata.updatedAt).getTime() - new Date(b.metadata.updatedAt).getTime());
    for (const task of terminalOldest) {
      if (toRemove <= 0) break;
      this.tasks.delete(task.id);
      this.idempotency.delete(task.id);
      this.remoteStates.delete(task.id);
      this.noteEvicted(task, now);
      toRemove--;
    }
  }

  /**
   * Ended tasks the GC keeps: one this PC sent that still owes the other PC its cancel (`cancelOwed`, not yet told),
   * while `whileAlso` holds (the delivery: while its link is active, so the cancel can still go).
   */
  keepEndedWhile(whileAlso: (task: Task) => boolean): void {
    this.endedKeep = whileAlso;
  }

  private endedKeep: (task: Task) => boolean = () => true;

  private keepsEnded(task: Task): boolean {
    const m = remoteMarkerOf(task);
    return m?.cancelOwed === true && m.stateSync !== 'canceled' && this.endedKeep(task);
  }

  /**
   * Task ids collected recently (ended, then dropped from memory): when each
   * ended, until when it is known, and the two workspaces of the task.
   */
  private readonly evicted = new Map<string, { endedAt: number; until: number; parties: readonly string[] }>();

  /**
   * Note a collected task with its real end time (its last update), known for
   * 24 h after it would have been collected. The boot GC runs over the whole
   * log: a task that ended longer ago than that is not noted at all, and none
   * is noted with the boot time.
   */
  private noteEvicted(task: Task, now: number): void {
    const id = task.id;
    const endedAt = Date.parse(task.metadata.updatedAt);
    if (Number.isNaN(endedAt)) return;
    const until = endedAt + keepEndedMs(task) + GC_EVICTED_KEEP_MS;
    if (now > until) return;
    this.evicted.delete(id);
    this.evicted.set(id, { endedAt, until, parties: [task.metadata.from.workspaceId, task.metadata.to.workspaceId] });
    while (this.evicted.size > GC_EVICTED_MAX) this.evicted.delete(this.evicted.keys().next().value as string);
  }

  /**
   * When `taskId` ended, if it was collected since and is still known (up to
   * 24 h after it would have been collected) and `workspaceId` was one of its
   * two sides; undefined otherwise (an id never seen here, known no longer, or
   * not theirs).
   */
  evictedAt(taskId: string, workspaceId: string): string | undefined {
    const e = this.evicted.get(taskId);
    if (!e) return undefined;
    if (this.now() > e.until) {
      this.evicted.delete(taskId);
      return undefined;
    }
    // Only a party to the task learns it existed.
    return e.parties.includes(workspaceId) ? new Date(e.endedAt).toISOString() : undefined;
  }

  // ── 내부 ────────────────────────────────────────────────────────────

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  private generateTaskId(): string {
    // a2aSlice generateId('task')와 동형 — 조정 없는 유일 id.
    return `task-${this.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** makeEnvelope 초안 조립(발급 필드는 append 소관). */
  private envelope(
    payload: unknown,
    verifiedWorkspaceId: string,
    principalId: string,
    idempotencyKey?: string,
  ): EventEnvelopeDraft {
    return makeEnvelope({
      domain: 'a2a',
      payload,
      origin: this.origin,
      authContext: this.buildAuthContext(verifiedWorkspaceId, principalId),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  /**
   * principalId 서버 유도(§7). 행위자(actor)의 **역할**을 호출자가 명시한다(actorSide) —
   * create·sender-cancel의 행위자는 from, transition(수신자 강제)·teardown·receiver-cancel은
   * to. 역할을 workspaceId 일치로 추론하지 않는 이유: self-address task(from.ws===to.ws)에서는
   * 양쪽이 같은 ws라 추론이 불가능해 행위자를 오기한다(리뷰 3모델 합의 — Codex·GLM·Claude).
   *
   * 유도 소스는 task.metadata의 pane 좌표다. transition/cancel의 좌표는 생성 시 서버 저장값이라
   * 상태를 갱신하는 caller가 위조할 수 없다. create의 from 좌표는 그 호출의 신선한 입력이지만
   * 정상 토폴로지에선 렌더러 경계 해석값이다(§7:356의 "senderPtyId→레지스트리" 서버 유도는
   * A2A 경로에선 데몬이 ptyId→pane을 해석하지 못하므로(S-C2, 렌더러 소유) 좌표 유도가 그
   * 데몬-경계 등가물이다 — 채널 경로처럼 상류가 레지스트리 해석 principalId를 주입하지는 않는다).
   * pane 미핀(ws-level task·헤드리스 ClaudeWorker)이면 verifiedWorkspaceId 폴백.
   * principalId는 display/routing·감사 전용이라 이 유도가 어긋나도 authz는 불변이다
   * (권한 앵커 = verifiedWorkspaceId, §7:358).
   */
  private derivePrincipalId(task: Task, actorSide: 'from' | 'to', verifiedWorkspaceId: string): string {
    const addr = task.metadata[actorSide];
    if (addr.paneId) return panePrincipalId(addr.workspaceId, addr.paneId);
    return verifiedWorkspaceId;
  }

  /**
   * authContext 조립(§7 PR5). verifiedWorkspaceId = 서버핀 authz 앵커(호출자 제공).
   * principalId = derivePrincipalId가 서버 유도한 display/routing 스탬프. trustTier =
   * 'semi-trusted' 고정: A2A task RPC는 caller가 GUI human인지 우리가 spawn한 ClaudeWorker인지
   * 구별할 신뢰 신호를 싣지 않으므로(§7 표의 trusted/semi-trusted 구분 입력 부재) 보수적
   * 하위 등급으로 단일화한다(발신자 주장 차단). 정밀 등급 배정은 caller trust 신호 배선 후속.
   * trustTier/principalId는 display·감사 전용이라 authz에 무영향(§7:358).
   */
  private buildAuthContext(
    verifiedWorkspaceId: string,
    principalId: string,
  ): AuthContext {
    return {
      principalId,
      verifiedWorkspaceId,
      trustTier: 'semi-trusted',
    };
  }

  /**
   * 멱등 키는 op 네임스페이스로 분리 저장한다(codex 델타): transition과 cancel이 같은
   * (taskId, key) 평면을 공유하면 한 op의 키로 다른 op의 캐시 결과를 재생할 수 있다
   * (예: cancel 키 재사용 transition이 CancelOk를 TransitionOk로 오반환).
   */
  private idempotencyHit(
    taskId: string,
    key: string | undefined,
    op: 'transition' | 'cancel',
  ): TransitionOk | CancelOk | undefined {
    if (!key) return undefined;
    return this.idempotency.get(taskId)?.get(`${op}:${key}`);
  }

  private idempotencyRecord(
    taskId: string,
    key: string | undefined,
    op: 'transition' | 'cancel',
    result: TransitionOk | CancelOk,
  ): void {
    if (!key) return;
    let stream = this.idempotency.get(taskId);
    if (!stream) {
      stream = new Map();
      this.idempotency.set(taskId, stream);
    }
    stream.set(`${op}:${key}`, result);
    // LRU: Map은 삽입 순서를 보존 — cap 초과 시 가장 오래된 키부터 축출.
    while (stream.size > IDEMPOTENCY_CAP) {
      const oldest = stream.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      stream.delete(oldest);
    }
  }

  /**
   * per-task 직렬화. prev 체인 뒤에 fn을 잇고, 다음 대기자가 prev 실패로 거부되지
   * 않도록 저장 체인은 에러를 삼킨다(ChannelService.withChannelLock 동형). 테일에서
   * 정착 시 항목을 정리해 locks 맵을 바운드한다.
   */
  private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(taskId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const chain = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(taskId, chain);
    void chain.then(() => {
      if (this.locks.get(taskId) === chain) this.locks.delete(taskId);
    });
    return run;
  }
}

/**
 * A task this PC sent that ended on the other PC: completed here, or a fan-out
 * report held here. A follow-up of ours on it may have the task followed again
 * there (outbound.ts sends the request on the same rule).
 */
export function endedThere(task: Task): boolean {
  const m = remoteMarkerOf(task);
  return m?.direction === 'outbound' && (task.status.state === 'completed' || (m.fanout === true && m.reported !== undefined));
}

/**
 * The one rule for following a task again, on the PC that sent it: our reply asks for it (`reopen`), is counted
 * for it (`followUpsOpen`), and the peer's `working` is taken for it, only while this holds. The task ended there,
 * it is not a company task (its seat's working slots are that PC's to give), and both builds take `reopen.1`.
 */
export function followsAgain(task: Task, peerReopens: boolean): boolean {
  return peerReopens && endedThere(task) && !isCompanyTask(task.history);
}

/** A task another PC holds a side of. */
function sharedWithAnotherPc(task: Task): boolean {
  return isRemoteTaskId(task.id) || isRemoteWorkspaceId(task.metadata.from.workspaceId) || isRemoteWorkspaceId(task.metadata.to.workspaceId);
}

/** The cross-host marker on a task, or undefined (only a well-formed v1 marker counts). */
function remoteMarkerOf(task: Task | undefined): A2aRemoteTaskState | undefined {
  const m = task?.metadata.remote as A2aRemoteTaskState | undefined;
  return m && typeof m === 'object' && m.v === 1 && typeof m.linkId === 'string' ? m : undefined;
}

/** Owe the local pane one delivery for a reply/state the peer sent (idempotent). */
/** How long a task that ended stays in memory: a failed or canceled remote one, or one with a follow-up still open, 24 h; any other 30 min. */
function keepEndedMs(task: Task): number {
  const remote = remoteMarkerOf(task);
  // A follow-up of ours still waiting for the other PC to follow the task again keeps it as long: that PC's
  // `working` may come once the follow-up reaches it, and must find the task here.
  const waits = (remote?.followUpsOpen ?? 0) > 0;
  return remote && (task.status.state === 'failed' || task.status.state === 'canceled' || waits) ? GC_REMOTE_ENDED_MAX_AGE_MS : GC_MAX_AGE_MS;
}

function addInboxItem(task: Task, messageId: string, kind: A2aRemoteInboxItem['kind'], state?: TaskState, reported = false, at?: string): void {
  const marker = remoteMarkerOf(task);
  if (!marker) return;
  const inbox = marker.inbox ?? (marker.inbox = []);
  if (!inbox.some((i) => i.messageId === messageId)) {
    inbox.push({ messageId, kind, ...(at ? { at } : {}), ...(state ? { state } : {}), ...(reported ? { reported: true as const } : {}), delivered: false });
  }
}

/** The text parts of a history's first message, joined — the "body" a remote id dedupes on. */
/**
 * What makes two copies of a message "the same body": its text, and the
 * hashes of the images it carries (a remote message's file parts), so one
 * id resent with other images is a conflict, not a duplicate.
 */
function firstMessageText(history: Message[]): string {
  const first = history[0];
  if (!first || !Array.isArray(first.parts)) return '';
  const text = first.parts
    .map((p) => (p && p.kind === 'text' && typeof p.text === 'string' ? p.text : ''))
    .join('');
  const images = first.parts
    .map((p) => (p && p.kind === 'file' && typeof p.metadata?.['sha256'] === 'string' ? p.metadata['sha256'] : ''))
    .filter((h) => h)
    .sort();
  return images.length > 0 ? `${text}\0images:${images.join(',')}` : text;
}

/** delivered < read: a receipt only ever moves forward. */
function receiptRank(r: A2aRemoteReceipt | undefined): number {
  return r === 'read' ? 2 : r === 'delivered' ? 1 : 0;
}

/**
 * Apply one `company.mark` to a hold marker, live and on replay alike. A drop
 * of a blocker no longer waited on changes nothing, and `releasedAt` is set
 * once, by the drop that empties `waitingOn`.
 */
function applyCompanyMark(marker: CompanyHoldMarker, c: A2aCompanyMarkPayload): void {
  if (typeof c.drop === 'string') {
    const dropped = c.drop;
    if (!marker.waitingOn.includes(dropped)) return;
    marker.waitingOn = marker.waitingOn.filter((id) => id !== dropped);
    // A blocker that failed, was reopened and then completed no longer explains the hold.
    const ended = (marker.blockerEnded ?? []).filter((e) => e.id !== dropped);
    if (ended.length > 0) marker.blockerEnded = ended;
    else delete marker.blockerEnded;
    if (marker.waitingOn.length === 0 && !marker.releasedAt) marker.releasedAt = c.timestamp;
    return;
  }
  if (c.blockerEnded) {
    // A note written before `at` was kept reads without it.
    const { id, state, at } = c.blockerEnded;
    if (!marker.waitingOn.includes(id) || (state !== 'failed' && state !== 'canceled')) return;
    marker.blockerEnded = [...(marker.blockerEnded ?? []).filter((e) => e.id !== id), { id, state, ...(typeof at === 'string' ? { at } : {}) }];
    return;
  }
  if (c.attempted !== undefined) {
    if (c.attempted) marker.attempted = true;
    else delete marker.attempted;
    return;
  }
  if (c.delivered === true) {
    marker.delivered = true;
    delete marker.attempted;
    delete marker.held;
    if (c.ptyId) marker.ptyId = c.ptyId;
    return;
  }
  if (isCompanyHoldReason(c.held)) {
    marker.held = c.held;
    delete marker.attempted;
  }
}
