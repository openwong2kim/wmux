import { neutralName, TYPED_TITLE_MAX } from '../../shared/typedLineName';
import { botTabsOf } from './useBotPages';
import { pluginAgentSnapshot, pluginAllAgentSnapshot } from '../plugins/pluginAgentSnapshot';
import { activatePaneTarget } from './useNotificationListener';
import { isPhoneWorkspaceId, PHONE_WORKSPACE_REQUEST_LIMIT } from '../../shared/phoneWorkspaceRequests';
import { useEffect } from 'react';
import { useStore } from '../stores';
import { resolvePaneShell, resolveStartupCwd, shellDisplayName, withDefaultShell, withRoleBinding, withWorkspaceProfile } from '../utils/ptyCreateOptions';
import { withPaneShell, withPaneShellThen } from '../utils/paneShell';
import type { Pane, PaneLeaf, Surface, Workspace } from '../../shared/types';
import { computePaneAutoName, paneDisplayName, paneNameFields } from '../utils/paneNaming';
import { a2aPartyName } from '../utils/a2aPartyName';
import { resolvePaneName } from '../utils/paneNameResolver';
import { runAppAction } from '../appActions/runAppAction';
import { paneForegroundProgram, surfaceForegroundProgram } from '../utils/surfaceProgram';
import { originFromCaller } from '../utils/fanoutProvenance';
import { sanitizeFanoutOrigin } from '../../shared/fanoutOrigin';
import { validateMessage } from '../../shared/types';
import type { Message, Part, TaskState, Artifact, AgentSkill, Task, CompletionEvidence } from '../../shared/types';
import { normalizeCompletionEvidenceWire, isVerifiedItem } from '../../shared/completionEvidence';
import type { PaneSearchResult, PaneSearchResponse } from '../../shared/types';
import { generateId } from '../../shared/types';
import { isShadowWorkspaceId } from '../../shared/pcRail';
import { isTaskEnded, isVerifiedTaskSender } from '../../shared/a2aReopen';
import { applyTaskQueryView } from '../../shared/a2aTaskQueryView';
import { getLeafPanes, getWorkspaceLeafPanes, getWorkspacePtyIds, getWorkspaceRemoteSessions } from '../../shared/paneUtils';
import { findStashedEntry, paneStashedError, stashedPaneLiveness } from '../../shared/paneStash';
import { applyRoleAgent, KNOWN_AGENT_STEMS, launchRefusesPositionalPrompt, normalizeRoleBinding, sanitizeOrchRole, type RoleBinding } from '../../shared/orchestratorRole';
import type { CustomAgent } from '../../shared/customAgents';
import {
  FANOUT_EXTRA_AGENT_STEMS,
  applyFanoutAgentFlags,
  commandLauncherStem,
  approvedRoleBindings,
  describeFanoutRole,
  fanoutAgentSpec,
  fanoutChoiceBinding,
  fanoutLaunchCustomAgents,
  fanoutTaskRoleBinding,
  unresolvedCustomAgent,
  validateFanoutAgentChoice,
  type FanoutAgentChoice,
} from '../../shared/fanoutPreset';
import {
  applyWorkerPermissionFlags,
  isFanoutWorkerPermissionMode,
  reattachModelEnvMarker,
  splitModelEnvMarker,
  workerModeRefusal,
} from '../../shared/workerLaunch';
import { t } from '../i18n';
import { parseRemoteSpawnedBy, remoteSpawnToastMessage } from '../utils/remoteSpawnedBy';
import { formatA2aMessage, formatA2aBroadcast, type A2aFormatOptions } from '../utils/a2aFormat';
import type { A2aPriority } from '../utils/a2aFormat';
import { findPendingExecuteRequest, requestExecuteApproval, requestFanOutApproval, requestTaskApproval } from '../utils/executeApprovalGate';
import { openUrlInBrowserPane } from '../utils/browserPaneActions';
import { moveRefusalText, resolveMoveContext } from '../utils/moveSurface';
import { surfaceStrip, type MoveTarget, type SurfaceStrip } from '../stores/slices/moveSurfaceRefusal';
import type { DropEdge } from '../components/Pane/paneDrag';
import { en } from '../i18n/locales/en';
import {
  closeBrowserTabInWorkspace,
  closeBrowserTabsOfPartition,
  isBotTabOutOfReach,
  decideBrowserClose,
  handleBrowserTabsRpc,
} from '../utils/browserTabs';
import { botOfBrowserPartition } from '../../shared/botBrowser';
import { terminalRegistry, hydrateTerminalForRead } from './useTerminal';
import { ensurePtyStarted, ensureSurfacePty } from './surfacePtyCreate';
import { isPaneDeferred, isSurfaceDeferred } from '../stores/selectors/surfaceShown';
import { readPtyBufferLines, readPtyBufferTail, rowsBelowCursor, DEFAULT_READ_TAIL_LINES } from '../utils/terminalTail';
import { terminalReadCoverage } from '../../shared/terminalReadCoverage';
import {
  searchInBuffer,
  normalizeSearchTailLines,
  SEARCH_TAIL_MAX,
  type SearchableBuffer,
} from '../utils/searchEngine';
import { gatedSubmitToPty, submitBracketedPasteToPty } from '../utils/ptyMessageDelivery';
import { isTerminalDirty, isTerminalRetained } from '../terminal/terminalOutputScheduler';
import { NO_BACKGROUND_SERVICE_DETAIL, parseGatedSubmitProof, type GatedSubmitProof, type GatedSubmitRefusal, type GatedSubmitResult } from '../../shared/ptyMessageDelivery';
import type { FreshContextReply } from '../../shared/freshContext';
import { paneAddressOfPty, paneHasOtherOpenA2aTask } from './a2aFreshContext';
import { publishA2aTask } from '../events/publisher';
import { isReceiverPaneGone } from '../../shared/a2aOrphanedTask';
import { isRemoteTaskId, type A2aRemoteTaskMarkerV1 } from '../../shared/a2aRemote';
import {
  A2A_REMOTE_NOTIFY_METHOD,
  deliveredImageParts,
  deliveredImagesOf,
  heldNoticeText,
  imagesNudgeSuffix,
  isRemoteWorkspaceId,
  localSideOf,
  parseDeliveredImages,
  remoteWorkspaceId,
  quoteWmuxLines,
  sanitizeRemoteMessage,
  sanitizeRemoteText,
  withImageFooter,
  type A2aDeliveredImage,
  type A2aRemoteDeliveryResult,
  type A2aRemoteHeldReason,
  type A2aRemoteTaskState,
} from '../../shared/a2aRemoteDelivery';
import { imagePathForPane } from '../../shared/imagePaste';
import { resolvePaneAddress, decideRemoteAnchor, remoteEndPointer, activePaneTerminalPty, activePaneTerminalUnstarted, resolveUnaddressedDelivery, paneHasDetectedAgent, describeAmbiguousDelivery, wsMetadataMayStandIn, NO_AGENT_PANE_HINT, NO_TARGET_PTY_HINT, decideSameWsSend, decideReplyDelivery, REPLY_SUPPRESS_HINTS, submitReceiptFields, countRoundTrips, maxSideMessages, REPLY_ROUND_CAP, isTerminalPtyInLeaves, resolveSelfPaneIdentity, resolveSenderPaneAddress, resolvePaneRole, findLeafPanes, detectedAgentTuiSlug, type PaneAddress } from './a2aAddressing';
import { resolveWorkspaceTarget } from './workspaceTargeting';
import { destroyRemoteSessions, destroySurfaceRemoteSession, destroyWorkspaceRemoteSessions } from '../utils/remoteSessionTeardown';
import { remoteAgentKey } from '../../shared/remoteHosts';
import { collectPaneTreeRemoteSessions } from '../../shared/paneUtils';
import { COMPANY_RENDERER_METHOD, companyBriefOf, decideCompanySend, companyCancelRefusal, companyDoneRefusal, companySeatOf, isCompanyTask } from '../../shared/company';
import {
  COMPANY_HOLD_KEY,
  COMPANY_HOLD_REASON_TEXT,
  companyBlockerEndedLine,
  companyHoldOf,
  isCompanyHoldReason,
  type CompanyBlockerEnd,
  type CompanyHoldReason,
} from '../../shared/companyHold';
import { findActivePtyId, buildWorkspaceListEntries } from './workspaceMirrorSnapshot';
import { buildPhoneSidebarSnapshot } from './phoneSidebarSnapshot';
import type { MoaPendingDecision } from '../../shared/moa';
import type { WorkLink } from '../../shared/workLink';
import { createSidebarDropLog } from '../../shared/phoneFleetSidebar';
import { buildFleetTriage, fleetTriageScopeError } from '../utils/fleetTriage';
import { ownerFleetState } from '../components/Sidebar/botTasks';

/** The longest startup command surface.new accepts. */
export const SURFACE_NEW_COMMAND_MAX = 4096;

/** surface.new's optional `initialCommand`: undefined when absent, the
 *  command when it is a non-empty string within SURFACE_NEW_COMMAND_MAX,
 *  null (refused) otherwise. Pure. */
export function surfaceNewInitialCommand(raw: unknown): string | undefined | null {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > SURFACE_NEW_COMMAND_MAX) return null;
  return raw;
}
import { workspaceCloseRefusal } from '../components/Moa/moaHqGuard';
import { reserveLeaf } from '../utils/reservedLeaves';

// ---------------------------------------------------------------------------
// Cold-park (TASK-9) daemon-backed read fallback
// ---------------------------------------------------------------------------
//
// A cold-parked workspace has no renderer xterm buffer (its terminals were
// unmounted to reclaim RAM), so pane.search and input.readScreen would silently
// skip its panes. These helpers pull the pane's grid from the daemon ring as
// plain-text rows and adapt them so the SAME search engine / read path runs —
// no silent misses (hard AC). Fails soft to null: a legacy daemon, local mode,
// or a gone session degrades to "skip this pane" exactly as before the feature.

/**
 * Render "what each role in this fan-out will actually launch" for the approval
 * dialog, from the operator's own bindings.
 *
 * Every clause here is about not overstating: an unbound role says so rather
 * than implying a default, and a model is only claimed when it will really be
 * injected (`bindingEnforcesModel` — a model with no agent, or an agent whose
 * `--model` grammar wmux has not verified, is stored but never enforced).
 * Saying "codex --model o3" when o3 will not be passed is the exact failure the
 * enforcement predicate exists to prevent elsewhere.
 *
 * Returns [] when no task carries a role. The same lines go into the fan-out
 * audit record, so what was shown and what was logged cannot differ.
 */
function fanOutRoleLines(approved: Record<string, RoleBinding | null>, customAgents: readonly CustomAgent[]): string[] {
  return Object.entries(approved).map(([role, b]) => describeFanoutRole(role, b ?? undefined, customAgents));
}

/** The role lines as the approval dialog shows them; '' when no task has a
 *  role, so the ordinary preview is unchanged. */
function describeFanOutRoles(lines: string[]): string {
  if (lines.length === 0) return '';
  return `\n\nRoles resolve to:\n${lines.map((l) => `  ${l}`).join('\n')}`;
}

interface DaemonTextRow { text: string; wrapped: boolean }
interface ParkedPaneRead { rows: DaemonTextRow[]; bufferType?: 'normal' | 'alternate'; rowsBelowCursor?: number; truncated: boolean }

/** Fetch a parked pane's grid from the daemon as plain-text rows, or null.
 *  `truncated` is true when the daemon dropped oldest rows to fit the RPC frame
 *  budget — the caller propagates it so coverage is reported as incomplete.
 *  `wholeRing`: parse the whole ring, never a tail (a safety gate's read). */
async function fetchParkedPaneRows(ptyId: string, scrollback?: number, opts: { wholeRing?: boolean } = {}): Promise<ParkedPaneRead | null> {
  const api = window.electronAPI?.pty;
  if (!api || typeof api.readText !== 'function') return null; // stale preload
  try {
    const request = { ...(scrollback !== undefined ? { scrollback } : {}), ...(opts.wholeRing ? { tail: false } : {}) };
    const res = await api.readText(ptyId, Object.keys(request).length ? request : undefined);
    return res?.success ? { rows: res.rows, bufferType: res.bufferType, rowsBelowCursor: res.rowsBelowCursor, truncated: res.truncated === true } : null;
  } catch {
    return null;
  }
}

/** Adapt daemon text rows to the SearchableBuffer surface searchInBuffer needs. */
function rowsToSearchableBuffer(rows: DaemonTextRow[]): SearchableBuffer {
  return {
    length: rows.length,
    getLine(idx: number) {
      const row = rows[idx];
      if (!row) return undefined;
      return {
        isWrapped: row.wrapped,
        translateToString: () => row.text,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Pane tree utilities
// ---------------------------------------------------------------------------

// `findActivePtyId` / `collectOwnedPtyIds` were lifted to
// ./workspaceMirrorSnapshot so the WorkspaceMirror push payload (which mirrors
// the `workspace.list` reply) shares one source of truth for them. Imported
// above; the workspace.list handler and line-492 pty sweep use them unchanged.

function findPaneById(root: Pane, id: string): Pane | null {
  if (root.id === id) return root;
  if (root.type === 'branch') {
    for (const child of root.children) {
      const found = findPaneById(child, id);
      if (found) return found;
    }
  }
  return null;
}

/** Find which leaf pane contains the given surfaceId. */
function findLeafBySurfaceId(root: Pane, surfaceId: string): PaneLeaf | null {
  const leaves = findLeafPanes(root);
  return leaves.find((l) => l.surfaces.some((s) => s.id === surfaceId)) ?? null;
}

/**
 * Find the workspace whose pane tree contains `paneId` (paneIds are globally
 * unique). Used by the address-resolution focus handlers — the counterpart to
 * the all-ws scan in `pane.close` — so an external caller can focus a pane in
 * its own background workspace by id alone. Returns the first owner or null.
 */
function findOwningWorkspace(workspaces: Workspace[], paneId: string): Workspace | null {
  for (const ws of workspaces) {
    if (findPaneById(ws.rootPane, paneId)) return ws;
  }
  return null;
}

/**
 * #977 — resolve a pane across everything a workspace OWNS, reporting whether
 * it is stashed.
 *
 * The split matters because the two answers drive different behavior. An
 * ADDRESS operation (write, read, close, deliver) works on a stashed pane: the
 * PTY is alive in the daemon and stdin does not need coordinates. A POSITION
 * operation (focus, split, resize, swap, add a tab) does not: there is no slot
 * to act on, and it gets a PANE_STASHED refusal that names pane.unstash.
 */
function findOwnedPane(
  workspaces: Workspace[],
  paneId: string,
): { ws: Workspace; leaf: PaneLeaf; stashed: boolean } | null {
  for (const ws of workspaces) {
    const visible = findPaneById(ws.rootPane, paneId);
    if (visible && visible.type === 'leaf') return { ws, leaf: visible, stashed: false };
    const entry = findStashedEntry(ws.stashedPanes, paneId);
    if (entry) return { ws, leaf: entry.pane, stashed: true };
  }
  return null;
}

/**
 * The confinement workspace id MAIN stamps onto a request — never read from the
 * wire, so a caller cannot widen its own blast radius by supplying one. Absent
 * for every ordinary caller, which is why the confinement checks are all
 * `confine && …`.
 *
 * Two writers, both server-derived: a VALIDATED commander per-spawn token
 * (BYOB P4) and the workspace the iframe plugin host derived for a hosted
 * caller (#922 PR2). The checks below cannot tell them apart and do not need
 * to — which is also why their refusals say "the calling workspace" rather
 * than naming the commander, whose vocabulary means nothing to a plugin.
 */
function readConfineWorkspaceId(params: Record<string, unknown>): string | null {
  return typeof params.confineWorkspaceId === 'string' && params.confineWorkspaceId.length > 0
    ? params.confineWorkspaceId
    : null;
}

/**
 * Find the workspace + leaf owning `surfaceId` (surfaceIds are globally unique).
 * The surface counterpart to findOwningWorkspace, mirroring `surface.close`'s
 * all-ws scan. Returns `{ ws, leaf }` for the first owner or null.
 */
function findOwningWorkspaceBySurface(
  workspaces: Workspace[],
  surfaceId: string,
): { ws: Workspace; leaf: PaneLeaf } | null {
  for (const ws of workspaces) {
    const leaf = findLeafBySurfaceId(ws.rootPane, surfaceId);
    if (leaf) return { ws, leaf };
  }
  return null;
}

/** Surface counterpart of {@link findOwnedPane} — visible tree plus stash. */
function findOwnedSurface(
  workspaces: Workspace[],
  surfaceId: string,
): { ws: Workspace; leaf: PaneLeaf; stashed: boolean } | null {
  for (const ws of workspaces) {
    const visible = findLeafBySurfaceId(ws.rootPane, surfaceId);
    if (visible) return { ws, leaf: visible, stashed: false };
    for (const entry of ws.stashedPanes ?? []) {
      const pane = entry?.pane;
      if (pane && pane.type === 'leaf' && pane.surfaces.some((s) => s.id === surfaceId)) {
        return { ws, leaf: pane, stashed: true };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// PTY submit helper — paste structured inter-agent messages through bracketed
// paste before submitting, so receiver-controlled shells/readline prompts treat
// the envelope as pasted data instead of executing embedded line breaks as
// individual keystrokes.
// ---------------------------------------------------------------------------

// #1337 — the gap before Enter, and whether that Enter may be reported as a
// real submit, both depend on WHICH AGENT owns the pty being written to. Read
// it from the per-ptyId surfaceAgent map at write time rather than taking it
// from the caller: the caller's liveness metadata can fall back to
// workspace-level `metadata.agentName`, which in a multi-agent workspace names
// a different pane than the one `activePaneTerminalPty` resolved. A receipt
// about the wrong pane is the same false receipt this is fixing.
function ptyAgent(ptyId: string): { name?: string; status?: string } {
  const a = useStore.getState().surfaceAgent[ptyId];
  return a ? { name: a.name, status: a.status } : {};
}

function submitToPty(ptyId: string, text: string): void {
  submitBracketedPasteToPty(ptyId, text, { agent: ptyAgent(ptyId).name });
}

// ---------------------------------------------------------------------------
// Approval gate for A2A deliveries. Every A2A write is a paste plus Enter, and
// an Enter into a pane that shows an approval selects its highlighted option.
// `terminal_send` refuses that for any caller but the operator
// (input.rpc.ts `assertNotTypingAtAnApproval`). A non-operator delivery is
// therefore handed to main, which pastes and submits it behind the same guard
// and checks again right before the Enter. Only a delivery main stamped
// `operatorOrigin` at the router (the human's own surface) is written here.
// ---------------------------------------------------------------------------

/** Whether an A2A delivery skips the approval gate: main-stamped operator
 *  origin only, and not when the send asks for the gated delivery (the Git
 *  page's hand-off, which also waits for the person to stop typing). */
/** The shape of a task id main may preset (generateId('task')). */
const PRESET_TASK_ID_RE = /^task-[0-9a-f-]{36}$/;

function a2aOperatorOrigin(params: RpcParams): boolean {
  return params.operatorOrigin === true && params.gatedDelivery !== true;
}

/**
 * The outcome of one A2A pane write: the pty written to, or null — with the
 * gate's refusal when it withheld the write (null alone: no pty to write to).
 */
export interface A2aPtyWrite {
  ptyId: string | null;
  refused?: GatedSubmitRefusal;
  /** What a new-task delivery's fresh-context step did (#1680). Absent for
   *  every other delivery, and when the pane's role does not ask for one. */
  freshContext?: FreshContextReply;
  /** A remote task's delivery: what main submitted to `ptyId`, when it could tell. */
  submit?: GatedSubmitProof;
}

/**
 * A NEW task's delivery (#1680): main may give the pane a fresh conversation
 * first, when its role asks for one. Only the new-task branch of a2a.task.send
 * passes this — a reply, a status update or a broadcast never does.
 */
interface NewTaskDelivery {
  taskId: string;
  /** Hold the paste while the person is typing in the pane (gatedDelivery sends). */
  waitQuiet?: boolean;
  /** With waitQuiet: the agent the sender saw in the pane; main refuses if it changed. */
  expectAgent?: string;
  /** With waitQuiet: main's deadline for the whole delivery (epoch ms). */
  deadlineAt?: number;
  /** With waitQuiet: main's own check for this delivery (GatedSubmitOptions.guardKey). */
  guardKey?: string;
  /** The key main gave this task's send (GatedSubmitOptions.senderSendKey). */
  senderKey?: string;
}

/** The fields a new-task delivery's receipt carries about the fresh-context
 *  step. `not_bound` is left out: a role that never asked has nothing to say. */
function freshContextOf(result: GatedSubmitResult): FreshContextReply | undefined {
  if (!result.ok || !result.freshContext || result.freshContext === 'not_bound') return undefined;
  return {
    freshContext: result.freshContext,
    ...(result.freshContextCommand ? { freshContextCommand: result.freshContextCommand } : {}),
    ...(result.freshContextSignal ? { freshContextSignal: result.freshContextSignal } : {}),
    ...(result.freshContextReason ? { freshContextReason: result.freshContextReason } : {}),
  };
}

/** The single A2A write path in this file. */
async function deliverA2aText(
  ptyId: string,
  text: string,
  operator: boolean,
  newTask?: NewTaskDelivery,
  // A reply's task, so main can read who sent it (a new task names the key
  // main gave its send instead).
  replyTaskId?: string,
  // The task the text is about, when it is neither (a remote reply's).
  pointerTaskId?: string,
  // No agent shown in the pane: main gets no agent name to expect.
  agentUnknown = false,
): Promise<A2aPtyWrite> {
  // The operator's own deliveries are excluded from fresh context in v1.
  if (operator) {
    submitToPty(ptyId, text);
    return { ptyId };
  }
  const s = useStore.getState();
  const keep =
    newTask && paneHasOtherOpenA2aTask(Object.values(s.a2aTasks), s.workspaces, ptyId, newTask.taskId)
      ? ({ keepContext: 'open_a2a_task' } as const)
      : {};
  // Main also asks the daemon's task store (this list is not reloaded after a
  // restart), keyed by where the pane sits; a pane it cannot place is kept.
  const pane = newTask ? paneAddressOfPty(s.workspaces, ptyId) : undefined;
  const aboutTask = pointerTaskId ?? newTask?.taskId ?? replyTaskId;
  const result = await gatedSubmitToPty(ptyId, text, {
    agent: agentUnknown ? undefined : ptyAgent(ptyId).name,
    ...(aboutTask ? { pointerTaskId: aboutTask } : {}),
    ...(newTask?.senderKey ? { senderSendKey: newTask.senderKey } : {}),
    ...(!newTask && replyTaskId ? { senderTaskIds: [replyTaskId] } : {}),
    ...(newTask ? { newTask: true, taskId: newTask.taskId, ...keep, ...(pane ? { pane } : {}) } : {}),
    ...(newTask?.waitQuiet ? { waitQuiet: true } : {}),
    ...(newTask?.waitQuiet && newTask.expectAgent && !agentUnknown ? { expectAgent: newTask.expectAgent } : {}),
    ...(newTask?.waitQuiet && newTask.deadlineAt !== undefined ? { deadlineAt: newTask.deadlineAt } : {}),
    ...(newTask?.waitQuiet && newTask.guardKey ? { guardKey: newTask.guardKey } : {}),
    // A remote task's delivery: main says what it submitted, for the daemon's record.
    ...(aboutTask && isRemoteTaskId(aboutTask) ? { submitProof: true } : {}),
  });
  if (!result.ok) return { ptyId: null, refused: result };
  const fresh = freshContextOf(result);
  const proof = parseGatedSubmitProof(result.submit);
  const submit = proof?.ptyId === ptyId ? { submit: proof } : {};
  return fresh ? { ptyId, freshContext: fresh, ...submit } : { ptyId, ...submit };
}

/** Sender-facing hints for a delivery the gate withheld, by reason. */
const DELIVERY_REFUSED_HINTS: Record<GatedSubmitRefusal['reason'], string> = {
  guard_refused:
    "wmux's own check for this delivery refused it right before the paste or the Enter, so nothing was " +
    'submitted. The task is stored; the receiver can find it with a2a_task_query.',
  approval_pending:
    'The target pane is waiting on an approval, so the message was not submitted there: an Enter would ' +
    'answer the prompt. The task is stored; the receiver can find it with a2a_task_query. Send again once ' +
    'the approval has been answered.',
  input_mode:
    "The target agent's input box is not a plain prompt right now (for example a shell mode, a dialog or a " +
    'draft in it), or wmux could not confirm it is one, so nothing was typed there. The task is stored; an ' +
    'agent there can read it with a2a_task_query. Send again once its input box is back to a plain prompt.',
  gate_unavailable:
    'wmux could not check the target pane for an approval (its screen or the gate was unavailable), so ' +
    'the message was not submitted. The task is stored; the receiver can find it with a2a_task_query. ' +
    'Retry in a few seconds.',
  write_failed:
    'The write to the target pane failed (it may have just closed). The task is stored; the receiver can ' +
    'find it with a2a_task_query.',
  fresh_context_timeout:
    "The target pane's role starts each task in a fresh conversation. wmux typed the agent's fresh-context " +
    'command but could not confirm it finished (it did not finish in time, or other input reached the pane), ' +
    'so the message was NOT pasted, and the pane may hold the command or already be cleared. The task is ' +
    'stored; the receiver can find it with a2a_task_query. Read the pane before sending again.',
  fresh_context_busy:
    'Another delivery was still being written to the target pane, so nothing was written to it. The task is ' +
    'stored; the receiver can find it with a2a_task_query. Send again in a few seconds.',
  usage_limited:
    "The target pane hit its provider's usage limit and is held until the limit resets, so nothing was " +
    'written to it. The task is stored; the receiver can find it with a2a_task_query. Send again after the ' +
    'reset (the detail names the reset time when it is known).',
  user_typing:
    'Someone was typing in the target pane (or left a draft in its composer), so nothing was submitted there. ' +
    'The task is stored; the receiver can find it with a2a_task_query. Send again once the pane is idle.',
  agent_changed:
    'The agent this was sent to left the target pane or was replaced before the message could be submitted, ' +
    'so nothing was submitted there. The task is stored. Pick the pane again and resend.',
  agent_unverified:
    'No agent is running in the target pane, or wmux could not confirm one, so nothing was typed there: it ' +
    'waits for an agent in the pane. The task is stored; an agent there can read it with a2a_task_query. Send ' +
    'again once an agent runs in that pane.',
  deadline:
    'The delivery waited too long (someone kept typing, or the pane was busy) and gave up without submitting. ' +
    'The task is stored. Send again once the pane is idle.',
};

/** A refused delivery main kept to type later (input.rpc pendingDeliveries). */
const STORED_FOR_LATER_HINT =
  'The target pane could not take the message now, so it was not typed. wmux keeps it and types it once the ' +
  "pane can take it: it tries again when the pane's agent ends a turn and once a minute (a pane held by a usage " +
  'limit waits for the limit to reset). The receiver can read it now with a2a_task_query. The kept copy is ' +
  "dropped, with no word back, after 24 hours, when the task ends, when the pane closes or its agent changes, " +
  'or when more messages wait than it keeps (4 per task and 8 per pane, 64 in all). It survives an app restart, ' +
  "but not a restart of wmux's background service (a reboot, or an update that replaces the service), nor a " +
  'restart when wmux cannot identify the agent in the target pane. Do not just send it ' +
  'again: check the task with a2a_task_query first.';

/** A refused delivery whose text is still in the target's composer (#2993). */
const PASTED_NOT_SUBMITTED_HINT =
  'The message was pasted into the target pane but not submitted, and it is still in its prompt. Do not ' +
  'send it again (it would be pasted twice): someone at that pane presses Enter, or reads the pane first. ' +
  'The task is stored; the receiver can find it with a2a_task_query.';

/** The `delivery` receipt for a refused write. */
function refusedDelivery(mode: string, refused: GatedSubmitRefusal): Record<string, unknown> {
  return {
    stored: true,
    notified: false,
    mode,
    reason: refused.reason,
    // Stored: main types it later. No background service: a retry in a few
    // seconds would not help.
    hint: refused.stored
      ? STORED_FOR_LATER_HINT
      : refused.detail.endsWith(NO_BACKGROUND_SERVICE_DETAIL)
      ? `This PC's wmux is running without its background service; deliveries wait until it is running. The task is stored; the receiver can find it with a2a_task_query.`
      : DELIVERY_REFUSED_HINTS[refused.reason],
    detail: refused.detail,
    ...(refused.stored ? { storedForLater: true } : {}),
    ...(refused.pasted ? (refused.cleared ? { pastedCleared: true } : { pastedNotSubmitted: true, hint: PASTED_NOT_SUBMITTED_HINT }) : {}),
  };
}

const BROADCAST_WITHHELD_HINT =
  'Some agent panes were not written to (see `withheld`): an approval was in front of them, or the gate ' +
  'could not check them. Broadcast again once those approvals have been answered.';

// Whether an A2A envelope bound for `ptyId` may keep its body's real newlines:
// only when the pane runs a detected, still-live agent TUI. A shell (or an
// unknown pane) keeps the `␤` fold. Read at write time for the same reason as
// ptyAgent.
function a2aFormatOptionsFor(ptyId: string): A2aFormatOptions {
  const s = useStore.getState();
  return {
    multiline: !!detectedAgentTuiSlug(ptyId, s.surfaceAgent, {
      agentAlive: s.agentAliveByPtyId,
      commandRunning: s.commandRunningByPtyId,
    }),
  };
}

// ---------------------------------------------------------------------------
// RPC method handler type
// ---------------------------------------------------------------------------

type RpcParams = Record<string, unknown>;
type RpcResult = unknown;

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/** One notice per burst: a fan-out of N agy tasks hits this N times. */
const AGY_TRUST_NOTE_INTERVAL_MS = 60_000;
let lastAgyTrustNoteAt = 0;

function noteAgyTrustScreen(now: number = Date.now()): void {
  if (now - lastAgyTrustNoteAt < AGY_TRUST_NOTE_INTERVAL_MS) return;
  lastAgyTrustNoteAt = now;
  useStore.getState().pushToast({ level: 'warn', message: t('fanout.agyTrustScreenNote'), durationMs: 15_000 });
}

export function useRpcBridge(): void {
  useEffect(() => {
    // ── RPC command listener ─────────────────────────────────────────────────
    const cleanupRpc = window.electronAPI.rpc.onCommand(
      async (requestId: string, method: string, params: RpcParams) => {
        let result: RpcResult;
        try {
          result = await handleRpcMethod(method, params);
        } catch (err) {
          result = { error: err instanceof Error ? err.message : String(err) };
        }
        window.electronAPI.rpc.respond(requestId, result);
      },
    );

    // ── In-renderer entry point for searchSlice ─────────────────────────────
    // The search engine reads from xterm.js Terminal instances which only
    // exist in the renderer. Exposing a thin global lets the zustand slice
    // invoke `pane.search` directly without a useless renderer→main→renderer
    // IPC round trip.
    (window as unknown as { __wmuxRunPaneSearch: (q: string, r: boolean) => Promise<RpcResult> })
      .__wmuxRunPaneSearch = (query: string, regex: boolean) =>
        // The HUMAN search bar must cover the user's whole configured
        // scrollback, not the agent-facing 5,000-line tail default — without
        // this the UI silently skipped the older half of a default 10k
        // scrollback (3-way review: Claude P1). normalizeSearchTailLines
        // still clamps to the 20k scan cap downstream (pre-existing bound).
        // SEARCH_TAIL_MAX, not `scrollbackLines`: xterm's `buffer.length`
        // counts the VIEWPORT on top of the scrollback, so a full buffer is
        // `scrollbackLines + rows` and a window of exactly `scrollbackLines`
        // would clip the oldest screenful (Codex re-review). The cap makes the
        // window cover any buffer the engine will scan at all, which is the
        // pre-tail-bounding behavior this entry point had.
        handleRpcMethod('pane.search', { query, regex, searchTailLines: SEARCH_TAIL_MAX });

    // ── In-renderer entry point for useChannelsEventSubscription ─────────
    // The channel-message subscription hook (see
    // src/renderer/hooks/useChannelsEventSubscription.ts) runs a 1 Hz
    // events.poll loop — mirroring PluginFrame's forwardEvents cadence —
    // and dispatches results into channelsSlice.appendMessageFromEvent. It
    // needs to reach events.poll without the slice having to know about
    // the IPC layer, so we expose a thin global here. The bridge calls
    // `electronAPI.rpc.invoke('events.poll', params)` which routes
    // through main into the live pipe RpcRouter → the daemon-side
    // `events.poll` handler registered in `src/main/pipe/handlers/events.rpc.ts`.
    // The hook injects the human's reserved workspace (HUMAN_WORKSPACE_ID)
    // as the per-recipient scoping key (see plan U3); the daemon's
    // per-workspace filter at events.rpc.ts:115-124 admits the renderer's
    // own workspace's events on that basis.
    (window as unknown as {
      __wmuxEventsPoll: (params: {
        cursor: number;
        types: string[];
        max?: number;
        workspaceId: string;
      }) => Promise<RpcResult>;
    }).__wmuxEventsPoll = (params) =>
      window.electronAPI.rpc.invoke('events.poll', params) as Promise<RpcResult>;

    // ── In-renderer entry point for channelsSlice *Daemon thunks ─────────
    // The renderer's channel reads round-trip through the pipe RpcRouter;
    // its create/post/join/leave/archive actions ride `mutateLocal`. Parallel to
    // `__wmuxEventsPoll` — same `electronAPI.rpc.invoke` plumbing — but
    // exposed as an object with a `rpc(method, params)` method so the
    // slice can call `a2a.channel.<method>` without concatenating the
    // namespace at every call site (events.poll is a single method, so
    // the function-shaped global is enough; channels has 9 methods, so
    // a per-method wrapper is cleaner).
    (window as unknown as {
      __wmuxChannelsRpc: {
        // Reads only: rpc:invoke dispatches just the methods listed in
        // RENDERER_RPC_METHODS (src/main/ipc/rpcInvoke.ts).
        rpc: (
          method:
            | 'a2a.channel.list'
            | 'a2a.channel.get'
            | 'a2a.channel.getMessages'
            | 'a2a.channel.getMembers',
          params: Record<string, unknown>,
        ) => Promise<RpcResult>;
        // D5 — mutating channel ops from the first-party UI. Routes the
        // renderer-only `channels:mutate-local` IPC (NOT the pipe RpcRouter),
        // which trusts the renderer-supplied verifiedWorkspaceId and forwards
        // to the daemon. Reads stay on `rpc` above.
        mutateLocal: (
          method:
            | 'a2a.channel.create'
            | 'a2a.channel.post'
            | 'a2a.channel.join'
            | 'a2a.channel.leave'
            | 'a2a.channel.archive'
            // operator-join (설계 §2.1/§2.2) — humans-only, 렌더러 전용 mutateLocal
            // 경로로만 도달(파이프 미등록). operatorList는 읽기지만 같은 트랜스포트.
            | 'a2a.channel.operatorJoin'
            | 'a2a.channel.operatorList',
          params: Record<string, unknown>,
        ) => Promise<RpcResult>;
      };
    }).__wmuxChannelsRpc = {
      rpc: (method, params) =>
        window.electronAPI.rpc.invoke(method, params) as Promise<RpcResult>,
      mutateLocal: (method, params) =>
        window.electronAPI.rpc.mutateChannelLocal(method, params) as Promise<RpcResult>,
    };

    // ── In-renderer entry point for workTaskSlice / useMissionsPolling ────
    // Mission (WorkTask) reads for the sidebar "Missions" section + FleetCard
    // mission line. `task.mission.list` is owner-scoped (the daemon returns
    // only tasks whose owner == the passed workspace), so the parent workspace
    // that fanned out queries its own children. Read-only, same `rpc.invoke`
    // plumbing as `__wmuxEventsPoll` — a no-senderPtyId renderer read keeps its
    // caller-supplied verifiedWorkspaceId (process-boundary trust; see the
    // header of src/main/pipe/handlers/a2a.channel.rpc.ts). No mission mutation
    // ever rides this bridge (materialization is FanOutService's internal path).
    // `verifiedWorkspaceIds` is the batched read (#2372, shared/missionListBatch.ts):
    // main's router takes it from the operator alone, which this bridge is.
    (window as unknown as {
      __wmuxMissionRpc: {
        list: (
          params: { verifiedWorkspaceId: string } | { verifiedWorkspaceIds: string[] },
        ) => Promise<RpcResult>;
        close: (params: {
          taskId: string;
          verifiedWorkspaceId: string;
          /** Non-destructive detach close (worktree/branch/PTY untouched, only evidence added to the close record). */
          detach?: boolean;
        }) => Promise<RpcResult>;
      };
    }).__wmuxMissionRpc = {
      list: (params) =>
        window.electronAPI.rpc.invoke('task.mission.list', params) as Promise<RpcResult>,
      // Closing a mission whose workspace was deleted (see workspaceSlice's
      // removeWorkspace) — the daemon's authz gate is owner-or-CEO, so the
      // caller passes the task's own owner workspace.
      //
      // MUST ride `mutateChannelLocal`, not `rpc.invoke`: `task.mission.close`
      // is a MUTATING method on the pipe RpcRouter, which fails closed on any
      // mutating call with no resolvable senderPtyId. A renderer has no PTY, so
      // the invoke path returns NOT_AUTHORIZED every single time (silently —
      // this is a fire-and-forget call). The renderer-only IPC strips and
      // stamps `verifiedWorkspaceId` and is unreachable from the pipe.
      close: (params) =>
        window.electronAPI.rpc.mutateChannelLocal('task.mission.close', params) as Promise<RpcResult>,
    };

    // A2A task garbage collection timer — prune terminal-state tasks every 5 min
    const gcTimer = setInterval(() => {
      useStore.getState().gcTerminalTasks();
    }, 5 * 60 * 1000);

    return () => {
      cleanupRpc();
      clearInterval(gcTimer);
      delete (window as unknown as { __wmuxRunPaneSearch?: unknown }).__wmuxRunPaneSearch;
      delete (window as unknown as { __wmuxEventsPoll?: unknown }).__wmuxEventsPoll;
      delete (window as unknown as { __wmuxChannelsRpc?: unknown }).__wmuxChannelsRpc;
      delete (window as unknown as { __wmuxMissionRpc?: unknown }).__wmuxMissionRpc;
    };
  }, []);
}

// ---------------------------------------------------------------------------
// PTY notification helper — delivers a formatted A2A message to a workspace's
// active terminal. Extracted to avoid duplication across send/reply/update.
// ---------------------------------------------------------------------------

// Resolves to the ptyId actually written to, or null (with `refused` when the
// approval gate withheld the write). A workspace whose active pane
// has no terminal (browser surface, empty) resolves no pty and this is a no-op
// — callers that report a `delivery` outcome MUST use the return value instead
// of assuming success (review 2-MODEL finding: the unconditional
// `notified:true` was the same false receipt this PR set out to remove).
//
// #1337: the ptyId, not a bare boolean, because the receipt has to describe the
// pane that received the bytes — see `ptyAgent`.
// Exported for tests only (a2aFormat.delivery.test.ts).
export async function deliverPtyNotification(
  targetWs: { rootPane: Pane; activePaneId: string; name: string; wsOrdinal?: number; stashedPanes?: Workspace['stashedPanes'] },
  senderName: string,
  // A function builds the body for the pane actually chosen, at write time.
  message: string | ((ptyId: string) => string),
  explicitPtyId?: string,
  operator = false,
  newTask?: NewTaskDelivery,
  replyTaskId?: string,
  // wmux's own line, put before the sender's block and never inside it.
  leadLine?: string,
  pointerTaskId?: string,
): Promise<A2aPtyWrite> {
  // getWorkspaceLeafPanes puts VISIBLE leaves first, so the "first leaf with a
  // live terminal" fallback still prefers something on screen (#977); a stashed
  // pane only catches the message when nothing visible can take it, which beats
  // dropping it.
  const ptyId = explicitPtyId ?? activePaneTerminalPty(getWorkspaceLeafPanes(targetWs), targetWs.activePaneId);
  if (ptyId) {
    const block = formatA2aMessage(senderName, a2aPartyName(targetWs, useStore.getState().paneLabel, useStore.getState().surfaceAgent, ptyId, useStore.getState().a2aTerminalNames), typeof message === 'function' ? message(ptyId) : message, undefined, a2aFormatOptionsFor(ptyId));
    return deliverA2aText(
      ptyId,
      leadLine ? `${leadLine}\n${block}` : block,
      operator,
      newTask,
      replyTaskId,
      pointerTaskId,
    );
  }
  return { ptyId: null };
}

// ---------------------------------------------------------------------------
// PTY nudge helper — pastes a single-line pointer (no body) to the receiver's
// active terminal. Used for the live-TUI-agent silent-default: the receiver
// learns a task arrived (and to run a2a_task_query) without its prompt being
// flooded with the full message body. Same pane-resolution as
// deliverPtyNotification; the text is a one-liner with no embedded newlines so
// it cannot corrupt a multi-line readline state.
// ---------------------------------------------------------------------------

// Resolves like deliverPtyNotification — see there.
async function deliverPtyNudge(
  targetWs: { rootPane: Pane; activePaneId: string; stashedPanes?: Workspace['stashedPanes'] },
  // A function builds the line for the pane actually chosen, at write time.
  nudge: string | ((ptyId: string) => string),
  explicitPtyId?: string,
  operator = false,
  newTask?: NewTaskDelivery,
  replyTaskId?: string,
  pointerTaskId?: string,
  // No agent shown in the pane: main is not told one to expect (a name this
  // window still has may be an ended agent's).
  agentUnknown = false,
): Promise<A2aPtyWrite> {
  // getWorkspaceLeafPanes puts VISIBLE leaves first, so the "first leaf with a
  // live terminal" fallback still prefers something on screen (#977); a stashed
  // pane only catches the message when nothing visible can take it, which beats
  // dropping it.
  const ptyId = explicitPtyId ?? activePaneTerminalPty(getWorkspaceLeafPanes(targetWs), targetWs.activePaneId);
  if (ptyId) return deliverA2aText(ptyId, typeof nudge === 'function' ? nudge(ptyId) : nudge, operator, newTask, replyTaskId, pointerTaskId, agentUnknown);
  return { ptyId: null };
}

// ---------------------------------------------------------------------------
// A2A silent-default for TUI receivers (S-C2 ②). A receiver running a live
// TUI agent gets its input box corrupted by a full bracketed-paste; for those
// we DEFAULT to the EventBus pointer + a one-line nudge instead of the body.
// A receiver whose detected agent is not live keeps the loud full-body paste
// (never regress a peer that never polls); a pane with no detected agent gets
// nothing at all (a2aTargetHasAgent). An explicit params.silent === true still
// fully suppresses (handled at the call sites).
//
// "live TUI agent" = an agentName is present AND agentStatus is one of the
// active states (running / waiting / awaiting_input). 'complete'/'error'/'idle'
// (or absent) are NOT live — those receivers get the loud paste.
// ---------------------------------------------------------------------------

const LIVE_AGENT_STATUSES: ReadonlySet<string> = new Set(['running', 'waiting', 'awaiting_input']);

function isLiveTuiAgent(meta: { agentName?: string; agentStatus?: string } | undefined): boolean {
  if (!meta) return false;
  return !!meta.agentName && meta.agentStatus != null && LIVE_AGENT_STATUSES.has(meta.agentStatus);
}

// Liveness metadata for an A2A delivery decision (nudge vs full paste). When an
// explicit pane/surface was addressed, the decision must reflect THAT pane's
// agent (a workspace can host more than one agent) — read it from the
// per-ptyId surfaceAgent map. Falls back to ws-level metadata when no explicit
// pty was resolved (the active-pane heuristic path).
function deliveryLiveMeta(
  surfaceAgent: Record<string, { name: string; status: string }>,
  explicitPty: string | undefined,
  fallbackMeta: { agentName?: string; agentStatus?: string } | undefined,
): { agentName?: string; agentStatus?: string } | undefined {
  if (!explicitPty) return fallbackMeta;
  const a = surfaceAgent[explicitPty];
  return a ? { agentName: a.name, agentStatus: a.status } : undefined;
}

// #1489 — may an A2A delivery write to `pty` (or, with no pty, the target's
// active pane) at all? Only a pane with a detected agent, or the single visible
// terminal of a workspace whose metadata evidences a live agent (detection not
// landed per pane, remote panes — see wsMetadataMayStandIn). Neither an explicit
// pane_id / pinned task anchor nor `silent:false` overrides this: the `␤` fold
// keeps a body on one line, but that line still runs once a shell gets Enter.
function a2aTargetHasAgent(
  targetWs: Pick<Workspace, 'rootPane' | 'metadata' | 'activePaneId'>,
  pty: string | undefined,
): boolean {
  const s = useStore.getState();
  // #2398 — a terminal that has not started runs no agent: blank, or bound to
  // a suspended session its hidden pane left suspended (no writable pipe).
  // Refused before any per-pane or workspace-metadata evidence, both carried
  // over from before the restart, whether it was addressed or is the active
  // pane an unaddressed delivery lands on.
  const isDeferredPty = (id: string) => !!s.ptyDeferredById?.[id];
  if (pty && isDeferredPty(pty)) return false;
  const visible = findLeafPanes(targetWs.rootPane);
  if (!pty && activePaneTerminalUnstarted(visible, targetWs.activePaneId, isDeferredPty)) return false;
  if (pty && paneHasDetectedAgent(pty, s.surfaceAgent, {
    agentAlive: s.agentAliveByPtyId,
    commandRunning: s.commandRunningByPtyId,
  })) return true;
  return isLiveTuiAgent(targetWs.metadata)
    && wsMetadataMayStandIn(visible)
    && (!pty || isTerminalPtyInLeaves(visible, pty));
}

/**
 * A pane this window shows no agent in, whose terminal is running: an agent
 * started there moments ago may not be named here yet. A local send or reply
 * to it goes to main's delivery gate, which reads the pane now (the daemon's
 * presence check) before anything is written; with no agent there it writes
 * nothing. This window's own maps are not consulted: the command-running and
 * agent-alive maps are refreshed every 15 s and a cached name may outlive its
 * agent, so any of them can be stale exactly when an agent has just started.
 * Never the operator's own path, which skips main's gate.
 */
function a2aTargetMayHoldUnseenAgent(targetWs: Workspace, pty: string | undefined): boolean {
  if (!pty || useStore.getState().ptyDeferredById?.[pty]) return false;
  // Stashed panes too: their terminals keep running.
  return isTerminalPtyInLeaves(getWorkspaceLeafPanes(targetWs), pty);
}

/**
 * A send that asked main for a pane with no agent named here, and main found
 * no agent (none there, or none it could check) and kept nothing: the sender
 * is told what it was told before (no_agent_pane). Any other refusal is
 * reported as main gave it, with its hint: an agent was there, and a
 * fresh-context step may already have typed into the pane.
 */
function keptNothingForUnseenAgent(write: A2aPtyWrite): boolean {
  const refused = write.refused;
  if (!refused || refused.stored === true || refused.pasted === true || refused.freshContextApplied === true) return false;
  return refused.reason === 'agent_unverified' || refused.reason === 'gate_unavailable';
}

/**
 * One-line nudge for a live-agent receiver. SINGLE LINE — no embedded
 * newlines, no message body (the body rides the dual-party-scoped task store,
 * fetched via a2a_task_query). Kept short so it doesn't wrap the prompt.
 */
/**
 * Whether a message from this caller should reopen `task`: the task has ended
 * and the caller is provably its sender (shared rule, also enforced by the
 * daemon). An unverified caller, a sibling pane or the receiver never reopens.
 */
function wantsSenderReopen(task: Task, callerWorkspaceId: string, callerAddr: PaneAddress | null): boolean {
  return isTaskEnded(task) && isVerifiedTaskSender(task.metadata, callerWorkspaceId, callerAddr?.paneId);
}

/**
 * The preflight answer for a message on `task`: whether it reopens the ended
 * task (wantsSenderReopen); whether it hands a reported company task back to
 * its seat (the verified sender's message on an `input-required` one); and,
 * when either makes a company seat work again, that seat, so main can take a
 * working slot for it first.
 */
function senderReopenPreflight(task: Task, callerWorkspaceId: string, callerAddr: PaneAddress | null): Record<string, unknown> {
  const reopen = wantsSenderReopen(task, callerWorkspaceId, callerAddr);
  const company = isCompanyTask(task.history) && !!task.metadata.to.paneId;
  const handBack = company && task.status.state === 'input-required'
    && isVerifiedTaskSender(task.metadata, callerWorkspaceId, callerAddr?.paneId);
  return {
    reopen,
    ...(handBack ? { handBack: true } : {}),
    ...((reopen || handBack) && company ? { seat: { workspaceId: task.metadata.to.workspaceId, paneId: task.metadata.to.paneId } } : {}),
  };
}

/**
 * Apply the reopen main decided on: the daemon's committed snapshot
 * (`daemonReopenedTask`), or a cache-only reopen (`localReopen`) for a task
 * the daemon does not hold. Main strips both from the wire, so neither can be
 * forged by a caller. Returns whether the task reopened, or a reported
 * company task was handed back to `working`: either is a state change.
 */
function applySenderReopen(taskId: string, params: RpcParams): boolean {
  const store = useStore.getState();
  const snapshot = params.daemonReopenedTask;
  if (snapshot && typeof snapshot === 'object' && (snapshot as { id?: unknown }).id === taskId) {
    const before = store.getTask(taskId)?.status.state;
    store.applyDaemonTaskUpdate(snapshot as Task);
    const after = store.getTask(taskId)?.status.state;
    return after !== before && (after === 'submitted' || after === 'working');
  }
  if (params.localReopen === true) return store.reopenTask(taskId);
  return false;
}

// `kind` says whether the line announces a new task or a reply/update on an
// existing one (#1573). Both parties of a same-workspace task share the
// workspace name, so a reply labeled "new task" reads, in the sender's pane,
// exactly like its own send's nudge landing there too.
/** Longest task title a nudge carries, in code points. */
const NUDGE_TITLE_MAX_CHARS = 60;

/**
 * A task title reduced to text that is inert wherever the nudge lands. The
 * line is typed and submitted into a pane another workspace chose; if that
 * pane is really a shell, or the agent reads `@` as a file mention, anything
 * beyond words is an instruction. So this is an allowlist, not a blocklist:
 * Unicode letters, digits, space and `. , : - _ /`; everything else (quotes,
 * `;|&<>()#$`, `@`, control, bidi and zero-width characters, emoji) becomes a
 * space. Cut by code point so a surrogate pair is never split.
 */
export function nudgeTitlePreview(title: string): string {
  const clean = neutralName(title, TYPED_TITLE_MAX);
  const chars = Array.from(clean);
  return chars.length <= NUDGE_TITLE_MAX_CHARS
    ? clean
    : `${chars.slice(0, NUDGE_TITLE_MAX_CHARS).join('').trimEnd()}...`;
}

// A new task names its title (never its body) so the receiver knows what
// arrived; `title` is passed only when the pane is re-checked as a live agent
// at write time. An untitled task gets no preview at all: the body is never a
// stand-in for the title. The full id lets the receiver fetch the task directly.
/**
 * A path as the shell of pane `ptyId` reads it: a WSL pane on Windows gets the
 * `/mnt/<drive>/...` spelling of a Windows path. Unknown pane: unchanged.
 */
function panePathFor(ptyId: string | null | undefined): (path: string) => string {
  let shell: string | undefined;
  if (ptyId) {
    for (const ws of useStore.getState().workspaces) {
      for (const leaf of getWorkspaceLeafPanes(ws)) {
        const surface = leaf.surfaces.find((su) => su.ptyId === ptyId);
        if (surface) shell = surface.shell;
      }
    }
  }
  const platform = typeof window !== 'undefined' ? window.electronAPI?.platform : undefined;
  return (path) => imagePathForPane(path, { platform, shellPath: shell });
}

/** A pasted body with the images' footer, in the spelling of the pane it goes to. */
function bodyWithImages(text: string, images: readonly A2aDeliveredImage[]): (ptyId: string) => string {
  // Above a footer, no line of the body may pass for one of its lines.
  const body = images.length > 0 ? quoteWmuxLines(text) : text;
  return (ptyId) => withImageFooter(body, images, panePathFor(ptyId));
}

export function buildA2aNudge(
  taskId: string,
  senderName: string,
  kind: 'new' | 'reply' | 'completed' | 'failed' | 'reported' | 'blocker-ended' | 'held',
  title?: string,
  company?: { blocker?: CompanyBlockerEnd; held?: CompanyHoldReason },
): string {
  const id8 = taskId.replace(/^task[-_]?/, '').slice(0, 8);
  const what = kind === 'new' ? 'new A2A task' : kind === 'reply' ? 'reply on A2A task' : `A2A task ${kind}:`;
  const preview = kind === 'new' && title ? nudgeTitlePreview(title) : '';
  const about = preview ? ` — title: "${preview}"` : '';
  const safeId = taskId.replace(/[^A-Za-z0-9_-]/g, '');
  // Sanitize the user-editable workspace name: a CR/LF in it would otherwise
  // split this "single line" into a multi-line bracketed paste (submitted with
  // `\r\r`) and inject text into the very live-agent prompt this path protects.
  if (kind === 'reported') {
    // A company task another PC finished: held here as a report for this side to mark done.
    return `[wmux] ${neutralName(senderName)} reported A2A task ${id8} done on its PC: check the report, then mark it done `
      + `(a2a_task_update completed) — a2a_task_query task_id:${safeId}`;
  }
  // Company mode, to the CEO pane: a task held on its blockers needs a person
  // (shared/companyHold.ts). Ids are named in full: the CEO acts on them.
  if (kind === 'blocker-ended') {
    const blocker = company?.blocker;
    const line = blocker
      ? companyBlockerEndedLine(safeId, { id: blocker.id.replace(/[^A-Za-z0-9_-]/g, ''), state: blocker.state })
      : `${safeId} stays on hold: one of its blockers will not complete.`;
    return `[wmux] ${line} — a2a_task_query task_id:${safeId}`;
  }
  if (kind === 'held') {
    const why = company?.held ? COMPANY_HOLD_REASON_TEXT[company.held] : 'its blockers are done, but it was not written to its pane';
    return `[wmux] A2A task ${safeId} is held: ${why} — a2a_task_query task_id:${safeId}`;
  }
  return `[wmux] ${what} ${id8} from ${neutralName(senderName)}${about} — a2a_task_query task_id:${safeId}`;
}

// ---------------------------------------------------------------------------
// A2A EventBus tee — publish an `a2a.task` pointer onto the bus so the
// receiver can be notified WITHOUT a terminal paste and the sender gets a
// delivery/status receipt (S-C2 ②). DUAL-PARTY: reads from/to off the task
// metadata and forwards them as explicit keys; publishA2aTask stamps the base
// workspaceId === from (fail-safe scoping). The event is a POINTER — no
// messagePreview is attached (body is fetched via a2a_task_query).
//
// Cadence: STATE TRANSITIONS only (created/updated/cancelled). NOT once per
// addTaskMessage — a chatty conversation must never flood the 1024-event ring
// (the same reason agent.activity is excluded from the bus).
//
// Single funnel: the ONLY a2a.task emitter. The main-side execute/deny path
// (a2a.rpc.ts) and the background ClaudeWorker both route back through these
// renderer handlers (a2a.task.send / a2a.task.cancel / a2a.task.update), so
// there is intentionally no second main-side emit — that would double-publish.
//
// Call STRICTLY AFTER the store set() that drives the transition, so the task
// is queryable when a poller follows the pointer (created-before-queryable
// race guard). Best-effort: a missing/partial metadata never throws here.
function emitA2aTaskEvent(
  task: Task,
  kind: 'created' | 'updated' | 'cancelled',
  state?: TaskState,
): void {
  const from = task.metadata?.from?.workspaceId;
  const to = task.metadata?.to?.workspaceId;
  const taskId = task.id;
  // from/to are validated non-empty at the publish trust boundary too, but
  // skip locally to avoid emitting a degenerate (third-party-blind) pointer.
  if (!from || !to || !taskId) return;
  // verifiedItemCount(§6.M PR-C)는 **종단 전이(completed/failed)**의 등급이다.
  // 데몬은 비종단 전이(working)에도 evidence를 수용하므로(PR-B else-if), evidence
  // 존재만으로 파생하면 working 이벤트가 등급을 달고 나가 계약("completed/failed
  // only")을 깬다(리뷰 Codex+GLM) — state로 게이트한다. evidence 자체는 데몬 커밋
  // 경로(committedTask)와 렌더러 폴백 경로 양쪽이 task.status.evidence에 싣는 단일
  // 정본이라 소스는 경로 무관 일관하다. items 방어(?.): 타입상 배열이나 폴백 wire
  // 변형에서 undefined면 부재로 안전 처리(크래시 금지).
  const effectiveState = state ?? task.status.state;
  const evidence = task.status.evidence;
  const verifiedItemCount =
    (effectiveState === 'completed' || effectiveState === 'failed') && evidence?.items
      ? evidence.items.filter(isVerifiedItem).length
      : undefined;
  publishA2aTask(from, to, taskId, effectiveState, kind, undefined, verifiedItemCount);
}

// ---------------------------------------------------------------------------
// Cross-host A2A: a task another wmux host sent to a linked pane here. Only
// main's RemoteA2aBridge reaches this (main strips `remoteMarker` /
// `remoteFrom` from every pipe caller). Unlike a local send, the target is
// exactly the link's pane: no workspace-name matching, no unaddressed pick, no
// sibling pane. A pane that is gone, or now holds another pty than the one
// snapshotted when the task was stored here, HOLDS the task instead.
// ---------------------------------------------------------------------------

function isInboundRemoteMarker(v: unknown): v is A2aRemoteTaskMarkerV1 {
  if (!v || typeof v !== 'object') return false;
  const m = v as Partial<A2aRemoteTaskMarkerV1>;
  return m.v === 1 && m.direction === 'inbound' && typeof m.linkId === 'string' && !!m.linkId
    && typeof m.hostId === 'string' && typeof m.messageId === 'string' && !!m.messageId;
}

type RemoteAnchor = { workspaceId: string; paneId?: string; ptyId?: string };

/**
 * Where a remote delivery for `anchor` (our local side of the task) may go,
 * in the anchor's own workspace only (decideRemoteAnchor): the pinned pane's
 * snapshotted pty, its only agent terminal when no pty was snapshotted, or —
 * with `resnapshot`, a person having approved it — whatever terminal the pane
 * holds now. Otherwise the reason it is held: the pane is gone, or another pty
 * holds it now.
 */
function remoteAnchorTarget(
  anchor: RemoteAnchor,
  resnapshot: boolean,
): { ws: Workspace; pty: string; surfaceId: string } | { held: A2aRemoteHeldReason } {
  const ws = useStore.getState().workspaces.find((w) => w.id === anchor.workspaceId);
  if (!ws) return { held: 'pane-missing' };
  const to = decideRemoteAnchor(getWorkspaceLeafPanes(ws), anchor, resnapshot, (pty) => a2aTargetHasAgent(ws, pty));
  return 'held' in to ? to : { ws, ...to };
}

/**
 * One gated write of a remote delivery to `pty`, with the outcome in the
 * bridge's terms. A paste left in the composer (Enter withheld, not cleared)
 * was never submitted, and pasting it again would duplicate it: it is held as
 * `delivery-unconfirmed` for a person to check (#2993).
 */
async function writeRemoteDelivery(
  anchor: RemoteAnchor,
  target: { ws: Workspace; pty: string },
  write: () => Promise<A2aPtyWrite>,
): Promise<A2aRemoteDeliveryResult> {
  if (!a2aTargetHasAgent(target.ws, target.pty)) return { ok: true, delivered: false, reason: 'no_agent_pane' };
  const res = await write();
  if (res.ptyId) return { ok: true, delivered: true, ptyId: res.ptyId, ...(res.submit?.ptyId === res.ptyId ? { submit: res.submit } : {}) };
  if (res.refused?.pasted && !res.refused.cleared) return { ok: true, delivered: false, held: 'delivery-unconfirmed' };
  // The pane may have changed while the delivery waited.
  const after = remoteAnchorTarget({ ...anchor, ptyId: target.pty }, false);
  if ('held' in after) return { ok: true, delivered: false, held: after.held };
  return { ok: true, delivered: false, reason: res.refused?.reason ?? 'no_target_pty' };
}

async function handleRemoteTaskSend(params: RpcParams): Promise<A2aRemoteDeliveryResult> {
  const marker = params.remoteMarker;
  const from = params.remoteFrom as { workspaceId?: unknown; name?: unknown } | undefined;
  const taskId = typeof params.presetTaskId === 'string' ? params.presetTaskId : '';
  const resnapshot = params.resnapshot === true;
  if (!isInboundRemoteMarker(marker)) return { error: 'a2a.task.send: invalid remote task marker' };
  // An rt- id is accepted only here, next to its marker.
  if (!isRemoteTaskId(taskId)) return { error: 'a2a.task.send: a remote task needs its rt- id' };
  if (!from || !isRemoteWorkspaceId(from.workspaceId) || from.workspaceId !== remoteWorkspaceId(marker.linkId)
      || typeof from.name !== 'string' || !from.name) {
    return { error: 'a2a.task.send: a remote sender must be its link\'s remote: workspace' };
  }

  let store = useStore.getState();
  let task = store.getTask(taskId);
  if (task) {
    const stored = task.metadata.remote as A2aRemoteTaskMarkerV1 | undefined;
    if (!stored || stored.linkId !== marker.linkId) return { error: `a2a.task.send: task id ${taskId} is taken` };
    if (stored.delivered === true) return { ok: true, delivered: true, duplicate: true };
  } else {
    const rawMessage = typeof params.message === 'string' ? params.message : '';
    const images = parseDeliveredImages(params.remoteImages);
    let message: string;
    const clean = sanitizeRemoteMessage(rawMessage);
    // Nothing left to say but images: they still go, with no text.
    try { message = !clean.trim() && images.length > 0 ? '' : validateMessage(clean); } catch (e) {
      return { error: `a2a.task.send: ${e instanceof Error ? e.message : 'invalid'}` };
    }
    const toWsId = typeof params.to === 'string' ? params.to : '';
    const paneId = typeof params.paneId === 'string' ? params.paneId : '';
    const target = store.workspaces.find((w) => w.id === toWsId);
    const addr = target && paneId ? resolvePaneAddress(getWorkspaceLeafPanes(target), paneId, '') : null;
    // Nothing is stored for a pane that is not there: a later attempt
    // snapshots whatever pty the pane has then, before any write.
    if (!target || !addr || 'error' in addr) return { ok: true, delivered: false, held: 'pane-missing' };
    const title = typeof params.title === 'string' && params.title ? params.title : message.slice(0, 100);
    store.createA2aTask({
      id: taskId,
      title,
      from: { workspaceId: from.workspaceId, name: from.name },
      to: { workspaceId: target.id, name: target.name, paneId: addr.paneId, surfaceId: addr.surfaceId, ptyId: addr.ptyId },
      history: [{ kind: 'message', messageId: marker.messageId, role: 'user', parts: [...(message ? [{ kind: 'text' as const, text: message }] : []), ...deliveredImageParts(images)] }],
      artifacts: [],
      remote: { ...marker, delivered: false },
    });
    store = useStore.getState();
    task = store.getTask(taskId);
    if (!task) return { error: 'a2a.task.send: the remote task could not be stored' };
    emitA2aTaskEvent(task, 'created');
  }

  const target = remoteAnchorTarget(task.metadata.to, resnapshot);
  if ('held' in target) return { ok: true, delivered: false, held: target.held };
  if (resnapshot && target.pty !== task.metadata.to.ptyId) {
    // A person approved the pane's current occupant: it is the snapshot now.
    store.setRemoteTaskTarget(taskId, target.pty, target.surfaceId);
  }
  const t = useStore.getState().getTask(taskId) as Task;
  const pty = target.pty;
  // Peer text, filtered again right before the pane write (the daemon filtered it on receipt).
  const senderName = sanitizeRemoteText(t.metadata.from.name);
  const firstPart = t.history[0]?.parts.find((p) => p.kind === 'text');
  const body = sanitizeRemoteMessage(firstPart && firstPart.kind === 'text' ? firstPart.text : '');
  // This PC's own image files (main reads them off the daemon ledger), ending the paste.
  const images = deliveredImagesOf(t.history[0]?.parts);
  const liveMeta = deliveryLiveMeta(store.surfaceAgent, pty, target.ws.metadata);
  // Always the gated delivery: wait for the person to stop typing, re-check
  // the agent before the paste and the Enter, never past main's deadline.
  const gated: NewTaskDelivery = {
    taskId,
    waitQuiet: true,
    ...(liveMeta?.agentName ? { expectAgent: liveMeta.agentName } : {}),
    ...(typeof params.deliveryDeadlineAt === 'number' ? { deadlineAt: params.deliveryDeadlineAt } : {}),
  };
  const result = await writeRemoteDelivery({ ...t.metadata.to }, target, () => (isLiveTuiAgent(liveMeta)
    ? deliverPtyNudge(target.ws, (p) => buildA2aNudge(taskId, senderName, 'new', a2aFormatOptionsFor(p).multiline ? t.metadata.title : undefined) + imagesNudgeSuffix(images), pty, false, gated)
    : deliverPtyNotification(target.ws, senderName, bodyWithImages(body, images), pty, false, gated)));
  if (result.ok === true && result.delivered) useStore.getState().markRemoteTaskDelivered(taskId);
  return result;
}

/**
 * Cross-host A2A: one reply or state change the peer sent into a remote task
 * (`task` is the daemon's snapshot, `messageId` names the item). Main's
 * RemoteA2aBridge only. A reply is written to our local pane the way a local
 * reply is (a one-line pointer to a live agent, the body otherwise), held under
 * the same pane rules as a new remote task. A state change follows the local
 * convention for status updates (the event-bus pointer), except that a task we
 * sent which the peer completed or failed also leaves a one-line pointer in our
 * pane: a sender on another PC has no other sign of it, and the ended task is
 * collected 30 minutes later.
 */
/** Remote state items this renderer already teed to the event bus (task id, item id). */
const announcedRemoteStates = new Set<string>();
const ANNOUNCED_REMOTE_STATES_MAX = 1000;

async function handleRemoteNotify(params: RpcParams): Promise<A2aRemoteDeliveryResult> {
  const task = params.task as Task | undefined;
  const messageId = typeof params.messageId === 'string' ? params.messageId : '';
  if (!task || typeof task !== 'object' || !isRemoteTaskId(task.id) || !task.metadata) {
    return { error: `${A2A_REMOTE_NOTIFY_METHOD}: invalid task` };
  }
  const marker = task.metadata.remote as A2aRemoteTaskState | undefined;
  const item = marker?.inbox?.find((i) => i.messageId === messageId);
  if (!marker || marker.v !== 1 || !item) return { error: `${A2A_REMOTE_NOTIFY_METHOD}: no such item` };

  const side = localSideOf(task);
  if (item.kind === 'state') {
    // Announced once per item: a handover main retries (a thrown or timed-out
    // call) must not tee the same state to the event bus again.
    const itemKey = `${task.id}\0${messageId}`;
    if (!announcedRemoteStates.has(itemKey)) {
      announcedRemoteStates.add(itemKey);
      if (announcedRemoteStates.size > ANNOUNCED_REMOTE_STATES_MAX) {
        announcedRemoteStates.delete(announcedRemoteStates.values().next().value as string);
      }
      useStore.getState().applyDaemonTaskUpdate(task);
      const cached = useStore.getState().getTask(task.id) ?? task;
      const state = task.status.state;
      emitA2aTaskEvent(cached, state === 'canceled' ? 'cancelled' : 'updated', state);
    }
    // The item's own state, not the task's: an earlier `working` item handed
    // over late must not announce the end. A peer's `completed` held here as a
    // report (`reported`) asks this side to check it and mark it done.
    const ended = remoteEndPointer(item, side, params.endToldElsewhere === true);
    if (!ended) return { ok: true, delivered: true };
    // The pointer is one best-effort try. The event above already announced
    // the end and the task stays queryable, so a pane that is gone, holds
    // another program or runs no agent gets no pointer, and nothing is held
    // or retried for it.
    const target = remoteAnchorTarget(task.metadata.from, params.resnapshot === true);
    if ('held' in target) return { ok: true, delivered: true };
    const pointer = buildA2aNudge(task.id, sanitizeRemoteText(task.metadata.to.name), ended);
    const liveMeta = deliveryLiveMeta(useStore.getState().surfaceAgent, target.pty, target.ws.metadata);
    const written = await writeRemoteDelivery({ ...task.metadata.from, ptyId: target.pty }, target, () => (isLiveTuiAgent(liveMeta)
      ? deliverPtyNudge(target.ws, pointer, target.pty, false, undefined, undefined, task.id)
      : deliverPtyNotification(target.ws, sanitizeRemoteText(task.metadata.to.name), pointer, target.pty, false, undefined, undefined, undefined, task.id)));
    return 'delivered' in written && written.delivered ? written : { ok: true, delivered: true };
  }

  const anchor = task.metadata[side];
  const target = remoteAnchorTarget(anchor, params.resnapshot === true);
  if ('held' in target) return { ok: true, delivered: false, held: target.held };
  const msg = task.history.find((h) => h.messageId === messageId);
  const part = msg?.parts.find((p) => p.kind === 'text');
  const liveMeta = deliveryLiveMeta(useStore.getState().surfaceAgent, target.pty, target.ws.metadata);
  if (item.kind === 'notice') {
    // The other host's notice about one of this side's messages: its words are built here from this PC's
    // own record (the message id it names and the time this PC sent it), never read from stored text, so it
    // goes in as one line in wmux's own voice, unquoted, and never as the agent's reply.
    const notice = msg?.metadata?.['wmuxNotice'] as { messageId?: unknown; unconfirmed?: unknown } | undefined;
    const about = typeof notice?.messageId === 'string' ? notice.messageId : '';
    const sentAt = (task.metadata.remote as A2aRemoteTaskState | undefined)?.sentAt?.[about];
    const line = about ? oneLine(sanitizeRemoteText(heldNoticeText(about, sentAt, notice?.unconfirmed === true))) : '';
    if (!line) return { error: `${A2A_REMOTE_NOTIFY_METHOD}: the notice has no text` };
    return writeRemoteDelivery({ ...anchor, ptyId: target.pty }, target, () => (isLiveTuiAgent(liveMeta)
      ? deliverPtyNudge(target.ws, line, target.pty, false, undefined, undefined, task.id)
      : deliverPtyNotification(target.ws, 'wmux', line, target.pty, false, undefined, undefined, undefined, task.id)));
  }
  const text = sanitizeRemoteMessage(part && part.kind === 'text' ? part.text : '');
  const images = deliveredImagesOf(msg?.parts);
  if (!text && images.length === 0) return { error: `${A2A_REMOTE_NOTIFY_METHOD}: the reply has no text` };
  const senderName = sanitizeRemoteText(task.metadata[side === 'from' ? 'to' : 'from'].name);
  // A held reply offered late (main's fixed words and a time): said first, on its own line.
  const delayed = typeof params.delayed === 'string' && /^\[wmux\] delayed: [ -~]{1,120}$/.test(params.delayed) ? params.delayed : '';
  return writeRemoteDelivery({ ...anchor, ptyId: target.pty }, target, () => (isLiveTuiAgent(liveMeta)
    ? deliverPtyNudge(target.ws, (delayed ? `${delayed}. ` : '') + buildA2aNudge(task.id, senderName, 'reply') + imagesNudgeSuffix(images), target.pty, false, undefined, undefined, task.id)
    // wmux's line goes before the sender's block, never inside it (the held text's own `[wmux]` lines are
    // already quoted by sanitizeRemoteMessage).
    : deliverPtyNotification(target.ws, senderName, bodyWithImages(text, images), target.pty, false, undefined, undefined, delayed || undefined, task.id)));
}

/** One line: control characters and line breaks folded to spaces. */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\s]+/gu, ' ').trim();
}

// ---------------------------------------------------------------------------
// Company mode: a task held on its blockers (shared/companyHold.ts). Only
// main's CompanyReleaseBridge calls these (they are never registered on the
// pipe router); `task` is the daemon's record, judged when it was sent.
// ---------------------------------------------------------------------------

/** Why a message on a task still held for its blockers was not written anywhere. */
const COMPANY_HELD_REPLY_HINT =
  'The task still waits on its blockers and is not its seat\'s yet, so nothing was written to a pane. The message is kept on the task; '
  + 'its seat reads it with the task once wmux writes the task to its pane.';

/** Company tasks this renderer wrote to their seat: a repeat is answered `duplicate`. */
const deliveredCompanyTasks = new Set<string>();
const DELIVERED_COMPANY_TASKS_MAX = 1000;

function companyTaskOf(v: unknown): Task | null {
  const task = v as Task | undefined;
  if (!task || typeof task !== 'object' || typeof task.id !== 'string' || isRemoteTaskId(task.id)) return null;
  if (!task.metadata?.to || !task.metadata.from || !Array.isArray(task.history)) return null;
  const first = task.history[0];
  return first && Array.isArray(first.parts) && isCompanyTask(task.history) ? task : null;
}

/**
 * A released task, written to the seat pane it is pinned to as a fresh send
 * there would be: the gated new-task delivery, the one-line nudge for a live
 * agent. Never re-routed: a seat pane that is gone holds it. The store entry
 * comes back from the daemon's record when it is missing (after an app
 * restart the store starts empty). Its `created` event goes out once it is
 * written there: its send stored it without one.
 */
async function handleCompanyDelivery(params: RpcParams): Promise<A2aRemoteDeliveryResult> {
  const snapshot = companyTaskOf(params.task);
  if (!snapshot) return { error: `${COMPANY_RENDERER_METHOD.deliver}: not a company task` };
  const taskId = snapshot.id;
  if (deliveredCompanyTasks.has(taskId) || companyHoldOf(snapshot)?.delivered || companyHoldOf(useStore.getState().getTask(taskId))?.delivered) {
    return { ok: true, delivered: true, duplicate: true };
  }
  const to = snapshot.metadata.to;
  const resolveSeat = (): { ws: Workspace; pty: string } | null => {
    const ws = useStore.getState().workspaces.find((w) => w.id === to.workspaceId);
    const addr = ws && to.paneId ? resolvePaneAddress(getWorkspaceLeafPanes(ws), to.paneId, '') : null;
    return ws && addr && !('error' in addr) ? { ws, pty: addr.ptyId } : null;
  };
  const seat = resolveSeat();
  if (!seat) return { ok: true, delivered: false, held: 'pane-missing' };
  if (!useStore.getState().getTask(taskId)) {
    useStore.getState().createA2aTask({
      id: taskId,
      title: snapshot.metadata.title,
      from: snapshot.metadata.from,
      to: { workspaceId: to.workspaceId, name: to.name, ...(to.paneId ? { paneId: to.paneId } : {}), ...(to.surfaceId ? { surfaceId: to.surfaceId } : {}) },
      history: snapshot.history,
      artifacts: snapshot.artifacts ?? [],
    });
  }
  if (!a2aTargetHasAgent(seat.ws, seat.pty)) return { ok: true, delivered: false, reason: 'no_agent_pane' };
  const store = useStore.getState();
  const t = store.getTask(taskId) ?? snapshot;
  const fromName = t.metadata.from.name;
  const firstPart = t.history[0]?.parts.find((p) => p.kind === 'text');
  const body = firstPart && firstPart.kind === 'text' ? firstPart.text : '';
  const images = deliveredImagesOf(t.history[0]?.parts);
  const liveMeta = deliveryLiveMeta(store.surfaceAgent, seat.pty, seat.ws.metadata);
  // The gated delivery: wait for the person to stop typing, re-check the
  // agent before the paste and the Enter, never past main's deadline.
  const gated: NewTaskDelivery = {
    taskId,
    waitQuiet: true,
    ...(liveMeta?.agentName ? { expectAgent: liveMeta.agentName } : {}),
    ...(typeof params.deliveryDeadlineAt === 'number' ? { deadlineAt: params.deliveryDeadlineAt } : {}),
  };
  const write = isLiveTuiAgent(liveMeta)
    ? await deliverPtyNudge(seat.ws, (p) => buildA2aNudge(taskId, fromName, 'new', a2aFormatOptionsFor(p).multiline ? t.metadata.title : undefined) + imagesNudgeSuffix(images), seat.pty, false, gated)
    : await deliverPtyNotification(seat.ws, fromName, bodyWithImages(body, images), seat.pty, false, gated);
  // A paste left in the composer (Enter withheld, not cleared) was never
  // submitted, and writing it again would duplicate it: held for a person.
  if (!write.ptyId && write.refused?.pasted && !write.refused.cleared) {
    return { ok: true, delivered: false, held: 'delivery-unconfirmed' };
  }
  if (write.ptyId) {
    deliveredCompanyTasks.add(taskId);
    if (deliveredCompanyTasks.size > DELIVERED_COMPANY_TASKS_MAX) {
      deliveredCompanyTasks.delete(deliveredCompanyTasks.values().next().value as string);
    }
    // The copy here is the seat's from now on: no longer waiting, delivered.
    const marker = companyHoldOf(snapshot);
    useStore.setState((s) => {
      const copy = s.a2aTasks[taskId];
      if (!copy) return;
      copy.metadata[COMPANY_HOLD_KEY] = {
        blockedBy: marker?.blockedBy ?? companyHoldOf(copy)?.blockedBy ?? [],
        waitingOn: [],
        ...(marker?.releasedAt ? { releasedAt: marker.releasedAt } : {}),
        delivered: true,
        ptyId: write.ptyId as string,
      };
    });
    // Its send stored it unannounced; it is the seat's from now on.
    const written = useStore.getState().getTask(taskId);
    if (written) emitA2aTaskEvent(written, 'created');
    return { ok: true, delivered: true, ptyId: write.ptyId as string };
  }
  // The pane may have gone while the delivery waited.
  if (!resolveSeat()) return { ok: true, delivered: false, held: 'pane-missing' };
  return { ok: true, delivered: false, reason: write.refused?.reason ?? 'no_target_pty' };
}

/**
 * One line to the CEO of the company that sent a held task: its coordinator
 * pane (or, with none, the pane that sent it). A plain gated write, never a
 * new-task delivery: it starts no fresh context. `reason` says why nothing
 * was written: no such pane, no agent in it, or what the gate refused.
 */
async function handleCompanyCeoLine(params: RpcParams): Promise<Record<string, unknown>> {
  const task = companyTaskOf(params.task);
  const kind = params.kind === 'held' || params.kind === 'blocker-ended' ? params.kind : null;
  if (!task || !kind) return { error: `${COMPANY_RENDERER_METHOD.ceoLine}: not a company task line` };
  const raw = params.blocker as Partial<CompanyBlockerEnd> | undefined;
  const blocker = raw && typeof raw.id === 'string' && (raw.state === 'failed' || raw.state === 'canceled')
    ? { id: raw.id, state: raw.state }
    : undefined;
  const held = isCompanyHoldReason(params.held) ? params.held : undefined;
  const from = task.metadata.from;
  const ws = useStore.getState().workspaces.find((w) => w.id === from.workspaceId);
  const paneId = ws?.company?.coordinatorPaneId ?? from.paneId;
  const addr = ws && paneId ? resolvePaneAddress(getWorkspaceLeafPanes(ws), paneId, '') : null;
  if (!ws || !addr || 'error' in addr) return { ok: true, delivered: false, reason: 'no_coordinator' };
  if (!a2aTargetHasAgent(ws, addr.ptyId)) return { ok: true, delivered: false, reason: 'no_agent_pane' };
  const line = buildA2aNudge(task.id, '', kind, undefined, { ...(blocker ? { blocker } : {}), ...(held ? { held } : {}) });
  const liveMeta = deliveryLiveMeta(useStore.getState().surfaceAgent, addr.ptyId, ws.metadata);
  const write = isLiveTuiAgent(liveMeta)
    ? await deliverPtyNudge(ws, line, addr.ptyId, false, undefined, undefined, task.id)
    : await deliverPtyNotification(ws, 'wmux', line, addr.ptyId, false, undefined, undefined, undefined, task.id);
  if (write.ptyId) return { ok: true, delivered: true, ptyId: write.ptyId };
  if (write.refused?.pasted && !write.refused.cleared) return { ok: true, delivered: true, ptyId: addr.ptyId };
  return { ok: true, delivered: false, reason: write.refused?.reason ?? 'no_target_pty' };
}

// ---------------------------------------------------------------------------
// Dispatch table
// ---------------------------------------------------------------------------

// Defense-in-depth: renderer profile switches should not mount arbitrary
// persistent Electron partitions if a malformed bridge message is received.
function isSelectableBrowserPartition(partition: string): boolean {
  return (
    partition === 'persist:wmux-default'
    || /^wmux-[A-Za-z0-9](?:[A-Za-z0-9_-]{0,63})$/.test(partition)
  );
}

function withoutShadows<S extends { workspaces: Workspace[] }>(state: S): S {
  if (!state.workspaces.some((w) => isShadowWorkspaceId(w.id))) return state;
  return { ...state, workspaces: state.workspaces.filter((w) => !isShadowWorkspaceId(w.id)) };
}

// Exported for tests only (a2aFormat.delivery.test.ts).
export async function handleRpcMethod(method: string, params: RpcParams): Promise<RpcResult> {
  // Always read the freshest state via getState() to avoid stale closures.
  // The PC rail's shadow workspaces show another computer's panes: no RPC
  // lists, resolves or targets them, so every walk below sees local ones only.
  const store = withoutShadows(useStore.getState());

  // Fix 0 — block external RPC during startup reconcile. Even read-only
  // RPCs (workspace.list) return surface.ptyId fields that the external
  // caller may use for a follow-up write — and during the pending
  // window those ptyIds may be stale, cleared by reconcile mid-flight,
  // or about to be cleared by the fallback. Returning a structured
  // error lets the caller retry once the gate flips.
  if (store.paneGate !== 'ready') {
    return { error: 'wmux is still starting (paneGate=pending)', retryable: true };
  }

  // app.action: an agent's action on its own workspace (appActions/runAppAction.ts).
  if (method === 'app.action') return runAppAction(params);

  // -------------------------------------------------------------------------
  // workspace.*
  // -------------------------------------------------------------------------

  if (method === 'workspace.list') {
    // Phase 1 hook plugin support — bridge scripts resolve hook payload's
    // cwd → workspace → activePtyId. Shared with the WorkspaceMirror push so
    // the mirror snapshot can never diverge from this reply (see
    // buildWorkspaceListEntries).
    return buildWorkspaceListEntries(store.workspaces);
  }

  // Main-only owner-state read. Never a public agent RPC or a caller claim.
  if (method === 'connectors.terminalContext') {
    return {
      workspaces: store.workspaces.map((ws) => ({ id: ws.id, name: ws.name })),
      panes: store.workspaces.flatMap((ws) => getWorkspaceLeafPanes(ws).map((pane) => ({
        id: pane.id, workspaceId: ws.id, ptyIds: pane.surfaces.flatMap((s) => s.ptyId ? [s.ptyId] : []),
        name: paneDisplayName(store.paneLabel[pane.id], computePaneAutoName(ws.wsOrdinal ?? 0, pane.ordinal ?? 0)),
      }))),
    };
  }

  if (method === 'quickLaunch.context') {
    // The global quick-launch composer (main/quickLaunch): which workspaces it
    // may start an agent in, and the theme to paint itself in.
    return {
      workspaces: store.workspaces.map((w) => ({ id: w.id, name: w.name, cwd: w.metadata?.cwd ?? '' })),
      activeWorkspaceId: store.activeWorkspaceId,
      theme: store.theme,
      locale: store.locale,
      ...(store.theme === 'custom' ? { customThemeColors: store.customThemeColors } : {}),
    };
  }

  if (method === 'workspace.phoneSidebar') {
    // Phone Fleet only (reached through main's PhoneWorkspaces, never the
    // public RPC router): the sidebar's own labels, projected and bounded.
    const drops = createSidebarDropLog();
    // Pending hand-off cards for the read-only notice; main's in-memory list,
    // read per call so it is never staler than the snapshot itself.
    let moaDecisions: MoaPendingDecision[] | undefined;
    try {
      const reply = await window.electronAPI?.deck?.moa?.decisions?.();
      if (Array.isArray(reply?.decisions)) moaDecisions = reply.decisions;
    } catch {
      drops.report('moa.decisions');
    }
    // Main's WorkLinks for Moa's delegated jobs (Fleet's ticket source).
    let workLinks: { links: WorkLink[]; now: number } | undefined;
    try {
      const links = await window.electronAPI?.workLinks?.list({});
      if (Array.isArray(links)) workLinks = { links, now: Date.now() };
    } catch {
      drops.report('moa.workLinks');
    }
    const snapshot = buildPhoneSidebarSnapshot(store, drops.report, moaDecisions, workLinks);
    const dropped = drops.summary();
    if (dropped) console.warn(`[phone] sidebar projection left out: ${dropped}`);
    return snapshot;
  }

  if (method === 'workspace.phoneCreate') {
    const id = params.id;
    const name = params.name;
    const cwd = params.cwd;
    if (!isPhoneWorkspaceId(id) ||
        typeof name !== 'string' || !name.trim() || name.length > 100 ||
        (cwd !== undefined && typeof cwd !== 'string')) return { error: 'Invalid phone workspace' };
    const existing = store.workspaces.find(w => w.id === id);
    if (existing) return { id: existing.id, name: existing.name };
    if (store.phoneWorkspaceRequestIds.includes(id)) return { error: 'workspace-request-closed' };
    if (store.phoneWorkspaceRequestIds.length >= PHONE_WORKSPACE_REQUEST_LIMIT) return { error: 'workspace-request-history-full' };
    store.addWorkspace(name, typeof cwd === 'string' ? { startupCwd: cwd } : undefined, id);
    const created = useStore.getState().workspaces.find(w => w.id === id);
    return created ? { id: created.id, name: created.name } : { error: 'Workspace was not created' };
  }

  if (method === 'workspace.new') {
    const name = typeof params.name === 'string' ? params.name : undefined;
    store.addWorkspace(name);
    // After mutation, fetch updated state.
    const updated = useStore.getState();
    const created = updated.workspaces.find((w) => w.id === updated.activeWorkspaceId);
    return created ? { id: created.id, name: created.name } : null;
  }

  if (method === 'workspace.focus') {
    const id = String(params.id ?? '');
    store.setActiveWorkspace(id);
    return { ok: true };
  }

  if (method === 'workspace.close') {
    const id = String(params.id ?? '');
    // Dispose the workspace's PTY sessions before dropping it from the UI.
    // The UI close paths (Sidebar X, Ctrl+Shift+W, Settings reset) already
    // dispose every surface's PTY; without the same step here an external
    // CLI/MCP `workspace.close` would leave each pane's shell — and any agent
    // process running inside it — alive in the daemon with no UI to reattach,
    // accumulating until a full daemon shutdown. Best-effort: a failed dispose
    // (session already dead, daemon mid-respawn) must not block the removal.
    //
    // Guard on workspaces.length > 1: removeWorkspace refuses to drop the final
    // workspace (the store always keeps at least one). Without this check the
    // RPC would dispose the only workspace's PTYs — killing its shells and any
    // agent inside them — while the workspace stays in the UI with dead
    // surfaces. Mirror the slice's guard so dispose only runs when the removal
    // will actually happen. (codex review P2)
    //
    // #799: report a refused removal as an ERROR instead of {ok:true}. Both
    // no-op branches of removeWorkspace (unknown id, last-workspace guard) used
    // to come back as success, so `wmux close-workspace <id>` printed
    // "Closed workspace: ws-…" for a workspace that was still open — a scripted
    // cleanup then treated a live workspace as gone. Same false-receipt class
    // getResultError() was introduced for (surface.close).
    const ws = store.workspaces.find((w) => w.id === id);
    if (!ws) {
      return { error: `workspace.close: no workspace with id "${id}"` };
    }
    // The shared pre-close check (moaHqGuard), asked before any dispose: a
    // refusal after the sessions were torn down would leave the workspace
    // open, dead and empty.
    const refusal = workspaceCloseRefusal(store, id);
    if (refusal === 'last-workspace') {
      return {
        error:
          `workspace.close: refusing to close "${id}" — it is the only workspace, ` +
          'and wmux always keeps one open. Create another workspace first.',
      };
    }
    // A CLI/pipe close of a workspace with agents still running in it needs
    // `force`: closing it kills those agents mid-work, and a caller holding the
    // wrong id (a fan-out accept's owner workspace read as a task's) did
    // exactly that. Same "has a live agent" test as Fleet: a detected agent
    // name on any pty the workspace owns, stashed panes included. The UI close
    // paths are unchanged — the sidebar asks for confirmation.
    if (params.force !== true) {
      const agents = getWorkspacePtyIds(ws)
        .map((ptyId) => store.surfaceAgent[ptyId]?.name)
        .filter((name): name is string => !!name);
      if (agents.length > 0) {
        return {
          error:
            `workspace.close: refusing to close "${ws.name}" (${id}) — ${agents.length} agent pane(s) ` +
            `are still running in it (${[...new Set(agents)].join(', ')}). ` +
            'Check that this is the workspace you mean, then re-run with --force.',
        };
      }
      // A remote-terminal surface has no local pty, so no agent is detected
      // in it here — yet the close ends its session on the remote host. Treat
      // every session the workspace owns there as possibly holding one.
      const remote = getWorkspaceRemoteSessions(ws).length;
      if (remote > 0) {
        return {
          error:
            `workspace.close: refusing to close "${ws.name}" (${id}) — closing it ends ${remote} ` +
            'remote session(s) it owns, and whatever runs in them. Re-run with --force if that is intended.',
        };
      }
    }
    // #977 — getWorkspacePtyIds, not the visible tree: closing a workspace
    // kills everything it owns, and a stashed pane left running would be an
    // orphan daemon session with no window left to reach it. This is the RPC
    // mirror of the Sidebar close button, and this repo's most expensive bug
    // class is exactly a teardown that one of the two paths forgot.
    for (const ptyId of getWorkspacePtyIds(ws)) {
      // dispose() returns an IPC Promise, so a daemon-side failure (mid-
      // respawn, session already dead) rejects asynchronously — a plain
      // try/catch wouldn't catch it and workspace.close would emit an
      // unhandled rejection while still reporting success. Swallow the
      // rejection via .catch; the outer try guards a synchronous throw
      // (e.g. electronAPI missing). Best-effort either way. (codex review P2)
      try {
        void window.electronAPI.pty.dispose(ptyId).catch(() => { /* best-effort */ });
      } catch { /* best-effort */ }
    }
    // #1129 — the remote half of the same teardown, and the same "one of the
    // two paths forgot" bug class the comment above describes. A
    // remote-terminal surface carries no ptyId, so the loop above cannot see
    // it; and once removeWorkspace drops the workspace, its `remoteOwned`
    // records go with it and the session becomes permanently unreapable.
    // Placed under the same guards as the dispose loop: it only runs where
    // the removal will actually happen.
    destroyWorkspaceRemoteSessions(ws);
    store.removeWorkspace(id);
    // Confirm the removal actually landed before acknowledging it. Today this
    // cannot fail: nothing awaits between the guards above and here, so two
    // concurrent closes cannot interleave on the renderer's single thread, and
    // the guards mirror the slice's own. It is kept as an assertion, not as a
    // race fix — the guards duplicate conditions that live in removeWorkspace,
    // and the whole bug being fixed here is that the two drifted apart without
    // anything noticing. If a future edit adds an await above, or the slice
    // grows a third refusal, the receipt stays truthful instead of silently
    // regressing to what #799 reported.
    if (useStore.getState().workspaces.some((w) => w.id === id)) {
      return { error: `workspace.close: "${id}" is still open — the removal was refused` };
    }
    return { ok: true };
  }

  if (method === 'workspace.current') {
    const ws = store.workspaces.find((w) => w.id === store.activeWorkspaceId);
    return ws ? { id: ws.id, name: ws.name } : null;
  }

  if (method === 'mcp.claimWorkspace') {
    // Spawn a dedicated workspace + PTY for an external MCP caller without
    // stealing the user's focus. addWorkspace flips activeWorkspaceId to the
    // new workspace as a side effect, so we snapshot the prior active id and
    // restore it after PTY creation completes.
    const previousActiveId = store.activeWorkspaceId;
    const name = typeof params.name === 'string' && params.name.length > 0
      ? params.name
      : undefined;

    store.addWorkspace(name);

    const afterAdd = useStore.getState();
    const newWs = afterAdd.workspaces.find((w) => w.id === afterAdd.activeWorkspaceId);
    if (!newWs) {
      // Should never happen — addWorkspace just set activeWorkspaceId.
      return { error: 'mcp.claimWorkspace: workspace creation failed' };
    }

    const newWsId = newWs.id;
    const paneId = newWs.activePaneId;

    // The empty-leaf funnel must not start a shell in the leaf this spawn is
    // about to fill (reservedLeaves.ts); released once the worker is in it,
    // or the workspace is rolled back.
    const releaseLeaf = reserveLeaf(paneId);
    let ptyId: string;
    try {
      const created = await window.electronAPI.pty.create(
        withDefaultShell({ workspaceId: newWsId }, useStore.getState().defaultShell)
      );
      ptyId = created.id;
    } catch (err) {
      // Roll back: remove the empty workspace so we don't leave orphans.
      const rollback = useStore.getState();
      rollback.removeWorkspace(newWsId);
      rollback.setActiveWorkspace(previousActiveId);
      releaseLeaf();
      return { error: `mcp.claimWorkspace: PTY create failed — ${err instanceof Error ? err.message : String(err)}` };
    }

    // Re-read state: pane may have been removed during the async gap.
    const afterPty = useStore.getState();
    const freshWs = afterPty.workspaces.find((w) => w.id === newWsId);
    if (!freshWs || !findPaneById(freshWs.rootPane, paneId)) {
      try { await window.electronAPI.pty.dispose(ptyId); } catch { /* best-effort */ }
      afterPty.removeWorkspace(newWsId);
      afterPty.setActiveWorkspace(previousActiveId);
      releaseLeaf();
      return { error: 'mcp.claimWorkspace: pane disappeared during PTY creation' };
    }
    afterPty.addSurface(paneId, ptyId, '', '');
    releaseLeaf();

    // Restore focus to whatever the user was looking at before — claim must
    // never steal the active view.
    useStore.getState().setActiveWorkspace(previousActiveId);

    return { ptyId, workspaceId: newWsId, workspaceName: newWs.name };
  }

  if (method === 'fanout.requestApproval') {
    // The pipe/MCP fan-out approval gate. Main decides whether to ask
    // (`requireApproval`; off by default): off, the fan-out runs unattended
    // (outcome 'auto') behind main's depth-1, caps and audit log, and gets one
    // toast so it is never invisible. Anything but a literal `false` asks. On, it shares the A2A execute queue, dialog and 30s timer, but never the
    // a2aAutoApproveExecute toggle (requestFanOutApproval). A fan-out the GUI
    // FanOutDialog starts is a human click and does not come through here.
    //
    // outcome을 그대로 돌려준다: main은 이미 호출자에게 accepted를 반환한 뒤라,
    // 자동 거부가 "조용히 사라지는" 대신 폴 응답에 이유로 실려야 한다.
    const callerWsId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    const repoPath = typeof params.repoPath === 'string' ? params.repoPath : '';
    const taskCount = typeof params.taskCount === 'number' ? params.taskCount : 0;
    const promptPreview = typeof params.promptPreview === 'string' ? params.promptPreview : '';
    // Expand the roles the caller chose into what they will actually launch.
    // main writes the role NAMES into the preview because that is all it knows;
    // the bindings are renderer state. Approving "[role: Reviewer]" while the
    // binding silently adds a different CLI, another model, or extra flags
    // would make the approved text and the executed command two different
    // things — the one property this gate exists to hold.
    // main's snapshot of the custom agents: the same definitions every task
    // of this fan-out launches (fanoutLaunchCustomAgents).
    // The bindings shown are the ones returned with the verdict, and main
    // hands them back to every task: what was approved is what launches.
    const roleBindings = approvedRoleBindings(Array.isArray(params.roles) ? params.roles : [], useStore.getState().orchestratorRoleBindings);
    const roleCommands = fanOutRoleLines(roleBindings, fanoutLaunchCustomAgents(params.customAgents, useStore.getState().customAgents));
    const previewWithRoles = promptPreview + describeFanOutRoles(roleCommands);
    const verdict = await requestFanOutApproval({
      workspaceId: callerWsId,
      repoPath,
      taskCount,
      messagePreview: previewWithRoles,
      requireApproval: params.requireApproval !== false,
      taskAsk: params.taskAsk === true,
    });
    if (verdict.outcome === 'auto') {
      useStore.getState().pushToast({
        message: taskCount === 1
          ? t('fanout.autoRunToastOne', { repo: repoPath })
          : t('fanout.autoRunToast', { count: taskCount, repo: repoPath }),
        level: 'info',
      });
    }
    return { approved: verdict.approved, outcome: verdict.outcome, roleCommands, roleBindings };
  }

  if (method === 'task.requestApproval') {
    // The two destructive task-lifecycle methods (task.close removes a git
    // worktree, task.pr pushes a branch to a remote). Same queue, dialog and
    // timer as the fan-out gate, and the same refusal to ride
    // a2aAutoApproveExecute. Every field is main's own projection row, so what
    // the dialog shows is what the handler will act on.
    const verdict = await requestTaskApproval({
      workspaceId: typeof params.workspaceId === 'string' ? params.workspaceId : '',
      taskId: typeof params.taskId === 'string' ? params.taskId : '',
      title: typeof params.title === 'string' ? params.title : '',
      branch: typeof params.branch === 'string' ? params.branch : '',
      worktreePath: typeof params.worktreePath === 'string' ? params.worktreePath : '',
      action: typeof params.action === 'string' ? params.action : '',
      effect: typeof params.effect === 'string' ? params.effect : '',
    });
    return { approved: verdict.approved, outcome: verdict.outcome };
  }

  if (method === 'fanout.spawnWorkspace') {
    // J1 §2 ③ — fan-out 태스크의 전용 워크스페이스 + 에이전트 페인 스폰. main의
    // FanOutService가 sendToRenderer로 호출한다. mcp.claimWorkspace와 동형이나
    // cwd=worktreePath + initialCommand(프롬프트 파일 치환)를 추가로 싣는다. 실제
    // workspaceId를 회수 반환(핸드셰이크 C3). 사람 포커스를 훔치지 않는다(이전 활성
    // 복원). 워크스페이스 트리 정본은 렌더러라 이 경로가 정본 우회 없는 스폰이다.
    const previousActiveId = store.activeWorkspaceId;
    const name = typeof params.name === 'string' && params.name.length > 0 ? params.name : undefined;
    const cwd = typeof params.cwd === 'string' ? params.cwd : '';
    const initialCommand = typeof params.initialCommand === 'string' ? params.initialCommand : '';
    // T2 — per-task env from main (WMUX_TASK_PORT). String values only; the
    // workspace profile's own env still applies underneath (withWorkspaceProfile).
    const taskEnv: Record<string, string> = {};
    if (params.env !== null && typeof params.env === 'object' && !Array.isArray(params.env)) {
      for (const [k, v] of Object.entries(params.env as Record<string, unknown>)) {
        if (typeof v === 'string') taskEnv[k] = v;
      }
    }

    // Per-task orchestrator role → the agent + model the OPERATOR bound to that
    // role in Settings. main sends the role name only; the bindings live here
    // (they are UI state), and the rewrite goes through the same
    // applyRoleBinding path a human-opened pane uses — so a fan-out task honours
    // "Reviewer runs codex --model o3" exactly like a hand-launched one. An
    // unknown or unbound role is a silent no-op: the task still launches on the
    // default command rather than failing over a preference.
    const role = sanitizeOrchRole(params.role);
    // A preset row or a caller's `agents[k]` arrives as data, never as a
    // command. It is re-validated HERE against the same closed table main used
    // (a renderer that trusted main's word would launch whatever a torn or
    // future caller put in the field) and then becomes a RoleBinding on the
    // unchanged path below. Invalid = the task fails; it is never launched on
    // the default agent instead of the one that was asked for.
    let agentChoice: FanoutAgentChoice | undefined;
    // A choice or a role naming no registry agent may name a custom agent.
    // main's approval snapshot is what runs; without one (another launcher),
    // main's current list is read first, so a task spawned before the startup
    // copy arrived still finds it.
    const named = (params.agentChoice as { agent?: unknown } | undefined)?.agent;
    // The role's binding as its approval showed it (fanoutTaskRoleBinding).
    const taskRoleBinding = role ? fanoutTaskRoleBinding(params, useStore.getState().orchestratorRoleBindings[role]) : undefined;
    const roleAgent = taskRoleBinding?.agent;
    const wanted = typeof named === 'string' ? named : roleAgent;
    if (!Array.isArray(params.customAgents) && wanted && !KNOWN_AGENT_STEMS.has(wanted) && !fanoutAgentSpec(wanted)) {
      try {
        const fresh = await window.electronAPI?.fanout?.getCustomAgents?.();
        if (fresh && Array.isArray(fresh.agents)) useStore.getState().setCustomAgents(fresh.agents);
      } catch {
        // the copy in the store is still used; the checks below decide
      }
    }
    const customAgents = fanoutLaunchCustomAgents(params.customAgents, useStore.getState().customAgents);
    if (params.agentChoice !== undefined) {
      // Main already refused a caller's own `agents[k]` naming a custom agent;
      // a preset row may name one, so the operator's list is passed here.
      const checked = validateFanoutAgentChoice(params.agentChoice, {
        allowUnattended: true,
        allowEffort: true,
        customAgents,
      });
      const normalized = checked.ok ? normalizeRoleBinding(fanoutChoiceBinding(checked.choice)) : undefined;
      if (!checked.ok || !normalized || normalized.agent !== checked.choice.agent || normalized.model !== checked.choice.model ||
        normalized.effort !== checked.choice.effort) {
        return { error: `fanout.spawnWorkspace: invalid agent choice — ${checked.ok ? 'normalization changed it' : checked.error}` };
      }
      agentChoice = checked.choice;
    }
    const roleBinding = agentChoice
      ? fanoutChoiceBinding(agentChoice)
      : taskRoleBinding;
    const extraAgents = agentChoice ? FANOUT_EXTRA_AGENT_STEMS : undefined;
    // An agent the swap cannot put in (a missing custom agent, or a fan-out-only
    // CLI bound to a role) would launch the default agent's line: the task
    // fails instead.
    if (roleBinding?.agent && unresolvedCustomAgent(roleBinding.agent, customAgents, extraAgents)) {
      return { error: `fanout.spawnWorkspace: "${roleBinding.agent}" is not an agent ${role ? `the ${role} role` : 'this task'} can launch, so the task was not launched` };
    }
    // Two steps, and BOTH are needed. applyRoleBinding (inside withRoleBinding
    // below) refuses to touch a command whose launcher differs from the
    // binding's agent — right for a line a human typed, wrong here, where wmux
    // assembled `<agent> "$(cat …)"` itself and a Reviewer→codex binding exists
    // precisely so review tasks run on codex. Without the swap first, the stem
    // mismatch made the whole binding inert: no agent change AND no model flag.
    // F15 — main prefixed the line with the model-env marker (shared/workerLaunch)
    // so a worker cannot inherit the operator's shell-exported ANTHROPIC_MODEL.
    // It has to come OFF before the role rewrite: both steps below gate on the
    // command's first token, and a marker in front of the launcher makes the stem
    // unrecognisable — the binding's agent AND its model would be dropped without
    // a word. It goes back on afterwards, and only if the rewritten command still
    // names no model of its own, which is the decision main could not make (it
    // cannot see the bindings — an unbound role, or one bound to an agent with no
    // model, injects nothing).
    const { marker, command: bareCommand } = splitModelEnvMarker(initialCommand);
    const swap = applyRoleAgent(bareCommand, roleBinding, {
      ...(extraAgents ? { extraAgents } : {}),
      ...(customAgents.length ? { customAgents } : {}),
    });
    // A preset row / agents[k] is a promise about WHICH CLI runs. A refused
    // swap would launch the default claude line instead, so the task fails —
    // before any workspace exists — rather than run on an agent nobody chose.
    if (agentChoice && !swap.changed && commandLauncherStem(swap.command) !== agentChoice.agent) {
      return {
        error: `fanout.spawnWorkspace: could not launch ${agentChoice.agent} for this task${swap.note ? ` — ${swap.note}` : ''}`,
      };
    }
    if (swap.note) {
      // A refusal (unknown agent, or flags that would not survive the swap) is
      // fail-soft — the task still launches, so the reason must be visible
      // somewhere rather than silently discarded.
      console.warn('[wmux:role-binding] fan-out agent not swapped', { role, note: swap.note });
    }

    // agy stops on its "Do you trust…" screen in any folder it has not been told
    // to trust, and a fresh task worktree never is. Main lists THIS folder in
    // agy's trustedWorkspaces (only while this spawn is in flight). Done here,
    // before addWorkspace: nothing may await between that and pty.create. The
    // launcher is final after the swap (later steps only add flags). A failure
    // is not fatal — agy's own screen is then the fallback.
    if (cwd && commandLauncherStem(swap.command) === 'agy' && launchRefusesPositionalPrompt(swap.command)) {
      // Never trust a folder for a launch agy will reject anyway.
      console.warn('[wmux:fanout] agy line has no prompt flag; folder not pre-trusted', { cwd });
    } else if (cwd && commandLauncherStem(swap.command) === 'agy') {
      try {
        const trusted = await window.electronAPI.agentModels?.trustAgyFolder?.(cwd);
        if (trusted && !trusted.ok) {
          console.warn('[wmux:fanout] agy folder not pre-trusted', { cwd, reason: trusted.reason });
          // Off by default (opt-in setting): say so where the operator looks,
          // because the task now waits on agy's own trust screen.
          if (trusted.disabled) noteAgyTrustScreen();
        }
      } catch (err) {
        console.warn('[wmux:fanout] agy folder not pre-trusted', { cwd, err });
      }
    }

    // Who asked: main resolved it ONCE when the fan-out was requested
    // (fanout.resolveOrigin below) and sends the same origin with every task.
    // Never re-resolved against today's layout — the requesting pane may have
    // closed since, and its ptyId may belong to another pane by now.
    const fanoutOrigin = sanitizeFanoutOrigin(params.fanoutOrigin);
    // Another PC asked for this workspace (remote spawn). Strictly checked; a
    // value that is not exactly one is ignored rather than failing the spawn.
    const remoteSpawnedBy = parseRemoteSpawnedBy(params.remoteSpawnedBy);

    store.addWorkspace(name);
    const afterAdd = useStore.getState();
    const newWs = afterAdd.workspaces.find((w) => w.id === afterAdd.activeWorkspaceId);
    if (!newWs) {
      return { error: 'fanout.spawnWorkspace: workspace creation failed' };
    }
    const newWsId = newWs.id;
    const paneId = newWs.activePaneId;
    if (remoteSpawnedBy) afterAdd.setWorkspaceRemoteSpawnedBy(newWsId, remoteSpawnedBy);

    // Depth-1 lineage: main stamps this workspace as a task of its owner
    // INSIDE pty.create, before the PTY (and the agent) exists; a failed stamp
    // fails the create and the rollback below runs. No separate round-trip
    // here: an await between addWorkspace and pty.create would let the
    // empty-leaf funnel spawn a plain shell into this pane first.
    const fanoutTaskOf = typeof params.fanoutTaskOf === 'string' ? params.fanoutTaskOf : '';
    // A bot worker's single-use secret grant: passed to pty.create unchanged
    // (main resolves it there; it names no secret and holds no value).
    const secretGrant = fanoutTaskOf && typeof params.secretGrant === 'string' ? params.secretGrant : '';
    // The task launch this pane is for: passed to pty.create unchanged (main
    // records the pane as that launch's there).
    const rawLaunch = fanoutTaskOf ? params.fanoutLaunch as { taskId?: unknown; gen?: unknown } | undefined : undefined;
    const fanoutLaunch = rawLaunch && typeof rawLaunch.taskId === 'string' && typeof rawLaunch.gen === 'number'
      ? { taskId: rawLaunch.taskId, gen: rawLaunch.gen }
      : null;
    // Quick launch in the person's own checkout: nested in the sidebar under
    // the workspace it was started from, but NOT stamped as a fan-out task —
    // it must not count toward the fan-out cap or the depth rule.
    const nestUnder = !fanoutTaskOf && typeof params.nestUnder === 'string' ? params.nestUnder : '';
    // #1481 — lets the sidebar nest this workspace under its owner right away.
    if (fanoutTaskOf || nestUnder) useStore.getState().noteFanoutSpawn?.(newWsId, fanoutTaskOf || nestUnder, fanoutOrigin);

    // Unnested so the FINAL command is readable: the shell first (there
    // has to be a command to rewrite), then the role binding, then the marker
    // goes back on, and withWorkspaceProfile stays outermost so the profile's
    // env overlay lands on whatever command survived.
    // Resolved without a catalog: no await may sit between addWorkspace and
    // pty.create (above), and a task workspace made here has no shell of its
    // own, so this is the global default as before.
    const seeded = resolvePaneShell(
      {
        workspaceId: newWsId,
        cwd: cwd || undefined,
        ...(swap.command ? { initialCommand: swap.command } : {}),
        ...(Object.keys(taskEnv).length > 0 ? { env: taskEnv } : {}),
      },
      newWs.profile,
      useStore.getState().defaultShell,
      null,
    ).options;
    const roleBoundRaw = withRoleBinding(seeded, roleBinding, role, extraAgents, customAgents);
    // Per-CLI flags the role rewrite has no notion of: codex's one-session trust
    // of the task folder, and a preset row's unattended flags (non-claude).
    const roleBound =
      agentChoice && roleBoundRaw.initialCommand
        ? {
            ...roleBoundRaw,
            initialCommand: applyFanoutAgentFlags(
              roleBoundRaw.initialCommand,
              agentChoice,
              cwd,
              window.electronAPI?.platform ?? 'darwin',
              customAgents,
            ),
          }
        : roleBoundRaw;
    // Worker permission mode + allow-list, AFTER the role rewrite: only then is
    // the final launcher known (a binding may have swapped claude for codex,
    // which rejects these flags), and only then can a permission flag the
    // binding's args added be replaced rather than doubled.
    const workerMode = isFanoutWorkerPermissionMode(params.workerPermissionMode)
      ? params.workerPermissionMode
      : undefined;
    const bound =
      workerMode && roleBound.initialCommand
        ? { ...roleBound, initialCommand: applyWorkerPermissionFlags(roleBound.initialCommand, workerMode, [], params.workerCanFanOut === true) }
        : roleBound;
    // A mode the final launcher cannot be held to (manual on an agent with no ask flag) starts nothing.
    const modeRefusal = workerMode && roleBound.initialCommand ? workerModeRefusal(roleBound.initialCommand, workerMode) : null;
    if (modeRefusal) {
      const rollback = useStore.getState();
      rollback.removeWorkspace(newWsId);
      rollback.setActiveWorkspace(previousActiveId);
      return { error: `fanout.spawnWorkspace: ${modeRefusal}` };
    }
    // `bound.initialCommand` stays undefined for the "environment only" launch,
    // and it has to: withWorkspaceProfile fills a MISSING command from the
    // profile's defaultPaneCommand, and an empty string is not missing.
    const remarked = bound.initialCommand
      ? reattachModelEnvMarker(marker, bound.initialCommand, seeded.shell)
      : { command: bound.initialCommand, dropped: undefined };
    if (remarked.dropped) {
      // Losing the neutralisation silently is how the operator's shell wins
      // again with nobody noticing, so name the reason it came off.
      console.warn('[wmux:worker-launch] model-env marker dropped', { role, reason: remarked.dropped });
    }
    const createOptions = {
      ...withWorkspaceProfile(
        remarked.command === bound.initialCommand ? bound : { ...bound, initialCommand: remarked.command },
        // profile.startupCwd = worktreePath 힌트(§1 — 초기 편의). split 상속에
        // 밀리는 tolerant 힌트라 방어가 아니라 편의로만 계상한다.
        { ...newWs.profile, startupCwd: cwd || newWs.profile?.startupCwd },
      ),
      // A pane another PC asked for: main stamps it (depth 1) inside the create, before the agent starts.
      ...(remoteSpawnedBy ? { remoteSpawnOf: remoteSpawnedBy.hostId } : {}),
    };
    // The line that will really be typed into the pane — after the role rewrite,
    // after the marker decision, and after the profile has had its say.
    const launchCommand = createOptions.initialCommand ?? '';

    // The empty-leaf funnel must not start a shell in the leaf this spawn is
    // about to fill (reservedLeaves.ts); released once the worker is in it,
    // or the workspace is rolled back.
    const releaseLeaf = reserveLeaf(paneId);
    let ptyId: string;
    try {
      const created = await window.electronAPI.pty.create(
        fanoutTaskOf ? { ...createOptions, fanoutTaskOf, ...(fanoutOrigin ? { fanoutOrigin } : {}), ...(secretGrant ? { secretGrant } : {}), ...(fanoutLaunch ? { fanoutLaunch } : {}) } : createOptions,
      );
      ptyId = created.id;
    } catch (err) {
      const rollback = useStore.getState();
      rollback.removeWorkspace(newWsId);
      rollback.setActiveWorkspace(previousActiveId);
      releaseLeaf();
      return { error: `fanout.spawnWorkspace: PTY create failed — ${err instanceof Error ? err.message : String(err)}` };
    }

    const afterPty = useStore.getState();
    const freshWs = afterPty.workspaces.find((w) => w.id === newWsId);
    if (!freshWs || !findPaneById(freshWs.rootPane, paneId)) {
      try { await window.electronAPI.pty.dispose(ptyId); } catch { /* best-effort */ }
      afterPty.removeWorkspace(newWsId);
      afterPty.setActiveWorkspace(previousActiveId);
      releaseLeaf();
      return { error: 'fanout.spawnWorkspace: pane disappeared during PTY creation' };
    }
    afterPty.addSurface(paneId, ptyId, '', cwd, newWsId);
    releaseLeaf();
    if (remoteSpawnedBy) useStore.getState().pushToast({ level: 'info', message: remoteSpawnToastMessage(remoteSpawnedBy) });

    // 포커스 복원 — fan-out 스폰이 사람 화면을 훔치지 않는다. 아래 role 스탬프
    // 앞에 둔다: setRole은 IPC 왕복이고, 그 사이 사용자 화면이 새 워크스페이스에
    // 붙들려 있으면 N개 태스크마다 화면이 끌려간다.
    useStore.getState().setActiveWorkspace(previousActiveId);

    // Stamp the role on the pane itself, not just on the launch command. It is
    // what the Fleet list shows, and it is what a line the orchestrator later
    // types into this pane re-derives its model enforcement from. Best-effort:
    // the task is already running, so a metadata write that fails must not fail
    // the spawn.
    if (role) {
      try {
        await window.electronAPI.metadata.setRole(paneId, newWsId, role);
      } catch {
        /* the task is spawned; a missing role label is not worth failing it */
      }
    }

    // Hand back the command that ACTUALLY launched, not the one main assembled.
    // main stores this as the re-fire material, and a re-fire that replayed the
    // pre-binding string would quietly drop the role's agent and model — the
    // task would come back on the default (expensive) one with nothing said.
    // It carries the model-env marker exactly as launched, so main can tell
    // whether the neutralisation survived when it reports a stuck worker.
    // `paneId`: the new pane, for a remote spawn's link endpoint.
    return { workspaceId: newWsId, ptyId, paneId, initialCommand: launchCommand, ...(fanoutOrigin ? { fanoutOrigin } : {}) };
  }

  // -------------------------------------------------------------------------
  // surface.*
  // -------------------------------------------------------------------------

  if (method === 'surface.list') {
    const targetWsId = typeof params.workspaceId === 'string' ? params.workspaceId : store.activeWorkspaceId;
    const ws = store.workspaces.find((w) => w.id === targetWsId);
    if (!ws) return [];
    // Search ALL leaf panes, not just active — so MCP can find browser surfaces anywhere
    //
    // #977 — stashed panes are OPT-IN. Membership of a default list response is
    // not a forward-compatible thing to change: an existing client that reads
    // this array as "what is on screen" would silently start acting on panes it
    // cannot see. Adding a FIELD is safe; changing who is in the array is not.
    const includeStashed = params.includeStashed === true;
    const stashedIds = new Set((ws.stashedPanes ?? []).map((e) => e?.pane?.id).filter(Boolean));
    const leaves = includeStashed ? getWorkspaceLeafPanes(ws) : findLeafPanes(ws.rootPane);
    // X1 cwd-staleness fix: the per-surface cwd (live-updated via OSC 7 /
    // prompt scrape through updateSurfaceCwd) is authoritative. The
    // workspace-level metadata cwd is whichever ACTIVE surface last changed
    // directory — using it first stamped that one path onto every surface
    // in the workspace, which is exactly the stale `surface_list` cwd bug.
    const liveCwd = ws.metadata?.cwd;
    const liveGitBranch = ws.metadata?.gitBranch;
    const surfaces = [];
    for (const leaf of leaves) {
      for (const s of leaf.surfaces) {
        // Part A: per-surface agent label so a workspace hosting >1 agent is
        // distinguishable without the buffer-fingerprint workaround (gap 3).
        const agent = store.surfaceAgent[s.ptyId];
        // A bot's own tab is listed, not where it is: an address can carry a
        // sign-in, and a page title what is behind one.
        const botTab = botOfBrowserPartition(s.browserPartition) !== null;
        surfaces.push({
          id: s.id,
          ptyId: s.ptyId,
          title: botTab ? 'Bot browser' : s.title,
          shell: s.shell,
          foregroundProgram: surfaceForegroundProgram(s, store.surfaceAgent, store),
          cwd: s.cwd || liveCwd,
          gitBranch: liveGitBranch,
          surfaceType: s.surfaceType || 'terminal',
          browserUrl: botTab ? undefined : s.browserUrl,
          paneId: leaf.id,
          // A stashed pane has no active tab ON SCREEN. Reporting its stored
          // activeSurfaceId as `isActive: true` would tell a client that a
          // surface nobody can see is the focused one.
          isActive: !stashedIds.has(leaf.id) && s.id === leaf.activeSurfaceId,
          agentName: surfaceForegroundProgram(s, store.surfaceAgent, store),
          agentStatus: agent?.status ?? null,
          // Always a boolean, never omitted: "key absent" and "false" must not
          // be the same wire shape, or a client has to guess whether it is
          // talking to a build that knows about stashing at all.
          stashed: stashedIds.has(leaf.id),
          ...(stashedIds.has(leaf.id)
            ? { stashedLiveness: stashedPaneLiveness(leaf) }
            : {}),
        });
      }
    }
    return surfaces;
  }

  if (method === 'surface.new') {
    // #236 family: honor an explicit workspaceId so a multi-agent caller opens
    // the surface in ITS OWN workspace, not whichever the user is viewing.
    // Fail CLOSED on an explicit-but-unknown id (never fall back to active —
    // that would open the terminal in the wrong agent's workspace).
    const requestedWsId =
      typeof params.workspaceId === 'string' && params.workspaceId.length > 0
        ? params.workspaceId
        : store.activeWorkspaceId;
    const ws = store.workspaces.find((w) => w.id === requestedWsId);
    if (!ws) {
      if (typeof params.workspaceId === 'string' && params.workspaceId.length > 0) {
        return { error: `surface.new: workspace "${requestedWsId}" not found` };
      }
      return { error: 'surface.new: no active workspace' };
    }

    const paneId = ws.activePaneId;
    const shell = typeof params.shell === 'string' ? params.shell : '';
    // #515: when the caller supplies no cwd, apply the same profile.startupCwd >
    // global startupDirectory fallback chain the Ctrl+T / palette paths use,
    // instead of spawning in home. An explicit caller cwd still wins.
    const cwd =
      typeof params.cwd === 'string' && params.cwd.length > 0
        ? params.cwd
        : resolveStartupCwd({ splitInheritsCwd: false, profile: ws.profile, startupDirectory: store.startupDirectory }) ?? '';

    // An explicit startup command (main's "Log in to Claude" tab) runs as a
    // plain user shell and replaces the workspace profile's default pane
    // command, as accountLogin.openTerminalTab's tab does: set before
    // withWorkspaceProfile, which keeps an initialCommand already present.
    const initialCommand = surfaceNewInitialCommand(params.initialCommand);
    if (initialCommand === null) return { error: 'surface.new: initialCommand must be a non-empty string' };
    const signIn = initialCommand !== undefined && params.signIn === true;
    const created = await window.electronAPI.pty.create(
      withWorkspaceProfile(
        {
          // The cwd goes through the shell resolver so a WSL share folder picks
          // the WSL shell, as Ctrl+T, splits and pane.split do. Main's sign-in
          // tab keeps the default shell, as accountLogin's tabs do.
          ...await withPaneShell({ shell: shell || undefined, cwd: cwd || undefined, workspaceId: ws.id }, signIn ? undefined : ws.profile, store.defaultShell),
          workspaceId: ws.id,
          ...(initialCommand ? { initialCommand, spawnKind: 'user-shell' as const } : {}),
          // Main's sign-in tab (factory.handler, `signIn`) stays out of the
          // worker fence, as accountLogin.openTerminalTab's does: the fence
          // would refuse it (no folder) or keep its login from the credential
          // files. Any other command follows the tab's own switch.
          ...(signIn ? { workerFence: false } : {}),
        },
        ws.profile,
      ),
    );
    const ptyId = created.id;

    // Re-read state after async gap — the pane may have been removed. Look up
    // the SAME workspace by id (NOT the active one, which may have changed).
    const freshAfterCreate = useStore.getState();
    const freshWsAfterCreate = freshAfterCreate.workspaces.find((w) => w.id === ws.id);
    if (!freshWsAfterCreate || !findPaneById(freshWsAfterCreate.rootPane, paneId)) {
      // Pane was removed during async gap — dispose the orphaned PTY
      try { await window.electronAPI.pty.dispose(ptyId); } catch { /* best-effort */ }
      return { error: 'pane was removed during PTY creation' };
    }
    // #515: adopt the cwd main actually spawned in (validated/home-fallback
    // applied) so the surface tracks its real dir and later splits seed correctly.
    freshAfterCreate.addSurface(paneId, ptyId, shell, created.cwd || cwd, ws.id, signIn ? { workerFence: false } : undefined);

    const fresh = useStore.getState();
    const freshWs = fresh.workspaces.find((w) => w.id === ws.id);
    if (!freshWs) return { ptyId };
    const pane = findPaneById(freshWs.rootPane, paneId);
    if (!pane || pane.type !== 'leaf') return { ptyId };
    const surface = pane.surfaces.find((s) => s.ptyId === ptyId);
    return surface
      ? { id: surface.id, ptyId: surface.ptyId, title: surface.title, shell: surface.shell, cwd: surface.cwd }
      : { ptyId };
  }

  if (method === 'surface.focus') {
    // surfaceIds are globally unique → resolve across ALL workspaces (mirrors
    // surface.close / pane.focus below), never the UI-active one. focusPaneSurface
    // sets the owning ws's active pane + surface atomically and is non-yank
    // (activeWorkspaceId is untouched), so a background agent can focus its own
    // surface without stealing the user's screen.
    const surfaceId = String(params.id ?? '');
    const owner = findOwningWorkspaceBySurface(store.workspaces, surfaceId);
    if (!owner) {
      // #977 — same split as pane.focus: focusing is positional.
      const ownedSurface = findOwnedSurface(store.workspaces, surfaceId);
      if (ownedSurface?.stashed) return paneStashedError('surface.focus', ownedSurface.leaf.id);
      return { error: `surface.focus: surface ${surfaceId} not found` };
    }
    store.focusPaneSurface(owner.ws.id, owner.leaf.id, surfaceId);
    return { ok: true };
  }

  if (method === 'pane.close') {
    // paneIds are globally unique → resolve across ALL workspaces (mirrors
    // surface.close), so an external caller can close a worker pane it created
    // (via pane.split) in its own background workspace. No active-ws fallback.
    const paneId = String(params.id ?? '');
    if (!paneId) return { error: 'pane.close: missing required param "id"' };

    // #977 — workspace-wide: a stashed pane is a legitimate close target. It is
    // an ADDRESS operation, and `pane.list({ includeStashed: true })` hands the
    // caller these ids — an API that lists something it then cannot close is
    // just a leak with extra steps.
    const owned = findOwnedPane(store.workspaces, paneId);
    if (!owned) {
      // Keep the branch case distinguishable from a genuinely unknown id: a
      // caller that passed a branch id has a real pane, just not a closable one,
      // and "not found" would send it hunting for the wrong problem.
      const isBranch = store.workspaces.some((w) => !!findPaneById(w.rootPane, paneId));
      return {
        error: isBranch
          ? `pane.close: pane ${paneId} is not a closable leaf`
          : `pane.close: pane ${paneId} not found`,
      };
    }
    const targetWs = owned.ws;

    // Confinement (#922 PR2). `pane.close` resolves across ALL workspaces by
    // design — an external caller cleaning up a worker pane it created — but a
    // CONFINED caller must not use that reach. This is a teardown: it disposes
    // the pane's PTYs, so a wrong target is a running session destroyed, not a
    // view that can be switched back. Stamped by MAIN, never caller-supplied.
    const closeConfine = readConfineWorkspaceId(params);
    if (closeConfine && targetWs.id !== closeConfine) {
      return { error: `pane.close: pane ${paneId} is outside the calling workspace` };
    }

    // Only leaf panes are closable, and never the root: closePane is a no-op for
    // the root pane (findParent returns null), so disposing its PTYs would orphan
    // live surfaces with dead PTYs (CodeRabbit). Reject non-leaf / root up front.
    const pane = owned.leaf;
    if (!owned.stashed && paneId === targetWs.rootPane.id) {
      return { error: 'pane.close: cannot close the root pane' };
    }
    const ptyIds = pane.surfaces.map((s) => s.ptyId).filter((p): p is string => !!p);
    // #1129 — remote-terminal surfaces carry no ptyId, so they are invisible
    // to the dispose loop below; collect them before the pane leaves the tree.
    const remoteSessions = collectPaneTreeRemoteSessions(pane);

    store.closePane(paneId, targetWs.id);
    destroyRemoteSessions(remoteSessions);

    for (const ptyId of ptyIds) {
      try { await window.electronAPI.pty.dispose(ptyId); } catch { /* best-effort */ }
    }
    return { ok: true };
  }

  if (method === 'pane.stash') {
    // #977 — the layout verb, exposed. Guards live in the slice (daemon
    // connection, last visible leaf, unmountable surface types) so the RPC and
    // the ✕-adjacent button cannot disagree about what is stashable.
    const paneId = String(params.id ?? '');
    if (!paneId) return { error: 'pane.stash: missing required param "id"' };
    const owned = findOwnedPane(store.workspaces, paneId);
    if (!owned) return { error: `pane.stash: pane ${paneId} not found` };
    const stashConfine = readConfineWorkspaceId(params);
    if (stashConfine && owned.ws.id !== stashConfine) {
      return { error: `pane.stash: pane ${paneId} is outside the calling workspace` };
    }
    if (owned.stashed) return { ok: true, stashed: true };
    const ok = store.stashPane(paneId, owned.ws.id);
    if (!ok) {
      // The slice already surfaced the specific reason as a toast to the human.
      // The agent gets the same information in the one form it can act on.
      return {
        error:
          `pane.stash: pane ${paneId} could not be stashed — it is the only visible pane, `
          + 'it is empty (no session to keep), the daemon is not connected, or it holds '
          + 'an editor/diff tab whose unsaved state the daemon ring cannot replay. '
          + 'Split another pane, reconnect, or close the non-terminal tab first.',
      };
    }
    return { ok: true, stashed: true };
  }

  if (method === 'pane.unstash') {
    // Idempotent by contract: this is the remedy named in every PANE_STASHED
    // error, and a remedy that errors when the situation is ALREADY fixed makes
    // the retry loop the caller was told to run fail on its second pass.
    const paneId = String(params.id ?? '');
    if (!paneId) return { error: 'pane.unstash: missing required param "id"' };
    const owned = findOwnedPane(store.workspaces, paneId);
    if (!owned) return { error: `pane.unstash: pane ${paneId} not found` };
    const unstashConfine = readConfineWorkspaceId(params);
    if (unstashConfine && owned.ws.id !== unstashConfine) {
      return { error: `pane.unstash: pane ${paneId} is outside the calling workspace` };
    }
    if (!owned.stashed) return { ok: true, stashed: false };
    const ok = store.unstashPane(paneId, owned.ws.id);
    if (!ok) return { error: `pane.unstash: pane ${paneId} could not be re-attached to the layout` };
    return { ok: true, stashed: false };
  }

  if (method === 'surface.close') {
    const surfaceId = String(params.id ?? '');

    // Surface ids are globally unique, so an explicit id is an unambiguous
    // target — search every workspace, not just the UI-active one. The old
    // active-only lookup made CLI/MCP closes of a background workspace's
    // surface fail with "surface not found" (see cli/utils.ts).
    // #977 — workspace-wide, same reasoning as pane.close: closing a tab is an
    // address operation, not a layout one.
    const ownedSurface = findOwnedSurface(store.workspaces, surfaceId);
    if (!ownedSurface) return { error: `surface ${surfaceId} not found` };
    const targetWs = ownedSurface.ws;
    const targetLeaf = ownedSurface.leaf;

    const surface = targetLeaf.surfaces.find((s) => s.id === surfaceId);
    const ptyId = surface?.ptyId;

    store.closeSurface(targetLeaf.id, surfaceId, targetWs.id);

    // #1129 — a remote-terminal surface has no ptyId, so the dispose below
    // would silently do nothing and leave the session running on the host.
    // Same semantics as the tab X and Ctrl+W: close destroys what this
    // desktop minted, never a session it is only viewing.
    destroySurfaceRemoteSession(surface);

    if (ptyId) {
      try {
        await window.electronAPI.pty.dispose(ptyId);
      } catch {
        // Best-effort: PTY may already be gone.
      }
    }

    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // pane.*
  // -------------------------------------------------------------------------

  if (method === 'agent.state') {
    if (typeof params.workspaceId !== 'string' || !params.workspaceId) return { error: 'Agent workspace required' };
    return pluginAgentSnapshot(store, params.workspaceId, params.includeActivity === true);
  }

  if (method === 'agent.state.all') {
    // Every local workspace by design; takes no workspace or activity param.
    return pluginAllAgentSnapshot(store);
  }

  if (method === 'fleet.triage') {
    // The Fleet overlay's own board (selectFleetBoard), so an agent is told
    // exactly what the human sees. The whole fleet unless a workspaceId narrows
    // it — never the active workspace: "who needs me?" is a fleet question.
    const scope = typeof params.workspaceId === 'string' ? params.workspaceId : undefined;
    const scopeError = fleetTriageScopeError(store, scope);
    if (scopeError) return { error: scopeError, retryable: false };
    // Bot workers are the Bots page's, never on the Fleet board (botTasks.ts).
    return buildFleetTriage(ownerFleetState(store), {
      workspaceId: scope,
      includeIdle: params.includeIdle === true,
    }, Date.now());
  }

  if (method === 'pane.list') {
    const targetWsId = typeof params.workspaceId === 'string' ? params.workspaceId : store.activeWorkspaceId;
    const ws = store.workspaces.find((w) => w.id === targetWsId);
    if (!ws) return [];
    const liveCwd = ws.metadata?.cwd;
    const liveGitBranch = ws.metadata?.gitBranch;
    // #977 — opt-in membership; see the surface.list note above.
    const includeStashed = params.includeStashed === true;
    const stashedIds = new Set((ws.stashedPanes ?? []).map((e) => e?.pane?.id).filter(Boolean));
    const leaves = includeStashed ? getWorkspaceLeafPanes(ws) : findLeafPanes(ws.rootPane);
    return leaves.map((l) => {
      // X1 cwd-staleness fix (same as surface.list): per-surface cwd is
      // authoritative; workspace metadata cwd is only the fallback.
      const firstSurface = l.surfaces.find((s) => s.surfaceType !== 'browser');
      const isStashed = stashedIds.has(l.id);
      return {
        id: l.id,
        // What the header shows (label or `w1-2(agent)`) and the unique
        // `#w1-2` address any pane-taking tool accepts in place of an id.
        ...paneNameFields(store.paneLabel, store.surfaceAgent, ws, l),
        surfaceCount: l.surfaces.length,
        foregroundProgram: paneForegroundProgram(l, store.surfaceAgent, store),
        active: !isStashed && l.id === ws.activePaneId,
        // Explicit boolean on every row — see surface.list.
        stashed: isStashed,
        // The pane's seat when the workspace is a company (the coordinator is
        // shown as the CEO). Main reads it to decide who marks a company task done.
        ...(ws.company ? { companySeat: companySeatOf(ws.company, l.id) } : {}),
        // The human sees "session ended" in the roster; an agent polling this
        // list must be able to see the same thing, or it will keep addressing a
        // pane whose session is gone.
        ...(isStashed ? { stashedLiveness: stashedPaneLiveness(l) } : {}),
        cwd: firstSurface?.cwd || liveCwd,
        gitBranch: liveGitBranch,
        metadata: l.metadata,
        // X8 — surface ptyIds so the main-side pane.list join (pane.rpc.ts) can
        // match a daemon supervised session to its pane. Additive; the text
        // CLI table and external readers that ignore unknown fields are
        // unaffected.
        surfacePtyIds: l.surfaces.map((s) => s.ptyId).filter((id): id is string => Boolean(id)),
        // #2398 — the pane's terminal has not started (its workspace was never
        // shown): not running and not dead. Its shell starts when the pane is
        // first shown, or on a raw terminal_send / terminal_send_key to it.
        ...(isPaneDeferred(store, l) ? { deferred: true } : {}),
        // Part A: per-surface agent labels for this leaf. A split pane can hold
        // more than one terminal surface; each detected agent is listed so the
        // pane is individually addressable (gaps 1/8).
        //
        // #1322 — a remote-terminal surface always has ptyId '' (createRemoteSurface,
        // shared/types.ts), so it can never match store.surfaceAgent, which is
        // keyed exclusively by LOCAL ptyIds. Left unhandled, this tool reports
        // agents: [] for a remote pane no matter how long a real agent has been
        // running on the host — the exact gap the sidebar's WorkspaceAgentRoster
        // already closed for its own listing (#1163, selectors/workspaceAgentRoster.ts)
        // by reading state.remoteWorkspaces instead of the ptyId map. This mirrors
        // that same lookup here so pane_list (the MCP-facing read) sees what the
        // sidebar already sees, instead of silently disagreeing with it.
        agents: l.surfaces.flatMap((s) => {
          if (s.surfaceType === 'remote-terminal') {
            const hostId = s.remoteHostId;
            const sessionId = s.remoteSessionId;
            if (!hostId || !sessionId) return [];
            // A stale entry (host unreachable) keeps its last snapshot for the
            // mirror but its agent status is frozen — same "no live metadata, no
            // row" rule as the roster, so a disconnected host cannot be reported
            // as a live or blocked agent indefinitely.
            const attached = store.remoteWorkspaces.find(
              (r) => r.hostId === hostId && !r.stale && r.panes.some((p) => p.sessionId === sessionId),
            );
            const pane = attached?.panes.find((p) => p.sessionId === sessionId);
            if (!pane?.agentName) return [];
            return [{
              ptyId: remoteAgentKey(hostId, sessionId),
              surfaceId: s.id,
              agentName: pane.agentName,
              agentStatus: pane.agentStatus ?? 'idle',
              // The host snapshot has no event channel: no transcript-derived
              // pending question, same as the roster's remote branch.
            }];
          }
          const a = store.surfaceAgent[s.ptyId];
          // pendingQuestion answers "is this pane blocked on me?" — a status of
          // 'waiting' alone can't, and reading the terminal to find out is what
          // makes an orchestrator mistake a printed question for pending input.
          // Omitted when there is none, so existing readers are unaffected.
          const q = store.surfacePendingQuestion[s.ptyId];
          // A hook-sourced stop publishes the question but carries no agent
          // identity, so a pane whose agent was never DETECTED would otherwise
          // drop out of this list entirely and take its question with it —
          // silently defeating the poll path for exactly the panes that need
          // it. Emit on either signal; the agent fields stay nullable.
          if (!a && !q) return [];
          return [{
            ptyId: s.ptyId,
            surfaceId: s.id,
            agentName: surfaceForegroundProgram(s, store.surfaceAgent, store),
            agentStatus: a?.status ?? null,
            ...(q ? { pendingQuestion: q } : {}),
          }];
        }),
      };
    });
  }

  if (method === 'pane.focus') {
    // paneIds are globally unique → resolve across ALL workspaces (mirrors
    // pane.close), never the UI-active one. focusPaneSurface is non-yank
    // (activeWorkspaceId untouched) so an external agent can focus a pane in its
    // own background workspace. The old direct setActivePane call silently
    // no-op'd for any non-active workspace yet still returned {ok:true} (false
    // success); resolve-then-error surfaces the miss via getResultError.
    const paneId = String(params.id ?? '');
    const ownerWs = findOwningWorkspace(store.workspaces, paneId);
    if (!ownerWs) {
      // #977 — distinguish "no such pane" from "alive but not in the layout".
      // A POSITION operation has nothing to act on for a stashed pane, but the
      // pane is right there and the caller can have it back for the asking, so
      // the refusal names the exact call that fixes it rather than reporting a
      // missing id the caller can see in pane.list.
      const owned = findOwnedPane(store.workspaces, paneId);
      if (owned?.stashed) return paneStashedError('pane.focus', paneId);
      return { error: `pane.focus: pane ${paneId} not found` };
    }
    // BYOB P4: an orchestrator brain is confined to its own workspace (the
    // §4.0 blast-radius invariant, generalized server-side — eng review P1).
    // `confineWorkspaceId` is stamped by MAIN from the VALIDATED commander
    // token binding (never caller-supplied): a brain focusing a pane it does
    // not own is refused instead of mutating another workspace's focus state.
    const confine = readConfineWorkspaceId(params);
    if (confine && ownerWs.id !== confine) {
      return { error: `pane.focus: pane ${paneId} is outside the calling workspace` };
    }
    // `revealWorkspace` is stamped by MAIN, only for a UI plugin approved for
    // agent.state.read.all (never caller-supplied): it may take the user to a
    // pane in another local workspace, through the same jump Fleet uses. Only
    // the workspaces that grant's snapshot covers: no bot worker, no remote PC.
    // Every other caller stays non-yank (focusPaneSurface below).
    if (params.revealWorkspace === true) {
      if (isShadowWorkspaceId(ownerWs.id) || !ownerFleetState(store).workspaces.some((w) => w.id === ownerWs.id)) {
        return { error: `pane.focus: pane ${paneId} is outside the calling workspace` };
      }
      const leaf = findPaneById(ownerWs.rootPane, paneId);
      if (!leaf || leaf.type !== 'leaf') return { error: `pane.focus: pane ${paneId} is not a focusable leaf` };
      activatePaneTarget(() => useStore.getState(), { workspaceId: ownerWs.id, paneId, surfaceId: leaf.activeSurfaceId });
      return { ok: true };
    }
    const ok = store.focusPaneSurface(ownerWs.id, paneId);
    if (!ok) return { error: `pane.focus: pane ${paneId} is not a focusable leaf` };
    return { ok: true };
  }

  if (method === 'pane.split') {
    // ─── Workspace scope + fail-closed (#236, mirrors pane.search) ───────
    // An external multi-agent caller passes `workspaceId` so the split lands
    // in the CALLING workspace, not whichever the user is currently viewing.
    // The human keybind / first-party CLI omit it → active workspace.
    const requestedWsId =
      typeof params.workspaceId === 'string' && params.workspaceId.length > 0
        ? params.workspaceId
        : store.activeWorkspaceId;
    const ws = store.workspaces.find((w) => w.id === requestedWsId);
    if (!ws) {
      // Fail CLOSED on an explicit-but-unknown workspaceId — never silently
      // fall back to the active ws (that would split the wrong agent's
      // workspace, the exact #236 bug). Unlike browser.open this method has no
      // requireWorkspaceId() MCP guard upstream, so the check lives here.
      if (typeof params.workspaceId === 'string' && params.workspaceId.length > 0) {
        return { error: `pane.split: workspace "${requestedWsId}" not found` };
      }
      return { error: 'pane.split: no active workspace' };
    }

    const direction =
      params.direction === 'vertical' ? 'vertical' : 'horizontal';

    // splitPane returns the exact new leaf id, so there is no need to diff the
    // empty-leaf set before/after (that heuristic could pick the wrong leaf if a
    // reentrant subscriber emptied another pane during the split's set()).
    const newPaneId = store.splitPane(ws.activePaneId, direction, ws.id);
    if (!newPaneId) return { error: 'pane.split: pane cap reached (max 20 per workspace)' };

    const afterSplit = useStore.getState();
    const splitWs = afterSplit.workspaces.find((w) => w.id === ws.id);
    if (!splitWs) return { ok: true }; // ws vanished in the async gap; split still happened

    // Active-ws split: the AppLayout empty-leaf funnel owns PTY creation (it
    // carries the full startup-cwd / project-seed / X8-supervision chain), so
    // we do NOT duplicate it here. The ptyId is only known after that async
    // create, hence it is omitted from the return for the active-ws path.
    if (splitWs.id === afterSplit.activeWorkspaceId) {
      return { ok: true, paneId: newPaneId };
    }

    // ─── Background-ws split: eager-spawn the PTY (#236 P0) ──────────────
    // The funnel is gated on the ACTIVE workspace (AppLayout effect dep =
    // activeWorkspace.id), so a pane split into a background ws would stay
    // surface-less — no terminal — until the user activates that workspace. An
    // external agent that splits-then-sends needs a live PTY immediately, so
    // spawn it here, mirroring surface.new's create + orphan-guard + adopt.

    // Same cwd precedence the funnel applies (split-inherited > profile
    // startupCwd > global startupDirectory > main-side homedir). Consume the
    // seed so a later activation's funnel can't double-create on this pane.
    const startupCwd = resolveStartupCwd({
      splitSeed: afterSplit.splitCwdSeed[newPaneId],
      splitInheritsCwd: afterSplit.splitInheritsCwd,
      profile: splitWs.profile,
      startupDirectory: afterSplit.startupDirectory,
    });
    if (afterSplit.splitCwdSeed[newPaneId]) afterSplit.clearSplitCwdSeed(newPaneId);

    // A workspace shell is checked against the detected shells first; the
    // funnel must not fill this leaf during that read if the workspace is
    // activated meanwhile (reservedLeaves.ts), as for a fan-out spawn.
    const releaseLeaf = splitWs.profile?.shell ? reserveLeaf(newPaneId) : () => undefined;
    let created: { id: string; shell?: string; cwd?: string };
    try {
      created = await withPaneShellThen(
        { workspaceId: splitWs.id, cwd: startupCwd || undefined },
        splitWs.profile,
        useStore.getState().defaultShell,
        (shellOptions) => window.electronAPI.pty.create(withWorkspaceProfile(shellOptions, splitWs.profile)),
      );
    } catch (err) {
      releaseLeaf();
      // The tree split already succeeded and is valid — surface the PTY failure
      // but do NOT roll back (the agent asked for the pane; the funnel will
      // backfill it if the ws is later activated).
      return {
        ok: true,
        paneId: newPaneId,
        ptyWarning: `pane.split: PTY create failed — ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Orphan guard (mirror surface.new / funnel): adopt the PTY only if the
    // pane still exists AND is still empty. If the user switched to the ws
    // mid-create and the funnel already filled it, dispose ours.
    const afterPty = useStore.getState();
    const freshWs = afterPty.workspaces.find((w) => w.id === splitWs.id);
    const livePane = freshWs ? findPaneById(freshWs.rootPane, newPaneId) : null;
    if (!livePane || livePane.type !== 'leaf' || livePane.surfaces.length > 0) {
      try { await window.electronAPI.pty.dispose(created.id); } catch { /* best-effort */ }
      releaseLeaf();
      return { ok: true, paneId: newPaneId };
    }
    const shellName = created.shell ? shellDisplayName(created.shell) : 'Terminal';
    afterPty.addSurface(newPaneId, created.id, shellName, created.cwd || '', splitWs.id);
    releaseLeaf();
    return { ok: true, paneId: newPaneId, ptyId: created.id };
  }

  if (method === 'surface.move') {
    // #3547 — move a tab to another pane, or split it off. Main validated the
    // shape and mapped it to a MoveTarget (pane.rpc.ts); the store runs the
    // move rules. Refusals are answered in English (agents read them), as
    // "surface.move: <reason>: <message>".
    const surfaceId = typeof params.surfaceId === 'string' ? params.surfaceId : '';
    const raw = params.target as
      | { kind?: MoveTarget['kind']; paneId?: unknown; strip?: SurfaceStrip; index?: number; edge?: DropEdge }
      | undefined;
    if (!surfaceId || !raw || typeof raw.paneId !== 'string') {
      return { error: 'surface.move: invalid: missing required params "surfaceId" and "target"' };
    }
    const owned = findOwnedSurface(store.workspaces, surfaceId);
    if (!owned) return { error: `surface.move: not-found: surface ${surfaceId} not found` };
    const moveConfine = readConfineWorkspaceId(params);
    if (moveConfine && owned.ws.id !== moveConfine) {
      return { error: `surface.move: cross-workspace: surface ${surfaceId} is outside the calling workspace` };
    }
    if (typeof params.workspaceId === 'string' && params.workspaceId !== owned.ws.id) {
      return { error: `surface.move: cross-workspace: surface ${surfaceId} is not in workspace ${params.workspaceId}` };
    }
    let target: MoveTarget;
    if (raw.kind === 'split' && raw.edge) {
      target = { kind: 'split', paneId: raw.paneId, edge: raw.edge };
    } else {
      // No strip given: the tab goes to the strip it already draws in.
      const surface = owned.leaf.surfaces.find((s) => s.id === surfaceId);
      const strip = raw.strip ?? surfaceStrip(surface?.surfaceType);
      target = { kind: 'pane', paneId: raw.paneId, strip, ...(typeof raw.index === 'number' && { index: raw.index }) };
    }
    // Quiet policy read (no toast: the caller is an agent, not the user).
    // Fail-safe like the menu path: an unreadable policy refuses the move.
    const ctx = await resolveMoveContext(owned.ws.id, surfaceId, target);
    const result = useStore.getState().moveSurface(owned.ws.id, surfaceId, target, ctx);
    if (!result.ok) {
      return { error: `surface.move: ${result.reason}: ${moveRefusalText(result.reason, ctx, (k) => en[k])}` };
    }
    // The pane now holding the tab (a split's new pane included), so the agent
    // can address it, as pane.split returns its new paneId.
    const movedWs = useStore.getState().workspaces.find((w) => w.id === owned.ws.id);
    const holder = movedWs ? findLeafBySurfaceId(movedWs.rootPane, surfaceId) : null;
    return { ok: true, ...(holder && { paneId: holder.id }) };
  }

  if (method === 'pane.resolveActiveLeaf') {
    // M0-b internal IPC: main asks the renderer to resolve the active leaf
    // pane for a workspace. Used when an external RPC caller omits `paneId`
    // and we need to forward the active selection to MetadataStore. Read-only
    // — does not write to paneSlice; only returns the current active leaf id
    // and the resolved workspaceId so the next write hits the right pane.
    //
    // This channel keeps MetadataStore as the sole metadata writer: the
    // renderer never sees the patch, it only answers "which leaf is active?".
    const wsId = typeof params.workspaceId === 'string' && params.workspaceId.length > 0
      ? params.workspaceId
      : store.activeWorkspaceId;
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) return { error: `pane.resolveActiveLeaf: workspace "${wsId}" not found` };
    const target = findPaneById(ws.rootPane, ws.activePaneId);
    if (!target || target.type !== 'leaf') {
      return { error: `pane.resolveActiveLeaf: active pane is not a leaf in workspace "${wsId}"` };
    }
    return { paneId: target.id, workspaceId: wsId };
  }

  if (method === 'pane.resolveName') {
    // `#w1-2` / `#backend` → ids. Searches every workspace (names are unique
    // across them) unless a workspaceId narrows it — a hosted caller always
    // arrives with its binding here. Answers only ids; the tool that asked
    // still routes and authorizes on those ids as if they had been typed.
    const name = typeof params.name === 'string' ? params.name : '';
    const scope = typeof params.workspaceId === 'string' && params.workspaceId.length > 0 ? params.workspaceId : undefined;
    const workspaces = scope ? store.workspaces.filter((w) => w.id === scope) : store.workspaces;
    return resolvePaneName(workspaces, store.paneLabel, store.surfaceAgent, name);
  }

  if (method === 'pane.liveIds') {
    // Internal main->renderer channel (no router entry): every pane that exists
    // right now, stashed ones included, for MetadataStore's label-uniqueness
    // check. Ids only — no labels, no layout.
    return { paneIds: store.workspaces.flatMap((w) => getWorkspaceLeafPanes(w).map((l) => l.id)) };
  }

  if (method === 'pane.validateWorkspace') {
    // M0-d follow-up (codex P1): main asks the renderer to confirm that a
    // caller-supplied `paneId` actually belongs to the caller's `workspaceId`.
    // MetadataStore is keyed by paneId only, so without this check an MCP
    // scoped to workspace A could pass B's paneId together with its own
    // workspaceId and quietly read/write B's metadata via the paneId-present
    // branch of `resolveTarget` in `pane.rpc.ts`. The renderer holds the
    // authoritative pane tree, so we ask it.
    //
    // Read-only — does not mutate paneSlice. Returns the authoritative
    // workspaceId on success so the handler can scope events even if the
    // caller omitted `workspaceId` (paneId-only legacy calls).
    const paneId = typeof params.paneId === 'string' ? params.paneId : '';
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (paneId.length === 0) {
      return { error: 'pane.validateWorkspace: paneId required' };
    }
    // When the caller passed an explicit workspaceId, we MUST scope the
    // lookup to it — otherwise we'd defeat the whole check (finding the
    // pane in another workspace and then claiming it belonged to the
    // caller's). When workspaceId is omitted, we scan every workspace so
    // a legacy paneId-only call still works.
    // #977 — workspace-wide. This gates pane metadata reads/writes, which are
    // ADDRESS operations: a stashed pane still has a label, a role and an owner,
    // and refusing them here would make a stashed pane's metadata unreachable
    // while its terminal stayed writable.
    const ws = workspaceId.length > 0
      ? store.workspaces.find((w) => w.id === workspaceId)
      : store.workspaces.find((w) => getWorkspaceLeafPanes(w).some((l) => l.id === paneId));
    if (!ws) {
      return {
        error: workspaceId.length > 0
          ? `pane.validateWorkspace: workspace "${workspaceId}" not found`
          : `pane.validateWorkspace: paneId "${paneId}" not in any workspace`,
      };
    }
    const target = getWorkspaceLeafPanes(ws).find((l) => l.id === paneId);
    if (!target) {
      return {
        error: `pane.validateWorkspace: leaf "${paneId}" not in workspace "${ws.id}"`,
      };
    }
    return { paneId, workspaceId: ws.id };
  }

  // M0-d: pane.setMetadata / pane.getMetadata / pane.clearMetadata handlers
  // were removed. After M0-b the main process routes those RPCs straight
  // through MetadataStore and never calls sendToRenderer for them, so these
  // branches were unreachable dead code. MetadataStore is the sole writer.

  if (method === 'pane.search') {
    const query = String(params['query'] ?? '');
    const regex = params['regex'] === true;
    if (query.length === 0) return { error: 'pane.search: empty query' };

    // ─── Tail bounding (perf root-fix P5) ────────────────────────────────
    // Default: scan only the NEWEST `searchTailLines` physical rows per
    // buffer (5,000) instead of up to 20k oldest-first. Callers that need
    // deeper history raise the param. normalizeSearchTailLines CLAMPS to the
    // 20k scan cap here, before every use — truncation checks against an
    // unclamped request would report `truncated:false` on partially-scanned
    // buffers (3-way review: Codex+GLM). Any pane whose buffer holds more
    // rows than the effective window reports `truncated: true`.
    const searchTailLines = normalizeSearchTailLines(params['searchTailLines']);

    // ─── Workspace scope (C1, decisions D9) ──────────────────────────────
    // External MCP callers pass `workspaceId` via T-D so the search is
    // scoped to the CALLING workspace, not whichever the user is currently
    // viewing in the UI. Internal renderer callers (SearchBar) omit
    // `workspaceId` and fall back to the active workspace.
    const requestedWsId =
      typeof params['workspaceId'] === 'string' && (params['workspaceId'] as string).length > 0
        ? (params['workspaceId'] as string)
        : store.activeWorkspaceId;
    const ws = store.workspaces.find((w) => w.id === requestedWsId);
    if (!ws) {
      // Validate explicitly so an external caller passing a stale/invalid
      // workspaceId gets a clear error instead of silently empty results.
      if (typeof params['workspaceId'] === 'string' && (params['workspaceId'] as string).length > 0) {
        return { error: `pane.search: workspace "${requestedWsId}" not found` };
      }
      return { error: 'pane.search: no active workspace' };
    }

    // Build ptyId → workspaceId reverse map (current ws only — D9, v1 scope='workspace')
    // and ptyId → paneId map for result tagging.
    const ptyToPaneId = new Map<string, string>();
    const ptyToSurfaceId = new Map<string, string>();
    // P2: per-surface display name = pane rename ?? auto name `w<ws>-<pane>(<agent>)`.
    // The renderer is authoritative for labels (paneLabel mirror) and ordinals
    // (layout state), so compute the resolved name here and ship it — the daemon
    // paneLabel is ignored. Each surface's own agent slug names its suffix.
    const ptyToPaneLabel = new Map<string, string>();
    const wsOrdinal = ws.wsOrdinal ?? 0;
    // Workspace-wide (#977) so a hit from a stashed pane is labelled with its
    // real pane, not left unattributed. Stashed panes have no mounted terminal
    // to search, so this only affects how results are named.
    const leaves = getWorkspaceLeafPanes(ws);
    for (const leaf of leaves) {
      const leafLabel = store.paneLabel[leaf.id];
      const paneOrdinal = leaf.ordinal ?? 0;
      for (const s of leaf.surfaces) {
        if (s.ptyId) {
          ptyToPaneId.set(s.ptyId, leaf.id);
          ptyToSurfaceId.set(s.ptyId, s.id);
          const autoName = computePaneAutoName(wsOrdinal, paneOrdinal, store.surfaceAgent[s.ptyId]?.slug);
          ptyToPaneLabel.set(s.ptyId, paneDisplayName(leafLabel, autoName));
        }
      }
    }

    const TOTAL_BUDGET = 200;
    let remainingBudget = TOTAL_BUDGET;
    const results: PaneSearchResult[] = [];
    let totalMatches = 0;
    // ─── Truncation tracking (I1) ────────────────────────────────────────
    // We can't know "true total" without re-scanning post-cap, so semantics
    // are: truncated=true iff the budget hit zero AND there were panes left
    // to scan (or the per-pane engine returned exactly `remainingBudget`
    // matches, signalling more were available). This is the closest honest
    // approximation without a second-pass scan.
    let truncated = false;

    // Snapshot registry keys to make mutation during iteration safe (N2).
    const ptyIds = Array.from(terminalRegistry.keys());
    // Keep only ptyIds that belong to the resolved workspace so the
    // "panes-left" check below is meaningful.
    const scannablePtyIds = ptyIds.filter((id) => ptyToPaneId.has(id));
    // Phase 3 hydrate-before-read: with hidden-pane retention on, a hidden
    // pane's xterm buffer can lag its PTY stream (retained backlog) or be
    // stale outright (dirty after overflow). Searching it would silently
    // return old output to agents. Hydration is a no-op for clean visible
    // panes and bounded for dirty ones (daemon resync ≤ scrollback lines).
    await Promise.all(scannablePtyIds.map((id) => hydrateTerminalForRead(id).catch(() => { /* per-pane best effort */ })));
    // Yield to the event loop between panes so a many-pane search can't hold
    // the renderer main thread for the whole sweep (one pane's ≤20k-row scan
    // is the max contiguous slice). MessageChannel, NOT setTimeout(0): timers
    // in a backgrounded window are throttled to ≥1s each, which would add
    // ~N seconds and blow the MCP RPC deadline — message ports are not.
    const yieldToEventLoop = (): Promise<void> =>
      new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          ch.port1.close();
          ch.port2.close();
          resolve();
        };
        ch.port2.postMessage(null);
      });
    for (let pIdx = 0; pIdx < scannablePtyIds.length; pIdx++) {
      const ptyId = scannablePtyIds[pIdx];
      if (remainingBudget <= 0) {
        // Budget exhausted before we got to this pane → more matches likely.
        truncated = true;
        break;
      }
      if (pIdx > 0) await yieldToEventLoop();
      const paneId = ptyToPaneId.get(ptyId);
      if (!paneId) continue; // belt-and-braces; filtered above already
      const term = terminalRegistry.get(ptyId);
      if (!term) continue; // unmounted between snapshot and read
      try {
        // Adapt xterm Buffer to SearchableBuffer (it already conforms structurally)
        const requestedBudget = remainingBudget;
        const liveBuffer = term.buffer.active as unknown as SearchableBuffer;
        // Older rows exist beyond the tail window → partial coverage, say so.
        if (liveBuffer.length > searchTailLines) truncated = true;
        const matches = searchInBuffer(
          liveBuffer,
          query,
          { regex, contextLines: 2, perBufferLineCap: 20_000, remainingBudget, tailRows: searchTailLines },
        );
        totalMatches += matches.length;
        for (const m of matches) {
          const label = ptyToPaneLabel.get(ptyId);
          const result: PaneSearchResult = {
            paneId,
            surfaceId: ptyToSurfaceId.get(ptyId)!,
            ptyId,
            lineIdx: m.lineIdx,
            physicalBaseY: m.physicalBaseY,
            text: m.text,
            contextBefore: m.contextBefore,
            contextAfter: m.contextAfter,
            ...(label !== undefined && { paneLabel: label }),
          };
          results.push(result);
          remainingBudget--;
          if (remainingBudget <= 0) break;
        }
        // If the engine returned EXACTLY the budget we gave it, more matches
        // may exist in this same buffer that were cut off — truncated.
        if (matches.length === requestedBudget && remainingBudget <= 0) {
          // There may also be unscanned panes after this — both flag as truncated.
          truncated = true;
        }
      } catch (err) {
        // SyntaxError from invalid regex — propagate as RPC error
        if (err instanceof SyntaxError) {
          return { error: `pane.search: invalid regex: ${err.message}` };
        }
        // Per-pane errors (e.g., disposed terminal): skip silently (N2)
      }
    }

    // ─── Cold-park fallback (TASK-9) ─────────────────────────────────────
    // Panes in this workspace whose terminals are unmounted (cold-parked) are
    // absent from terminalRegistry and were skipped above. Read their grid from
    // the daemon ring so they are still searched — a parked pane must not be a
    // silent miss (hard AC). Sequential (not Promise.all) so the shared budget
    // is honored and the daemon's concurrency-1 snapshot queue isn't stormed.
    const parkedPtyIds = Array.from(ptyToPaneId.keys()).filter((id) => !terminalRegistry.has(id));
    // Wall-clock deadline: each parked read can take seconds on the daemon's
    // concurrency-1 snapshot queue, and 3+ heavy panes would blow the outer 10s
    // MCP RPC timeout. Stop issuing reads past ~6s and report truncated rather
    // than let the whole search time out to empty.
    const PARKED_DEADLINE_MS = 6000;
    const parkedStart = Date.now();
    for (const ptyId of parkedPtyIds) {
      if (remainingBudget <= 0) { truncated = true; break; }
      if (Date.now() - parkedStart > PARKED_DEADLINE_MS) { truncated = true; break; }
      const paneId = ptyToPaneId.get(ptyId);
      if (!paneId) continue;
      // Request the tail window (bounded by the configured scrollback depth;
      // the daemon clamps to MAX_SCROLLBACK). A smaller-than-scrollback window
      // does NOT silently under-report: the window-full check below flags
      // `truncated: true` whenever older rows may exist beyond it — the exact
      // failure mode the old comment here warned about for a hard 5000 cap.
      const parkedTail = Math.min(store.scrollbackLines, searchTailLines);
      const read = await fetchParkedPaneRows(ptyId, parkedTail);
      if (!read) {
        // Legacy daemon / local mode / gone session: this parked pane could not
        // be read, so coverage is incomplete — flag truncated so callers know
        // the result set is partial rather than treating it as authoritative.
        truncated = true;
        continue;
      }
      // The daemon dropped oldest rows to fit the RPC frame → partial coverage.
      if (read.truncated) truncated = true;
      // Window came back full → older rows may exist beyond the tail request
      // (we can't see the parked buffer's true length; a shorter history
      // returns fewer rows and is NOT flagged).
      if (read.rows.length >= parkedTail && parkedTail < store.scrollbackLines) truncated = true;
      try {
        const requestedBudget = remainingBudget;
        // tailRows here too: the daemon answers a request for N rows with up
        // to N + a viewport (readText's `scrollback` is history capacity, and
        // generateTextSnapshot returns baseY + rows), so scanning everything
        // it returned would let a parked pane match rows that the SAME pane
        // mounted would exclude (Codex re-review). Bounding the scan to the
        // requested window keeps live and parked panes consistent.
        const matches = searchInBuffer(
          rowsToSearchableBuffer(read.rows),
          query,
          { regex, contextLines: 2, perBufferLineCap: 20_000, remainingBudget, tailRows: parkedTail },
        );
        totalMatches += matches.length;
        for (const m of matches) {
          const label = ptyToPaneLabel.get(ptyId);
          results.push({
            paneId,
            surfaceId: ptyToSurfaceId.get(ptyId)!,
            ptyId,
            lineIdx: m.lineIdx,
            physicalBaseY: m.physicalBaseY,
            text: m.text,
            contextBefore: m.contextBefore,
            contextAfter: m.contextAfter,
            ...(label !== undefined && { paneLabel: label }),
          });
          remainingBudget--;
          if (remainingBudget <= 0) break;
        }
        if (matches.length === requestedBudget && remainingBudget <= 0) {
          truncated = true;
        }
      } catch (err) {
        if (err instanceof SyntaxError) {
          return { error: `pane.search: invalid regex: ${err.message}` };
        }
        // Per-pane fallback errors — skip silently, same as the live path.
      }
    }

    const response: PaneSearchResponse = {
      resultShapeVersion: 1,
      results,
      truncated,
      totalMatches,
      workspaceId: ws.id, // C1: echo the RESOLVED workspace, not the active one.
    };
    return response;
  }

  // -------------------------------------------------------------------------
  // input.*
  // -------------------------------------------------------------------------

  // input.findOwnerWorkspace — returns the workspace that owns a given ptyId,
  // or null if no surface in any workspace is bound to that PTY. Main-side
  // validators use this to gate cross-workspace terminal access (defense
  // against PTY-id leaks bypassing the metadata-layer isolation).
  //
  // D2: also returns the owning paneId and its resolved role→model binding (if
  // any), so main's input.send rewrite can enforce the bound model without a
  // second round-trip. Both the role mirror (paneRole) and the operator binding
  // map (orchestratorRoleBindings) live in the renderer store, so the renderer
  // is the natural place to resolve the pair. Fields are additive — legacy
  // callers that read only `workspaceId` are unaffected.
  // Fan-out requester (#1575): main asks, once per fan-out and before any
  // approval or git work, which pane holds the caller's ptyId. Scoped to the
  // workspace main verified as the fan-out's owner: a pane found anywhere
  // else is not recorded as the requester. Renderer-only (sendToRenderer from
  // pipe/handlers/fanout.rpc.ts), never exposed on the pipe.
  if (method === 'fanout.resolveOrigin') {
    const ptyId = typeof params.ptyId === 'string' ? params.ptyId : '';
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (!ptyId || !workspaceId) return { origin: null };
    return { origin: originFromCaller(store, { kind: 'pane', ptyId }, workspaceId) ?? null };
  }

  if (method === 'input.findOwnerWorkspace') {
    const ptyId = typeof params.ptyId === 'string' ? params.ptyId : '';
    // #2398 — by surface, for a terminal that has not started (no pty yet):
    // the same workspace-wide answer main's surface lanes check.
    const surfaceId = typeof params.surfaceId === 'string' ? params.surfaceId : '';
    if (!ptyId && surfaceId) {
      const owner = store.workspaces.find((ws) => getWorkspaceLeafPanes(ws).some((leaf) => leaf.surfaces.some((s) => s.id === surfaceId)));
      return { workspaceId: owner?.id ?? null };
    }
    if (!ptyId) return { workspaceId: null };
    // #977 — workspace-wide. This is the gate main uses for input.send, so a
    // visible-tree walk would reject writes to a stashed agent as "PTY not
    // owned by workspace … cross-workspace terminal access is not allowed" —
    // a false SECURITY refusal about a pane the workspace does own. Writing is
    // an address operation; the PTY is alive and stdin needs no position.
    for (const ws of store.workspaces) {
      const leaves = getWorkspaceLeafPanes(ws);
      for (const leaf of leaves) {
        for (const s of leaf.surfaces) {
          if (s.ptyId === ptyId) {
            const role = store.paneRole[leaf.id];
            const binding = role ? normalizeRoleBinding(store.orchestratorRoleBindings[role]) : undefined;
            return {
              workspaceId: ws.id,
              paneId: leaf.id,
              ...(binding ? { roleBinding: binding } : {}),
            };
          }
        }
      }
    }
    return { workspaceId: null };
  }

  if (method === 'surface.ensurePty') {
    // #2398 (owner decision §6-6) — main asks this before a raw terminal write
    // (input.send / input.sendKey) to a pane whose shell has not started:
    // start it, then answer its ptyId. Reads never come here.
    // By ptyId (main, after its access check on an explicit target): a pty
    // left suspended while its pane is hidden is promoted first, except for
    // a stop key (`promote: false`), which only attaches a live session.
    if (typeof params.ptyId === 'string' && params.ptyId.length > 0) return ensurePtyStarted(params.ptyId, params.promote !== false);
    const surfaceId = typeof params.surfaceId === 'string' ? params.surfaceId : '';
    if (!surfaceId) return { error: 'surface.ensurePty: surfaceId or ptyId is required' };
    const workspaceId = typeof params.workspaceId === 'string' && params.workspaceId.length > 0 ? params.workspaceId : undefined;
    return ensureSurfacePty(surfaceId, workspaceId);
  }

  if (method === 'input.readScreen') {
    // Workspace scoping: external MCP callers MUST pass workspaceId so reads
    // can't be hijacked into whichever workspace the user happens to focus.
    // Internal callers may omit it and fall back to the active workspace.
    const callerWsId =
      typeof params.workspaceId === 'string' && params.workspaceId.length > 0
        ? params.workspaceId
        : store.activeWorkspaceId;

    let ptyId: string | null = typeof params.ptyId === 'string' ? params.ptyId : null;
    if (!ptyId) {
      const ws = store.workspaces.find((w) => w.id === callerWsId);
      if (ws) {
        const activePane = findPaneById(ws.rootPane, ws.activePaneId);
        if (activePane && activePane.type === 'leaf') {
          const surface = activePane.surfaces.find(
            (s) => s.id === activePane.activeSurfaceId,
          );
          ptyId = surface?.ptyId ?? null;
          // #2398 — a terminal whose shell has not started (its pane was never
          // shown, or its suspended session was left suspended while hidden)
          // is not running, and it is not dead either. A read never starts
          // it; a raw write does (main's input.send, via surface.ensurePty).
          if (surface && isSurfaceDeferred(store, surface)) {
            return { ptyId: surface.ptyId || '', text: '', deferred: true, deferredSurfaceId: surface.id };
          }
        }
      }
    } else if (typeof params.workspaceId === 'string' && params.workspaceId.length > 0) {
      // Caller passed both — validate the PTY belongs to that workspace.
      const targetWs = store.workspaces.find((w) => w.id === callerWsId);
      // #977 — workspace-wide. A stashed pane's PTY is alive in the daemon and
      // reading it needs no coordinates, so a visible-tree check here would
      // reject a legitimate read with a FALSE security message ("not in
      // workspace") about a pane the workspace owns. The ownership boundary is
      // unchanged: still this workspace's own leaves, just all of them.
      const owned =
        targetWs &&
        getWorkspaceLeafPanes(targetWs).some((leaf) =>
          leaf.surfaces.some((s) => s.ptyId === ptyId),
        );
      if (!owned) {
        return {
          error: `input.readScreen: PTY "${ptyId}" not in workspace "${callerWsId}"`,
        };
      }
    }
    if (!ptyId) return { ptyId: null, text: '' };

    const raw = params as Record<string, unknown>;
    // Internal (#1595): end at the cursor row instead of the last screen row,
    // for a probe that measures positions up from the cursor (the submit
    // receipt's composer check). Not exposed as an MCP parameter.
    const endAtCursor = raw.endAtCursor === true;
    // Rows the read returned from below the cursor. A live TUI draws them (an
    // option picker's other choices); after it exits they may be leftovers.
    const below = (n: number) => (n > 0 ? { rowsBelowCursor: n } : {});

    const terminal = terminalRegistry.get(ptyId);
    // #2398 — a suspended session its hidden pane attached without promoting
    // has no screen to read yet (not running, and not dead), and the read
    // must not hydrate it: hydrating reattaches.
    const deferredRead = !!store.ptyDeferredById?.[ptyId];
    // Internal attention probe: a settled current grid only. Never substitute
    // scrollback, a parked frame, or a best-effort hydration after a timeout.
    if (raw.approvalScreen === true) {
      if (!terminal || typeof params.ptyId !== 'string' || deferredRead) return null;
      const { cols, rows } = terminal;
      const settled = await hydrateTerminalForRead(ptyId).catch(() => false);
      if (!settled || terminalRegistry.get(ptyId) !== terminal || terminal.cols !== cols || terminal.rows !== rows) return null;
      const buffer = terminal.buffer.active;
      const screenRows = Array.from({ length: rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '');
      return { ptyId, approvalScreen: true, rows: screenRows, cols, rowCount: rows };
    }
    if (deferredRead) return { ptyId, text: '', deferred: true };
    if (!terminal) {
      // Cold-park fallback (TASK-9): the pane's terminal is unmounted (parked).
      // Read its grid from the daemon ring instead of returning empty — an agent
      // reading a parked pane must see its content, not a silent blank.
      const wantsFull = raw.full_scrollback === true;
      const rawTailP = raw.tail_lines;
      const capP =
        typeof rawTailP === 'number' && Number.isFinite(rawTailP) && rawTailP > 0
          ? Math.floor(rawTailP)
          : DEFAULT_READ_TAIL_LINES;
      // Request only as deep as the read needs: a bounded tail read fetches
      // `capP` rows, not the whole configured scrollback — avoids the big daemon
      // payload for the common case. full_scrollback opts into the full depth.
      const depth = wantsFull ? store.scrollbackLines : capP;
      // Internal: main's folder-trust check asks which reads came from the
      // daemon ring rather than a live terminal (not an MCP parameter).
      const parkedTag = raw.markParked === true ? { parked: true } : {};
      // Main's approval gate decides from this read whether to type into the
      // pane, so its read parses the whole ring, never the daemon's tail.
      const read = await fetchParkedPaneRows(ptyId, depth, { wholeRing: raw.markParked === true });
      if (!read) return { ptyId, text: '', ...parkedTag }; // legacy daemon / local / gone
      let texts = read.rows.map((r) => r.text);
      // A legacy daemon sends no count; then nothing is dropped or reported.
      let parkedBelow = read.rowsBelowCursor ?? 0;
      if (endAtCursor && parkedBelow > 0) {
        texts = texts.slice(0, texts.length - parkedBelow);
        while (texts.length > 0 && texts[texts.length - 1] === '') texts.pop();
        parkedBelow = 0;
      }
      if (wantsFull) {
        // full_scrollback promises the ENTIRE backlog — if the daemon dropped
        // oldest rows to fit the RPC frame, surface truncated so the caller
        // doesn't read partial history as complete (callRpc serializes the whole
        // result object, so the field reaches the agent).
        return { ptyId, text: texts.join('\n'), ...below(Math.min(parkedBelow, texts.length)), ...terminalReadCoverage(read.bufferType), ...(read.truncated && { truncated: true }), ...parkedTag };
      }
      // Bounded tail read: only the last capP rows were requested, so older
      // history missing is by design, not a truncation to report.
      const tail = texts.slice(-capP);
      return { ptyId, text: tail.join('\n'), ...below(Math.min(parkedBelow, tail.length)), ...terminalReadCoverage(read.bufferType), ...parkedTag };
    }

    // Phase 3 hydrate-before-read — see pane.search above. Agents reading a
    // hidden pane must see its live state, not a retention-stale buffer.
    // Internal `noHydrate` (a delivery's submit receipt, polled several times a
    // second): read the buffer as it is; resyncing a hidden pane with a large
    // ring on every poll wedged the renderer (#2993).
    // Such a read of a pane whose output is held back (hidden) or must be
    // resynced answers no screen: a stale composer is no evidence for a retried
    // Enter.
    if (raw.noHydrate === true) {
      if (isTerminalRetained(terminal) || isTerminalDirty(terminal)) return { ptyId, text: '' };
    } else {
      await hydrateTerminalForRead(ptyId).catch(() => { /* best effort */ });
    }

    // Read cost is bounded by DEFAULT unless the caller opts into the full
    // scrollback. RCA (2026-07-14 orchestrator lag): the old path always walked
    // the WHOLE buffer (0..baseY+cursorY, up to scrollbackLines=10,000 rows)
    // synchronously on the renderer thread, and even an explicit `tail_lines`
    // only trimmed the RESULT — the expensive walk still ran. An orchestrator
    // that bursts terminal_read then pinned the render thread and starved
    // input/switch/paint ("terminal read 폭발할때"). Now:
    //   - full_scrollback:true → the exact whole-buffer read (old behavior),
    //   - tail_lines:N         → the last N rows, read in O(N),
    //   - neither              → the last DEFAULT rows, read in O(DEFAULT).
    // The bounded reader never walks past its window, so a 10k-row backlog costs
    // the same as a fresh pane.
    const coverage = terminalReadCoverage(terminal.buffer.active.type);
    const fullScrollback = raw.full_scrollback === true;
    if (fullScrollback) {
      // Explicit opt-in to the exact, unbounded read (walk 0..last screen row).
      const lines = readPtyBufferLines(ptyId, { endAtCursor });
      return { ptyId, text: lines.join('\n'), ...below(endAtCursor ? 0 : rowsBelowCursor(ptyId, lines.length)), ...coverage };
    }
    const rawTail = raw.tail_lines;
    const cap =
      typeof rawTail === 'number' && Number.isFinite(rawTail) && rawTail > 0
        ? Math.floor(rawTail)
        : DEFAULT_READ_TAIL_LINES;
    const lines = readPtyBufferTail(ptyId, cap, { endAtCursor });
    return { ptyId, text: lines.join('\n'), ...below(endAtCursor ? 0 : rowsBelowCursor(ptyId, lines.length)), ...coverage };
  }

  if (method === 'input.getActivePtyId') {
    const ws = store.workspaces.find((w) => w.id === store.activeWorkspaceId);
    if (!ws) return { ptyId: null };
    const activePane = findPaneById(ws.rootPane, ws.activePaneId);
    if (!activePane || activePane.type !== 'leaf') return { ptyId: null };
    const surface = activePane.surfaces.find(
      (s) => s.id === activePane.activeSurfaceId,
    );
    return { ptyId: surface?.ptyId ?? null };
  }

  // -------------------------------------------------------------------------
  // meta.*
  // -------------------------------------------------------------------------

  if (method === 'meta.setStatus') {
    const text = String(params.text ?? '');
    store.updateWorkspaceMetadata(store.activeWorkspaceId, { status: text });
    return { ok: true };
  }

  if (method === 'meta.setProgress') {
    const value = typeof params.value === 'number' ? params.value : Number(params.value ?? 0);
    store.updateWorkspaceMetadata(store.activeWorkspaceId, { progress: value });
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // browser.*
  // -------------------------------------------------------------------------

  if (method === 'browser.tabs') {
    return handleBrowserTabsRpc(params, {
      getState: () => useStore.getState(),
      openUrl: openUrlInBrowserPane,
    });
  }

  if (method === 'browser.open') {
    const targetWsId = typeof params.workspaceId === 'string'
      ? params.workspaceId
      : store.activeWorkspaceId;
    const url = typeof params.url === 'string' ? params.url : undefined;
    // Forward the partition only when the caller named one — the old reuse
    // path force-reset an unspecified partition to the default, remounting
    // the webview (the partition is part of BrowserPanel's key) and dropping
    // the login session.
    const partition = typeof params.partition === 'string' ? params.partition : undefined;

    // Shared open-or-reuse algorithm (terminal links / port badges use the
    // same one). focusPane:false keeps the user's terminal pane focused.
    // Reuse now actually navigates the webview (store write + navigate
    // event) — the old in-place setState only changed browserUrl, which the
    // mounted webview never reads.
    // #3123 — main's attested caller terminal (callerPaneOf), never the caller's own words.
    const sourcePtyId = typeof params.sourcePtyId === 'string' && params.sourcePtyId ? params.sourcePtyId : undefined;
    const result = openUrlInBrowserPane(url, {
      workspaceId: targetWsId,
      partition,
      focusPane: false,
      ...(params.newTab === true && { newTab: true }),
      ...(sourcePtyId && { sourcePtyId }),
    });

    if (!result.ok) {
      if (result.error === 'pane-cap') return { error: 'pane cap reached (max 20 per workspace)' };
      if (result.error === 'invalid-url') return { error: 'browser.open: invalid url (http/https only)' };
      return { error: 'no active workspace' };
    }
    return result.reused
      ? { ok: true, surfaceId: result.surfaceId, url: result.url, reused: true }
      : { ok: true, surfaceId: result.surfaceId, url: result.url };
  }

  if (method === 'browser.bot.closeTabs') {
    const partition = typeof params.partition === 'string' ? params.partition : '';
    if (!botOfBrowserPartition(partition)) return { error: 'browser.bot.closeTabs: not a bot browser profile' };
    return { ok: true, closed: closeBrowserTabsOfPartition(useStore.getState, partition) };
  }

  if (method === 'browser.session.applyProfile') {
    const partition = typeof params.partition === 'string' ? params.partition : '';
    if (!partition) return { error: 'browser.session.applyProfile: missing partition' };
    if (!isSelectableBrowserPartition(partition)) {
      return { error: 'browser.session.applyProfile: invalid partition' };
    }
    const surfaceId = typeof params.surfaceId === 'string' ? params.surfaceId : undefined;
    store.updateBrowserPartition(partition, surfaceId);
    return { ok: true, partition, ...(surfaceId && { surfaceId }) };
  }

  if (method === 'browser.close') {
    // Ownership policy lives in decideBrowserClose (browserTabs.ts) so it is
    // unit-testable without the whole renderer. #580: an explicit surfaceId is
    // scoped to the caller's workspace instead of searched across every one —
    // the old global search let any browser.navigate caller close another
    // workspace's browser by id. Absent caller identity it fails closed rather
    // than falling back to the UI-active workspace (contract §5).
    const decision = decideBrowserClose(params, store.activeWorkspaceId);
    if (decision.kind === 'reject') {
      return { error: decision.error };
    }

    if (decision.kind === 'bySurface') {
      if (isBotTabOutOfReach(store.workspaces, params)) return { error: 'browser.close: no browser surface found' };
      // Scoped, workspace-exact close through the same helper browser.tabs uses,
      // so a foreign or missing id fails identically and the last-surface pane
      // cascade (#143) is preserved.
      return closeBrowserTabInWorkspace(store, decision.workspaceId, decision.surfaceId)
        ? { ok: true }
        : { error: 'browser.close: no browser surface found' };
    }

    // byWorkspace: surfaceId-less "close the browser pane" convenience. Resolve
    // the first browser surface inside the routed workspace only — never reach
    // into another workspace. Unchanged legacy behavior (CLI `wmux browser close`).
    const ws = store.workspaces.find((w) => w.id === decision.workspaceId);
    if (!ws) return { error: 'browser.close: workspace not found' };
    let targetSurfaceId: string | null = null;
    // Workspace-wide (#977): a stashed pane's agent missing from the
    // ptyId → paneLabel map is a silent A2A misroute — this repo's most
    // expensive failure shape.
    for (const leaf of getWorkspaceLeafPanes(ws)) {
      // A tab of a bot's own profile is closed only by its name.
      const surface = leaf.surfaces.find((s) => s.surfaceType === 'browser' && !botOfBrowserPartition(s.browserPartition));
      if (surface) {
        targetSurfaceId = surface.id;
        break;
      }
    }
    if (!targetSurfaceId) {
      return { error: 'browser.close: no browser surface found' };
    }
    return closeBrowserTabInWorkspace(store, ws.id, targetSurfaceId)
      ? { ok: true }
      : { error: 'browser.close: no browser surface found' };
  }

  if (method === 'browser.navigate') {
    const url = typeof params.url === 'string' ? params.url : '';
    if (!url) return { error: 'browser.navigate: missing url' };
    // Security: block dangerous URL schemes that could execute code
    const normalizedUrl = url.trim().toLowerCase();
    if (
      normalizedUrl.startsWith('javascript:') ||
      normalizedUrl.startsWith('data:') ||
      normalizedUrl.startsWith('vbscript:') ||
      normalizedUrl.startsWith('file:') ||
      normalizedUrl.startsWith('blob:')
    ) {
      return { error: `browser.navigate: blocked URL scheme in "${url}"` };
    }
    const surfaceId = typeof params.surfaceId === 'string' ? params.surfaceId : undefined;
    if (isBotTabOutOfReach(store.workspaces, params)) return { error: `browser: surface ${surfaceId} not found or not a browser` };
    return handleBrowserNavigate(store, url, surfaceId);
  }

  // -------------------------------------------------------------------------
  // a2a.*
  // -------------------------------------------------------------------------

  if (method === 'a2a.resolve.identity') {
    // Resolve workspace from PTY workspace ID passed via env var
    const ptyWorkspaceId = typeof params.ptyWorkspaceId === 'string' ? params.ptyWorkspaceId : '';
    if (ptyWorkspaceId) {
      const ws = store.workspaces.find((w) => w.id === ptyWorkspaceId);
      if (ws) return { workspaceId: ws.id };
    }
    // Fallback: try to match by PID through surfaces' PTY IDs
    // (future: PTYManager could track PID→workspace mapping)
    return { workspaceId: '' };
  }

  if (method === 'a2a.whoami') {
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (!workspaceId) {
      return { error: 'a2a.whoami: workspaceId is required. Ensure WMUX_WORKSPACE_ID is set in the environment.' };
    }
    const ws = store.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return { error: `no workspace found for ${workspaceId}` };
    const base = {
      workspaceId: ws.id,
      name: ws.name,
      metadata: ws.metadata ?? {},
    };
    // Pane-level identity: when the MCP server forwarded our OWN verified ptyId
    // (senderPtyId — populated only on a verified PID-map hit), resolve which of
    // THIS workspace's panes is the caller and return its pane address + the
    // agent detected on that specific pane (ws.metadata.agentName is a single
    // ws-level aggregate that collapses N agents into one). resolveSelfPaneIdentity
    // is scoped to ws.rootPane's own leaves, so a forged/foreign ptyId yields null
    // and we degrade to the ws-level answer (never an error, never echoing a
    // client-supplied selector as trusted identity). Read-only: these fields grant
    // no capability — whoami output never flows into terminal routing.
    const rawSenderPtyId = typeof params.senderPtyId === 'string' ? params.senderPtyId : '';
    // Workspace-wide (#977). The ownership boundary — "this workspace's own
    // leaves" — is what makes a forged/foreign ptyId fail closed, and that is
    // unchanged; what widens is the OWNED set, not the trust level.
    const leaves = getWorkspaceLeafPanes(ws);
    const self = resolveSelfPaneIdentity(
      leaves,
      (ptyId) => store.surfaceAgent[ptyId],
      rawSenderPtyId,
    );
    if (!self) return base;
    const selfLeaf = leaves.find((l) => l.id === self.paneId);
    return {
      ...base,
      ...self,
      ...(selfLeaf ? paneNameFields(store.paneLabel, store.surfaceAgent, ws, selfLeaf) : {}),
      // The name other agents see on this terminal's A2A messages.
      a2aName: a2aPartyName(ws, store.paneLabel, store.surfaceAgent, rawSenderPtyId, store.a2aTerminalNames),
    };
  }

  if (method === 'a2a.discover') {
    return {
      agents: store.workspaces.map((w) => {
        // null  → never registered skills (getAgentSkills returns null)
        // []    → registered, but explicitly empty
        // Distinguish the two instead of collapsing both to [] so a sender can
        // tell "this agent hasn't advertised yet" from "it has no skills".
        // null → never registered skills (getAgentSkills returns null); a
        // non-null array → registered (possibly empty). The AgentCard contract
        // (src/shared/types.ts) declares `skills: AgentSkill[]`, so `skills`
        // below is ALWAYS an array — the never-registered vs registered-empty
        // distinction rides the separate `skillsRegistered` boolean instead of
        // a contract-breaking null that crashes clients iterating agent.skills.
        const skills = store.getAgentSkills(w.id);
        const skillsRegistered = skills !== null;
        // Advisory liveness hint (③). Derived from store metadata — a live TUI
        // agent has an agentName AND an active agentStatus. ADVISORY ONLY:
        // never gate sending on this, it just lets a sender pre-check whether
        // the receiver is likely to react to a paste vs. needs the inbox poll.
        const live = isLiveTuiAgent(w.metadata);
        // Part A — per-pane agent labels (gaps 1/3/8). Each terminal surface in
        // the workspace becomes an addressable entry (paneId/surfaceId/ptyId)
        // carrying its detected agent (null when undetected). Clients that need
        // to talk to a SPECIFIC agent in a multi-agent workspace iterate
        // `panes` and address `a2a_task_send` with the surface_id/pane_id; the
        // ws-level fields below stay for back-compat single-agent callers.
        const panes: Array<{
          paneId: string;
          surfaceId: string;
          ptyId: string;
          paneName: string;
          paneTag: string;
          agentName: string | null;
          agentStatus: string | null;
          paneTitle: string | null;
        }> = [];
        // Workspace-wide (#977): pane_list and a2a_discover are read side by
        // side as the same address source. A pane in one and not the other
        // reads as "it disappeared", and acting on that is a silent misroute.
        for (const leaf of getWorkspaceLeafPanes(w)) {
          const names = paneNameFields(store.paneLabel, store.surfaceAgent, w, leaf);
          for (const s of leaf.surfaces) {
            if (s.surfaceType === 'browser' || !s.ptyId) continue;
            const a = store.surfaceAgent[s.ptyId];
            // #1018 — same source as the sidebar roster (#934): the surface's
            // own title, not the generic vendor `agentName`. A workspace running
            // several same-vendor sessions is otherwise indistinguishable to a
            // caller picking a pane from this list. Additive only — `agentName`
            // is unchanged for back-compat callers.
            const paneTitle = s.title?.trim() || null;
            panes.push({
              paneId: leaf.id,
              surfaceId: s.id,
              ptyId: s.ptyId,
              ...names,
              agentName: a?.name ?? null,
              agentStatus: a?.status ?? null,
              paneTitle,
            });
          }
        }
        return {
          name: w.name,
          description: w.metadata?.agentName ?? w.name,
          url: w.id,
          version: '1.0',
          capabilities: { stateTransitionHistory: true },
          skills: skills
            ? skills.map((s) => (typeof s === 'string' ? { id: s, name: s } : s))
            : [], // never registered OR registered-empty — skillsRegistered disambiguates
          skillsRegistered,
          // Advisory only — see comment above. `liveSource` records what the
          // hint is derived from (store metadata in v1); a future
          // resolve.identity PID→ws cross-check would set a stronger source.
          live,
          liveSource: live ? 'store-metadata' : undefined,
          panes,
          metadata: {
            workspaceId: w.id,
            status: (w.metadata?.agentStatus as string) ?? 'idle',
            agentName: w.metadata?.agentName ?? null,
            live,
          },
        };
      }),
    };
  }

  if (method === A2A_REMOTE_NOTIFY_METHOD) return handleRemoteNotify(params);

  // Company mode, main only: a task stored with no delivery while it waits on
  // its blockers, whose hold the daemon did not keep. Main fails the send, so
  // the copy here goes too: nothing would ever deliver it.
  if (method === COMPANY_RENDERER_METHOD.deliver) return handleCompanyDelivery(params);
  if (method === COMPANY_RENDERER_METHOD.ceoLine) return handleCompanyCeoLine(params);

  if (method === COMPANY_RENDERER_METHOD.discard) {
    const taskId = typeof params.taskId === 'string' ? params.taskId : '';
    const task = taskId ? useStore.getState().getTask(taskId) : undefined;
    if (!task || !isCompanyTask(task.history)) return { ok: false, error: `${method}: no company task ${taskId}` };
    useStore.setState((s) => { delete s.a2aTasks[taskId]; });
    return { ok: true };
  }

  if (method === 'a2a.task.send') {
    if (params.remoteMarker !== undefined || params.remoteFrom !== undefined) return handleRemoteTaskSend(params);
    const operator = a2aOperatorOrigin(params);
    const taskId = typeof params.taskId === 'string' ? params.taskId : '';
    const executeRequested = params.execute === true;
    const rawMessage = typeof params.message === 'string' ? params.message : '';
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (!workspaceId) return { error: 'a2a.task.send: missing "workspaceId". Ensure WMUX_WORKSPACE_ID is set.' };

    if (!rawMessage) return { error: 'a2a.task.send: missing "message"' };
    let message: string;
    try { message = validateMessage(rawMessage); } catch (e) {
      return { error: `a2a.task.send: ${e instanceof Error ? e.message : 'invalid'}` };
    }

    // `silent: true` suppresses the PTY paste delivery so the receiver's
    // terminal (and any running TUI agent) is not disturbed. The task is
    // still persisted in the store and remains queryable via
    // a2a_task_query — this is the canonical "inbox" path that avoids
    // injecting message content into the receiver's prompt stream.
    const silent = params.silent === true;
    // Was `silent` set explicitly at all? When it is NOT, we pick the delivery
    // mode per-receiver: a live TUI agent gets the EventBus pointer + a
    // one-line nudge (its prompt is not flooded); a receiver with no live
    // agent keeps today's loud full-body paste (don't regress a non-poller).
    // An explicit silent (true OR false) is honored verbatim — explicit true
    // = full suppression, explicit false = loud full paste. #1489: the loud
    // paste only ever reaches a pane with a detected agent; a pane without one
    // gets nothing written, exactly as when silent is omitted.
    //
    // Only a real BOOLEAN counts as explicit. A direct main-pipe RPC client
    // (which bypasses the MCP zod schema) may serialize an omitted optional as
    // `null` — `!== undefined` would mis-read that as an explicit override and
    // loud-paste into a live agent's prompt, defeating the silent-default. Any
    // non-boolean (null, string, missing) falls through to the live-aware
    // default.
    const silentExplicit = typeof params.silent === 'boolean';

    // Build parts (A2A standard: kind discriminant)
    const parts: Part[] = [{ kind: 'text', text: message }];
    if (params.data && typeof params.data === 'object') {
      parts.push({
        kind: 'data',
        data: params.data as Record<string, unknown>,
        metadata: { mimeType: typeof params.dataMimeType === 'string' ? params.dataMimeType : 'application/json' },
      });
    }
    // Images: main's checked copies on this PC (never the caller's own paths).
    const images = parseDeliveredImages(params.attachments);
    parts.push(...deliveredImageParts(images));

    if (taskId && executeRequested) {
      return { error: 'a2a.task.send: execute is only supported for new tasks' };
    }

    // ── Reply branch: taskId exists → add message to existing task ──
    if (taskId) {
      const task = store.getTask(taskId);
      if (!task) return { error: `a2a.task.send: task "${taskId}" not found` };
      // Verify caller is sender or receiver of this task
      if (task.metadata.from.workspaceId !== workspaceId && task.metadata.to.workspaceId !== workspaceId) {
        return { error: 'a2a.task.send: not authorized to reply to this task' };
      }
      // S-C2: resolve the CALLER's own pane (verified senderPtyId in the caller's
      // OWN ws tree — same guard as the send path) so the history role is computed
      // per-pane and the reply pins back to the originating pane. callerAddr null
      // (absent/forged senderPtyId, or a ws-only task side) → ws-level role
      // fallback, preserving cross-ws behavior exactly.
      const callerWsForReply = store.workspaces.find((w) => w.id === workspaceId);
      const callerLeaves = callerWsForReply ? getWorkspaceLeafPanes(callerWsForReply) : [];
      const rawCallerPtyId = typeof params.senderPtyId === 'string' ? params.senderPtyId : '';
      const callerPtyId = isTerminalPtyInLeaves(callerLeaves, rawCallerPtyId) ? rawCallerPtyId : '';
      const callerAddr = resolveSenderPaneAddress(callerLeaves, callerPtyId);
      const paneRole = resolvePaneRole(task.metadata, callerAddr);
      // In a fully pane-anchored SAME-ws task, only the addressed `from`/`to`
      // panes participate. A VERIFIED caller pane (callerAddr) that matches
      // neither is a third-party non-participant — reject, rather than fall back
      // to the ws-level 'user' role, which would store its message as the
      // sender's and nudge the receiver as if it came from `from`. Cross-ws keeps
      // the ws-level model (the whole `from` ws is the sender side); an unverified
      // caller is handled by the suppress path below, not here.
      if (task.metadata.from.workspaceId === task.metadata.to.workspaceId
          && task.metadata.from.paneId && callerAddr && paneRole === null) {
        return { error: 'a2a.task.send: caller pane is not a participant of this task' };
      }
      // Round cap (dogfood 2026-08-13): refuse the reply BEFORE storing it once
      // the thread has completed REPLY_ROUND_CAP round trips. A status-based cap
      // was rejected in review — the reply path never consults task.status, and
      // input-required→working is agent-reachable, so a transition would neither
      // stop the loop nor stay stopped. A hard refusal in the send response is
      // visible to the agent that must act on it.
      // Two ceilings: completed round trips (ping-pong), and per-side message
      // count (monologue — min() never trips when the other side stays silent,
      // but every one-sided reply still nudges the receiver).
      if (
        countRoundTrips(task.history) >= REPLY_ROUND_CAP ||
        maxSideMessages(task.history) > REPLY_ROUND_CAP * 2
      ) {
        return {
          error:
            `a2a.task.send: round cap reached — this thread has completed ${REPLY_ROUND_CAP} ` +
            'round trips (or one side exceeded its message ceiling). Escalate to the human: ' +
            'summarize the thread state and, if the conversation must continue, have a NEW ' +
            'task opened that references this task id.',
          reason: 'cap_reached',
          roundTrips: countRoundTrips(task.history),
        };
      }
      const role = paneRole ?? (task.metadata.from.workspaceId === workspaceId ? 'user' : 'agent');
      // A verified sender writing to a task that already ended is new work for
      // the receiver: the task reopens. Main asks first (preflight), commits the
      // reopen in the daemon, then replays the call with the daemon's snapshot.
      // A company task its seat reported is handed back the same way.
      if (params.reopenPreflight === true) return { ok: true, preflight: senderReopenPreflight(task, workspaceId, callerAddr) };
      const reopened = applySenderReopen(taskId, params);
      const msg: Message = { kind: 'message', messageId: generateId('msg'), role, parts };
      store.addTaskMessage(taskId, msg);

      // Deliver the reply to the OTHER party, pinned symmetrically: a reply FROM
      // the sender (role 'user') targets the receiver's `to` anchor; a reply FROM
      // the receiver (role 'agent') targets the original sender's `from` anchor
      // (S-C2 — previously the `from` side had no anchor → active-pane fallback,
      // misrouting on a multi-agent sender). Fail CLOSED on a lost pin (no
      // active-pane fallback — could hit the wrong agent on a typo / closed pane).
      // Same-ws safety: suppress the paste when the addressed pane can't be proven
      // a non-self sibling — no anchor to pin (would fall back to the active pane =
      // the #239 loop) or it resolves to the caller's own pty (self) — so we never
      // re-enter "paste into your own prompt". The reply is still persisted +
      // teed onto the bus (pollable via a2a_task_query). Same-ws delivery is a
      // one-line NUDGE only, never a full-body paste into a sibling agent's prompt.
      // Delivery outcome, reported honestly in the response. `stored` is always
      // true past this point (addTaskMessage above); `notified` says whether the
      // OTHER party got any push signal. Before this field existed the response
      // was a bare success either way — the 2026-08-13 dogfood sessions showed
      // both agents believing their replies were delivered while every nudge was
      // being suppressed, leaving a human to relay the whole debate by hand.
      // Company mode: a task still held for its blockers is not its seat's yet
      // (main's flag from the daemon's record, or this copy's own marker when
      // main could not read the record). The message is kept on it with no
      // write and no event; the release delivery brings the seat to the task
      // with its whole history.
      const copyHold = companyHoldOf(task);
      const heldForBlockers = (silent && params.heldForBlockers === true)
        || (params.heldForBlockers !== false && !!copyHold && !copyHold.delivered);
      let delivery: Record<string, unknown> = heldForBlockers
        ? { stored: true, notified: false, reason: 'blocked', hint: COMPANY_HELD_REPLY_HINT }
        : { stored: true, notified: false, reason: 'silent' };
      if (!silent && !heldForBlockers) {
        const replyingToReceiver = role === 'user';
        const targetWsId = replyingToReceiver ? task.metadata.to.workspaceId : task.metadata.from.workspaceId;
        const targetWs = store.workspaces.find((w) => w.id === targetWsId);
        if (!targetWs) {
          delivery = {
            stored: true,
            notified: false,
            reason: 'target_workspace_gone',
            hint: 'The other party\'s workspace no longer exists. The reply is stored on the task.',
          };
        } else {
          const senderWs = store.workspaces.find((w) => w.id === workspaceId);
          const senderName = senderWs ? a2aPartyName(senderWs, store.paneLabel, store.surfaceAgent, callerPtyId, store.a2aTerminalNames) : 'unknown';
          const sameWsTask = task.metadata.from.workspaceId === task.metadata.to.workspaceId;
          const pinAnchor = replyingToReceiver ? task.metadata.to : task.metadata.from;
          const hasAnchor = !!(pinAnchor.paneId || pinAnchor.surfaceId);
          let explicitPty: string | undefined;
          let pinnedAddressLost = false;
          if (hasAnchor) {
            const addr = resolvePaneAddress(getWorkspaceLeafPanes(targetWs), pinAnchor.paneId ?? '', pinAnchor.surfaceId ?? '');
            if ('error' in addr) pinnedAddressLost = true;
            else explicitPty = addr.ptyId;
          }
          // Suppression guards, extracted to decideReplyDelivery (pure,
          // unit-tested) — the reason is a VALUE that reaches the sender
          // instead of a silent skip. See the extracted function for why each
          // guard exists (same-ws self-paste safety), and why a caller carrying
          // MAIN's validated commander binding satisfies the two pane-keyed
          // ones instead of tripping them.
          const decision = decideReplyDelivery(
            sameWsTask,
            hasAnchor,
            pinnedAddressLost,
            explicitPty,
            callerPtyId,
            {
              // Stamped by MAIN from the validated commander token (a2a.rpc.ts),
              // which pins `workspaceId` to the same binding; absent for every
              // ordinary caller. Both are passed because the relaxation applies
              // only when they AGREE — a token bound to another workspace must
              // not relax this one's guards.
              commanderWorkspaceId:
                typeof params.commanderWorkspaceId === 'string' ? params.commanderWorkspaceId : '',
              callerWorkspaceId: workspaceId,
            },
          );
          if (decision.kind === 'suppress') {
            delivery = {
              stored: true,
              notified: false,
              reason: decision.reason,
              hint: REPLY_SUPPRESS_HINTS[decision.reason],
            };
          } else {
            // #1336 — same unaddressed-target rule as the create path: a reply
            // with no pinned anchor picks the lone agent pane, refuses when the
            // choice is ambiguous, and never presses Enter on a pane with no
            // detected agent. A same-ws reply always has an anchor (an
            // anchorless one is suppressed above), so only the cross-ws
            // active-pane fallback reaches this.
            let replyPty = explicitPty;
            let ambiguous = false;
            if (!replyPty) {
              const pick = resolveUnaddressedDelivery(findLeafPanes(targetWs.rootPane), store.surfaceAgent, {
                agentAlive: store.agentAliveByPtyId,
                commandRunning: store.commandRunningByPtyId,
              });
              if (pick.kind === 'ambiguous') ambiguous = true;
              else if (pick.kind === 'agent') replyPty = pick.address.ptyId;
            }
            if (ambiguous) {
              // The reply is already stored on the task (addTaskMessage above),
              // so this is a delivery outcome, not an error. The hint does NOT
              // tell the sender to re-send with pane_id: the reply branch is
              // keyed by task_id and never reads pane_id/surface_id, so that
              // advice would be a loop. The honest next step is the receiver's
              // own poll.
              delivery = {
                stored: true,
                notified: false,
                reason: 'ambiguous_target_pane',
                hint:
                  'The reply is stored but was not pushed: this task has no pinned receiver pane and the ' +
                  'target workspace runs several agent panes, so there is no non-arbitrary pane to write to ' +
                  '(a reply cannot be re-addressed — pane_id applies to NEW tasks only). The receiver will ' +
                  'find it with a2a_task_query; open a new addressed task if it must be pushed.',
              };
            } else {
            // `notified` comes from the delivery helpers' actual outcome — they
            // resolve a pty at write time and are a no-op when none exists (e.g.
            // the cross-ws active pane is a browser surface). Assuming success
            // here would recreate the exact false receipt this change removes.
            let write: A2aPtyWrite = { ptyId: null };
            let mode: 'nudge' | 'notification' | 'no-agent-pane' = 'nudge';
            // Same gate as the create path (a2aTargetHasAgent): a target
            // evidenced only at workspace level still gets its nudge, and a
            // pinned anchor or silent:false no longer reaches a shell (#1489).
            const replyNoAgentTarget = !a2aTargetHasAgent(targetWs, replyPty);
            const replyAsksMain = replyNoAgentTarget && !operator && a2aTargetMayHoldUnseenAgent(targetWs, replyPty);
            // The no-agent check comes first for a same-ws sibling too: a
            // sender pane back at its shell would run the nudge line (#1573).
            if (replyNoAgentTarget && !replyAsksMain) {
              // Nothing written — see NO_AGENT_PANE_HINT.
              mode = 'no-agent-pane';
            } else if (replyAsksMain || decision.sameWs) {
              // Same-ws sibling: pointer-only nudge (no full-body injection).
              // An agent not named here yet gets the same, and main's gate
              // reads the pane first.
              write = await deliverPtyNudge(targetWs, buildA2aNudge(taskId, senderName, 'reply') + imagesNudgeSuffix(images), replyPty, operator, undefined, taskId, undefined, replyAsksMain);
              if (replyAsksMain && keptNothingForUnseenAgent(write)) mode = 'no-agent-pane';
            } else {
              const liveMeta = deliveryLiveMeta(store.surfaceAgent, replyPty, targetWs.metadata);
              if (!silentExplicit && isLiveTuiAgent(liveMeta)) {
                write = await deliverPtyNudge(targetWs, buildA2aNudge(taskId, senderName, 'reply') + imagesNudgeSuffix(images), replyPty, operator, undefined, taskId);
              } else {
                write = await deliverPtyNotification(targetWs, senderName, bodyWithImages(message, images), replyPty, operator, undefined, taskId);
                mode = 'notification';
              }
            }
            const wrotePty = write.ptyId;
            delivery = mode === 'no-agent-pane'
              ? { stored: true, notified: false, mode, reason: 'no_agent_pane', hint: NO_AGENT_PANE_HINT }
              : write.refused
              ? refusedDelivery(mode, write.refused)
              : wrotePty
              ? { stored: true, notified: true, mode, ...submitReceiptFields(ptyAgent(wrotePty)) }
              : {
                  stored: true,
                  notified: false,
                  reason: 'no_target_pty',
                  hint: `${NO_TARGET_PTY_HINT} The reply is stored; the receiver must poll a2a_task_query.`,
                };
            }
          }
        }
      }
      // Any reply that produced NO push signal still tees the task pointer onto
      // the EventBus, so a receiver polling wmux_events_poll learns the thread
      // moved. This covers every not-notified outcome — guard suppression,
      // silent, target workspace gone, and a failed pty write. Delivered
      // replies deliberately do NOT emit (the nudge already signals; emitting
      // per delivered message is the flood the create-path comment forbids).
      // A reopen or a hand-back is a state change, so it always tees the pointer.
      if (!heldForBlockers && (delivery.notified !== true || reopened)) {
        const updatedTask = store.getTask(taskId);
        if (updatedTask) emitA2aTaskEvent(updatedTask, 'updated');
      }
      return { ok: true, taskId, silent, delivery };
    }

    // ── New task branch ──
    const to = typeof params.to === 'string' ? params.to : '';
    const title = typeof params.title === 'string' ? params.title : '';
    if (!to) return { error: 'a2a.task.send: missing "to"' };

    const sender = store.workspaces.find((w) => w.id === workspaceId);
    const fromName = sender?.name ?? `unknown-${workspaceId.substring(0, 8)}`;

    // Resolve the target workspace by id / exact name / number / substring. A
    // DUPLICATE EXACT NAME is REFUSED (ambiguous) rather than silently picking
    // whichever appears first — two same-named workspaces previously misrouted a
    // send. Number/substring stay first-match (the documented "N번"/partial
    // addressing contract).
    const targetResult = resolveWorkspaceTarget(store.workspaces, to);
    if (targetResult.kind === 'ambiguous') {
      const ids = targetResult.matches.map((w) => `"${w.name}" (${w.id})`).join(', ');
      return {
        error:
          `a2a.task.send: target "${to}" is ambiguous — ${targetResult.matches.length} ` +
          `workspaces share that name: ${ids}. Re-send addressing the workspace by ID.`,
      };
    }
    const target =
      targetResult.kind === 'resolved'
        ? store.workspaces.find((w) => w.id === targetResult.id)
        : undefined;
    if (!target) {
      const available = store.workspaces.map((w) => w.name).join(', ');
      // targetNotFound: main adds the remote panes linked from the caller's workspace, then drops the flag.
      return { error: `a2a.task.send: target "${to}" not found. Available: ${available}`, targetNotFound: true };
    }
    // The same-workspace self-guard moved BELOW pane-address resolution (see
    // decideSameWsSend) so a precise sibling-pane address is honored. A same-ws
    // send is now rejected only when it has NO address (ambiguous) or resolves to
    // the sender's OWN pane (true self). Cross-ws sends are unaffected.

    // Part A — optional pane-level addressing. Resolve paneId/surfaceId to a
    // concrete pty INSIDE the target ws (cross-ws ids fail-closed: only
    // target's tree is searched). An explicit-but-invalid address is a hard
    // error — never silently fall back to the active pane (that would deliver
    // to the wrong agent on a typo).
    // Fail closed on a present-but-non-string address: coercing to '' would
    // silently drop it and fall back to active-pane delivery (wrong agent).
    if (params.paneId !== undefined && typeof params.paneId !== 'string') {
      return { error: 'a2a.task.send: "pane_id" must be a string' };
    }
    if (params.surfaceId !== undefined && typeof params.surfaceId !== 'string') {
      return { error: 'a2a.task.send: "surface_id" must be a string' };
    }
    const reqPaneId = typeof params.paneId === 'string' ? params.paneId : '';
    const reqSurfaceId = typeof params.surfaceId === 'string' ? params.surfaceId : '';
    let resolvedAddr: PaneAddress | undefined;
    if (reqPaneId || reqSurfaceId) {
      const addr = resolvePaneAddress(getWorkspaceLeafPanes(target), reqPaneId, reqSurfaceId);
      if ('error' in addr) return { error: `a2a.task.send: ${addr.error}` };
      resolvedAddr = addr;
    }

    // Same-workspace send policy (relocated self-guard + KS-1 true-self guard).
    // senderPtyId is the caller's OWN pane anchor, supplied by the MCP server on
    // a verified PID-map hit (absent on the env-hint fallback → fail closed on
    // the paste, see suppressPaste below). It is NOT an agent-settable tool param;
    // as defense-in-depth for the main-pipe/token path, only trust it if it
    // resolves to a real terminal pty in the SENDER's own workspace — a bogus /
    // foreign value is treated as ABSENT (→ silent), never as a loud-paste enabler.
    const rawSenderPtyId = typeof params.senderPtyId === 'string' ? params.senderPtyId : '';
    // #977 — intended consequence, recorded so it is not mistaken for a slip:
    // widening this to the workspace's stashed panes means a sender whose OWN
    // pane is stashed now VALIDATES, where before it fell through to the
    // fail-closed silent path (suppressPaste, decideSameWsSend). That is the
    // correct answer — the sender is a real, running, owned pane and the guard
    // exists to reject FORGED ids, not off-screen ones — but it does move a
    // sibling-pane send from silent to loud paste for that case.
    const senderLeaves = sender ? getWorkspaceLeafPanes(sender) : [];
    const senderPtyId = isTerminalPtyInLeaves(senderLeaves, rawSenderPtyId) ? rawSenderPtyId : '';
    const sameWsDecision = decideSameWsSend(target.id === workspaceId, resolvedAddr?.ptyId, senderPtyId);
    if (sameWsDecision.kind === 'reject') return { error: `a2a.task.send: ${sameWsDecision.error}` };

    // #1336 — an UNADDRESSED send no longer degrades to "whatever pane is
    // active". Resolved here, BEFORE the task is created, because an ambiguous
    // target is a refusal and a refusal must not leave a task behind. An
    // explicit pane_id/surface_id (resolvedAddr) skips this entirely.
    // Only the VISIBLE tree is scanned (a stashed agent pane must neither
    // create an ambiguity nor become the delivery target — nobody is looking at
    // it), and a pane whose agent is known gone is not a candidate.
    let resolvedFallback: PaneAddress | undefined;
    if (!silent && !sameWsDecision.suppressPaste && !resolvedAddr) {
      const pick = resolveUnaddressedDelivery(findLeafPanes(target.rootPane), store.surfaceAgent, {
        agentAlive: store.agentAliveByPtyId,
        commandRunning: store.commandRunningByPtyId,
      });
      if (pick.kind === 'ambiguous') {
        return { error: `a2a.task.send: ${describeAmbiguousDelivery(target.name, pick.candidates)}` };
      }
      // 'no_agent' leaves resolvedFallback unset: no pane is written to at all,
      // unless the workspace-level metadata still evidences a live TUI agent
      // (detection sources differ — see a2aTargetHasAgent).
      if (pick.kind === 'agent') resolvedFallback = pick.address;
    }

    // S-C2: capture the sender's pane anchor (symmetric with `to`) so a reply can
    // return to THIS exact pane and the stored history role is computed per-pane.
    // senderPtyId is already validated against the sender's own tree above, so an
    // absent/forged value resolves to null → `from` stays ws-only (no regression).
    const senderAddr = resolveSenderPaneAddress(senderLeaves, senderPtyId);
    const fromParty = sender ? a2aPartyName(sender, store.paneLabel, store.surfaceAgent, senderPtyId, store.a2aTerminalNames) : fromName;

    // Explicit address first, then the agent pane resolved from an unaddressed
    // send — both are pinned on the task identically (see `to` below).
    const toAnchor = resolvedAddr ?? resolvedFallback;

    // Company mode: a task to a company pane is checked against the receiver
    // resolved above, so the check and the delivery name the same pane, before
    // anything is stored (shared/company.ts).
    const companyDecision = decideCompanySend({
      workspaces: store.workspaces.map((w) => ({
        id: w.id,
        name: w.name,
        company: w.company,
        paneIds: getWorkspaceLeafPanes(w).map((leaf) => leaf.id),
        ptyIds: getWorkspacePtyIds(w),
      })),
      targetWorkspaceId: target.id,
      targetPaneId: toAnchor?.paneId ?? null,
      senderPtyId,
      operator: params.operatorOrigin === true,
      execute: executeRequested,
      data: params.data,
    });
    if (companyDecision.kind === 'refuse') return { error: `a2a.task.send: ${companyDecision.error}` };

    const initialMessage: Message = { kind: 'message', messageId: generateId('msg'), role: 'user', parts };
    // A task id main minted for its own operator send (Moa's hand-off names the
    // task in the text it delivers); main keeps it on the operator lane only.
    const presetTaskId = typeof params.presetTaskId === 'string' && PRESET_TASK_ID_RE.test(params.presetTaskId)
      && !store.getTask(params.presetTaskId)
      ? params.presetTaskId
      : null;
    const newTaskId = presetTaskId ?? generateId('task');

    if (executeRequested) {
      const cwd = typeof params.cwd === 'string' ? params.cwd : null;
      // #1462 — a caller that resends while its first request is still on the
      // approval prompt joins that prompt instead of raising a second one, and
      // gets its verdict. The first request creates the task and main spawns
      // its worker; the retry reports that task and must not spawn another,
      // so it never claims executeApproved.
      const identity = {
        senderWorkspaceId: workspaceId,
        senderPtyId,
        receiverWorkspaceId: target.id,
        targetPtyId: toAnchor?.ptyId ?? '',
        cwd,
        message,
      };
      const pending = findPendingExecuteRequest(identity);
      if (pending) {
        const joinedApproved = await pending.verdict;
        if (!joinedApproved) {
          return {
            ok: false,
            error: `a2a.task.send: execute approval denied (this resend joined the pending request for task ${pending.taskId})`,
          };
        }
        return {
          ok: true,
          taskId: pending.taskId,
          toWorkspaceId: target.id,
          joinedPendingRequest: true,
          hint:
            'An identical execute request was already waiting for approval; this send joined it. ' +
            `Task ${pending.taskId} was approved and started once, by that request.`,
        };
      }
      const approved = await requestExecuteApproval({
        taskId: newTaskId,
        senderWorkspaceId: workspaceId,
        receiverWorkspaceId: target.id,
        messagePreview: message.slice(0, 500),
        cwd,
        identity,
      });
      if (!approved) {
        return { ok: false, error: 'a2a.task.send: execute approval denied' };
      }
    }

    store.createA2aTask({
      id: newTaskId,
      title: title || message.slice(0, 100),
      from: {
        workspaceId,
        name: fromName,
        ...(senderAddr && { paneId: senderAddr.paneId, surfaceId: senderAddr.surfaceId, displayName: fromParty }),
      },
      to: {
        workspaceId: target.id,
        name: target.name,
        ...(toAnchor?.ptyId && { displayName: a2aPartyName(target, store.paneLabel, store.surfaceAgent, toAnchor.ptyId, store.a2aTerminalNames) }),
        // The agent pane resolved from an unaddressed send is pinned exactly
        // like an explicitly addressed one: every later message on this task
        // (reply, status update) follows the anchor, instead of falling back to
        // "whatever pane is active" and landing the follow-up in a shell.
        ...(toAnchor && { paneId: toAnchor.paneId, surfaceId: toAnchor.surfaceId }),
      },
      history: [initialMessage],
      artifacts: [],
    });
    // Company mode: a send main held for its blockers. Until the daemon's
    // release delivery writes it to its seat, this copy says it waits on all of
    // them, so it is kept from its receiving side when the daemon is away.
    const heldSend = silent && params.heldForBlockers === true;
    if (heldSend) {
      const blockedBy = [...new Set((companyBriefOf(params.data)?.blockedBy ?? []).filter((id) => id.length > 0))];
      useStore.setState((s) => {
        const created = s.a2aTasks[newTaskId];
        if (created) created.metadata[COMPANY_HOLD_KEY] = { blockedBy, waitingOn: [...blockedBy] };
      });
    }

    // Deliver message to target workspace's terminal (unless silent).
    // When silent, the task is only persisted in the store and the
    // receiver must poll via a2a_task_query to discover it. silent-default:
    // an unset silent + live-TUI receiver gets a one-line nudge (prompt not
    // flooded); a detected but not live agent (or explicit silent:false) keeps
    // the loud paste; a pane with no detected agent gets nothing (#1336, #1489).
    // Suppress the PTY paste when the user asked (silent) OR when a same-ws send
    // can't be proven non-self (decideSameWsSend → suppressPaste). The task is
    // still created + teed onto the EventBus below, so a sibling can poll it via
    // a2a_task_query — only the loud prompt injection is withheld.
    const suppressPaste = silent || sameWsDecision.suppressPaste;
    // Honest delivery outcome for the response (mirrors the reply branch). The
    // suppressPaste=true-without-silent case is the one that used to lie: a
    // same-ws send whose caller identity could not be verified was created
    // silently while the response looked identical to a delivered one.
    let delivery: Record<string, unknown>;
    if (!suppressPaste) {
      // The resolved single agent pane (#1336) is as explicit as an addressed
      // one for every decision below — liveness, nudge-vs-paste, and the write
      // itself must all see the pane we actually chose.
      const explicitPty = resolvedAddr?.ptyId ?? resolvedFallback?.ptyId;
      // Liveness for the nudge-vs-paste choice must reflect the ADDRESSED pane's
      // agent (a workspace can host >1 agent), not ws-level metadata.
      const liveMeta = deliveryLiveMeta(store.surfaceAgent, explicitPty, target.metadata);
      // Two independent agent sources exist: the per-pty surfaceAgent map the
      // candidate scan reads, and the workspace-level metadata this path has
      // always trusted. A target that only has the latter (detection not landed
      // per-pane, remote panes) must keep waking up as before — dropping it to
      // "no agent" would silently stop delivering to a real agent. Both are
      // read by a2aTargetHasAgent, which also checks an explicitly addressed
      // pane. #1489: silent:false no longer overrides it — it was the
      // "paste it loudly anyway" switch, and into a shell that runs the body.
      const noAgentTarget = !a2aTargetHasAgent(target, explicitPty);
      // A Git page hand-off (operator only; main stamps operatorOrigin): the
      // body is a fixed reference built in main, pasted as is instead of a
      // nudge, and only into the addressed pane's own detected agent: anything
      // else counts as no agent. Absence is decided by the agent's name, not
      // its status: an agent idle at its first prompt is live, and one that
      // left is dropped from the pane's entry (the workspace-level name is not).
      const referenceDelivery = params.operatorOrigin === true && params.referenceDelivery === true && typeof message === 'string';
      const panes = useStore.getState();
      const referencePaneHasAgent = !!explicitPty && paneHasDetectedAgent(explicitPty, panes.surfaceAgent, {
        agentAlive: panes.agentAliveByPtyId,
        commandRunning: panes.commandRunningByPtyId,
      });
      const gated: Omit<NewTaskDelivery, 'taskId'> = {
        ...(params.gatedDelivery === true
          ? {
              waitQuiet: true,
              ...(liveMeta?.agentName ? { expectAgent: liveMeta.agentName } : {}),
              ...(typeof params.deliveryDeadlineAt === 'number' ? { deadlineAt: params.deliveryDeadlineAt } : {}),
              ...(typeof params.deliveryGuardKey === 'string' ? { guardKey: params.deliveryGuardKey } : {}),
            }
          : {}),
        // Main's record of who sent this task (a2a.rpc sendTask), for its delivery gate.
        ...(typeof params.deliverySenderKey === 'string' ? { senderKey: params.deliverySenderKey } : {}),
      };
      let write: A2aPtyWrite = { ptyId: null };
      let mode: 'nudge' | 'notification' | 'no-agent-pane' = 'nudge';
      const asksMain = noAgentTarget && !operator && !referenceDelivery && a2aTargetMayHoldUnseenAgent(target, explicitPty);
      if ((noAgentTarget && !asksMain) || (referenceDelivery && !referencePaneHasAgent)) {
        // Nothing is written: a body pasted into a shell prompt is the #1336
        // hazard whether or not we press Enter. The task is stored and teed
        // onto the EventBus below, so the receiver can still poll it.
        mode = 'no-agent-pane';
      } else if (asksMain) {
        // An agent not named here yet: main's gate reads the pane before
        // anything is written, and gets only the one-line pointer.
        write = await deliverPtyNudge(target, buildA2aNudge(newTaskId, fromParty, 'new') + imagesNudgeSuffix(images), explicitPty, operator, { taskId: newTaskId, ...gated }, undefined, undefined, true);
        if (keptNothingForUnseenAgent(write)) mode = 'no-agent-pane';
      } else if (!silentExplicit && referenceDelivery) {
        // One line for a pane that cannot take a multi-line paste.
        write = await deliverPtyNudge(target, (pty) => (a2aFormatOptionsFor(pty).multiline ? message : message.replace(/\n+/g, ' — ')), explicitPty, operator, { taskId: newTaskId, ...gated });
        mode = 'notification';
      } else if (!silentExplicit && isLiveTuiAgent(liveMeta)) {
        // #1680 — this branch is the task boundary: the pane's role may ask
        // for a fresh conversation before the task lands (both modes).
        write = await deliverPtyNudge(target, (pty) => buildA2aNudge(newTaskId, fromParty, 'new', a2aFormatOptionsFor(pty).multiline ? title : undefined) + imagesNudgeSuffix(images), explicitPty, operator, { taskId: newTaskId, ...gated });
      } else {
        write = await deliverPtyNotification(target, fromParty, bodyWithImages(message, images), explicitPty, operator, { taskId: newTaskId, ...gated });
        mode = 'notification';
      }
      const wrotePty = write.ptyId;
      delivery = mode === 'no-agent-pane'
        ? { stored: true, notified: false, mode, reason: 'no_agent_pane', hint: NO_AGENT_PANE_HINT }
        : write.refused
        ? refusedDelivery(mode, write.refused)
        : wrotePty
        ? { stored: true, notified: true, mode, ...submitReceiptFields(ptyAgent(wrotePty)), ...(write.freshContext ?? {}) }
        : {
            stored: true,
            notified: false,
            reason: 'no_target_pty',
            hint: `${NO_TARGET_PTY_HINT} The task is stored; the receiver must poll a2a_task_query.`,
          };
    } else if (silent) {
      delivery = { stored: true, notified: false, reason: 'silent' };
    } else {
      delivery = {
        stored: true,
        notified: false,
        reason: 'unverified_sender',
        hint: REPLY_SUPPRESS_HINTS.unverified_sender,
      };
    }

    // Tee the new task onto the EventBus (created). Read it BACK from the
    // store so the emit lands strictly AFTER createA2aTask's set() — the
    // pointer is queryable the moment a receiver follows it. createA2aTask
    // seeds status.state='submitted'.
    // A company task held for its blockers (main's flag, with silent) is not
    // announced yet: its seat must not hear of it before it may take it. Main's
    // release delivery announces it once it is written to the seat.
    const createdTask = store.getTask(newTaskId);
    if (createdTask && !heldSend) emitA2aTaskEvent(createdTask, 'created');

    // Return the RESOLVED target workspaceId so the main-side a2a.rpc handler
    // uses it for execute:true ClaudeWorker spawn, instead of the raw fuzzy `to`
    // string (which could be a number/partial name).
    // `task`: 확정된 태스크 스냅샷(주소 해석 반영) — main이 데몬 A2aTaskService에
    // 정본 미러-생성(envelope PR4)할 때 쓰고, 파이프 호출자에게 반환하기 전에
    // main이 제거한다(응답 계약 불변).
    return { ok: true, taskId: newTaskId, silent, delivery, toWorkspaceId: target.id, executeApproved: executeRequested, task: createdTask };
  }

  if (method === 'a2a.task.query') {
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (!workspaceId) return { error: 'a2a.task.query: missing "workspaceId". Ensure WMUX_WORKSPACE_ID is set.' };
    const status = typeof params.status === 'string' ? params.status as TaskState : undefined;
    const role = typeof params.role === 'string' ? params.role as 'user' | 'agent' : undefined;
    // Normalize the incremental cursor to canonical UTC ISO (new Date().toISOString())
    // so the lexicographic compare in queryTasks is sound regardless of the caller's
    // format. Without this, an offset cursor ("...+09:00") or a different ms precision
    // ("...:00Z" vs "...:00.000Z") silently mis-compares → missed/duplicate tasks. An
    // unparseable (or empty) cursor is rejected rather than silently treated as "no
    // filter". (Review A9 P2/P3.)
    let updatedSince: string | undefined;
    {
      const raw = typeof params.updatedSince === 'string' ? params.updatedSince.trim() : '';
      // Empty/whitespace = "no lower bound" = no filter (return all) — matches
      // the pre-cursor behavior + the common `updatedSince: cursor || ''` first-poll
      // idiom (review U1 P2). Only a NON-empty, unparseable cursor is an error.
      if (raw) {
        const ms = Date.parse(raw);
        if (Number.isNaN(ms)) {
          return { error: 'a2a.task.query: updatedSince must be a parseable ISO-8601 timestamp' };
        }
        updatedSince = new Date(ms).toISOString();
      }
    }
    const tasks = store.queryTasks(workspaceId, { status, role, updatedSince });
    // view: 'page' (a2a_task_query) → summaries, or the one named task in full.
    return { workspaceId, tasks: applyTaskQueryView(tasks, params) };
  }

  if (method === 'a2a.task.update') {
    const operator = a2aOperatorOrigin(params);
    // The pane write this update made, if any: a refusal is reported back.
    let updateWrite: A2aPtyWrite = { ptyId: null };
    let updateReopened = false;
    const taskId = typeof params.taskId === 'string' ? params.taskId : '';
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (!taskId) return { error: 'a2a.task.update: missing "taskId"' };
    if (!workspaceId) return { error: 'a2a.task.update: missing "workspaceId". Ensure WMUX_WORKSPACE_ID is set.' };

    // ── Validate ALL inputs up front, BEFORE any store mutation ──
    // Validating the message before applying the status keeps a status+message
    // update atomic: a bad message rejects the whole call instead of leaving a
    // committed status transition behind (which would also have emitted a
    // pointer for a half-applied task).
    let nextState: TaskState | undefined;
    if (typeof params.status === 'string') {
      // Validate status value. 'canceled' is the receiver dropping the task
      // (#1598); it needs a reason, like 'failed'.
      const validStatuses = ['working', 'completed', 'failed', 'input-required', 'canceled'];
      if (!validStatuses.includes(params.status)) {
        return { error: `a2a.task.update: invalid status "${params.status}"` };
      }
      nextState = params.status as TaskState;
    }

    let message: string | undefined;
    if (typeof params.message === 'string') {
      try { message = validateMessage(params.message); } catch (e) {
        return { error: `a2a.task.update: ${e instanceof Error ? e.message : 'invalid'}` };
      }
    }

    // 완료증거(evidence)는 사람용 message와 분리된 기계용 1급 입력이다. 전이 적용
    // 전에 untrusted-wire를 정규화한다 — 실패(null)면 오염된 shape가 스토어에 닿기
    // 전에 차단한다(거부 게이트가 아니라 위생: 저장 자체가 오염이므로. recordedBy 등
    // 서버 전용 스탬프·미지 키는 normalize가 드롭한다).
    let evidence: CompletionEvidence | undefined;
    if (params.evidence !== undefined) {
      const normalized = normalizeCompletionEvidenceWire(params.evidence);
      if (!normalized) {
        return { error: 'a2a.task.update: completion_evidence_malformed: evidence must be a plain object with string summary and well-formed items' };
      }
      evidence = normalized;
    }

    // S-C2: resolve the caller's own pane ONCE, up front, so the SAME pane-level
    // decision drives BOTH the status-transition authz (P2) and the message
    // append role/delivery below — no split ws-vs-pane model across the two store
    // writes. callerAddr null (absent senderPtyId — the headless ClaudeWorker and
    // token clients inject none; or a forged/foreign value) → ws-level authz +
    // role, exactly today's behavior. This is load-bearing: the worker reports
    // working→completed with no senderPtyId, so pane-gating on `to.paneId` alone
    // would lock it out and hang every pane-addressed execute task in `working`.
    const callerWsUpdate = store.workspaces.find((w) => w.id === workspaceId);
    const callerLeavesUpdate = callerWsUpdate ? getWorkspaceLeafPanes(callerWsUpdate) : [];
    const rawCallerPtyIdUpdate = typeof params.senderPtyId === 'string' ? params.senderPtyId : '';
    const callerPtyIdUpdate = isTerminalPtyInLeaves(callerLeavesUpdate, rawCallerPtyIdUpdate) ? rawCallerPtyIdUpdate : '';
    const callerAddrUpdate = resolveSenderPaneAddress(callerLeavesUpdate, callerPtyIdUpdate);
    // The caller pane's company seat: who marks a company task done
    // (shared/company.ts companyDoneRefusal).
    const callerSeat = companySeatOf(callerWsUpdate?.company, callerAddrUpdate?.paneId);

    // ── Apply the status transition ──
    // envelope PR4(§6.M C6): main이 데몬 A2aTaskService에 이미 커밋한 전이는
    // daemonCommitted 마커 + committedTask 스냅샷으로 도착한다 — 캐시는 이를
    // **재검증 없이 verbatim 적용**한다(재검증하면 데몬 force-fail 커밋을 거부해
    // split-brain). 마커가 없으면(데몬 미가용/미시드 태스크) 기존 검증 writer로 폴백.
    const committedTask =
      params.daemonCommitted === true &&
      params.committedTask && typeof params.committedTask === 'object' &&
      typeof (params.committedTask as { id?: unknown }).id === 'string'
        ? (params.committedTask as Task)
        : undefined;
    let transitioned = false;
    if (nextState) {
      if (committedTask) {
        store.applyDaemonTaskUpdate(committedTask);
        transitioned = true;
      } else {
        // A company task ends as canceled only through its creator's cancel.
        const cancelTarget = nextState === 'canceled' ? store.getTask(taskId) : undefined;
        const refusal = cancelTarget && companyCancelRefusal(cancelTarget, {
          workspaceId,
          paneId: callerAddrUpdate?.paneId,
          trusted: params.requirePaneIdentity !== true,
        });
        if (refusal) return { error: `a2a.task.update: ${refusal}` };
        // A company task is marked done by its coordinator or the human. Main
        // sets requirePaneIdentity on every call it routes (false: its trusted
        // lane); a call that skips the router is not trusted here, as in the
        // daemon.
        const doneTarget = nextState === 'completed' ? store.getTask(taskId) : undefined;
        const doneRefusal = doneTarget && companyDoneRefusal(doneTarget, {
          trusted: params.requirePaneIdentity === false,
          seat: callerSeat,
        });
        if (doneRefusal) return { error: `a2a.task.update: ${doneRefusal}` };
        const result = store.updateTaskStatus(
          taskId, nextState, workspaceId, callerAddrUpdate, undefined, evidence, params.requirePaneIdentity === true,
        );
        if (!result.ok) return { error: `a2a.task.update: ${result.error}` };
        transitioned = true;
      }
    }

    // ── Append message + deliver to the other party ──
    if (message !== undefined) {
      // Verify caller is sender or receiver of this task
      const task = store.getTask(taskId);
      if (!task) return { error: 'a2a.task.update: task not found' };
      if (task.metadata.from.workspaceId !== workspaceId && task.metadata.to.workspaceId !== workspaceId) {
        return { error: 'a2a.task.update: not authorized' };
      }
      // Per-pane role (S-C2): same model as the a2a.task.send reply branch, using
      // the callerAddr resolved above. Falls back to the ws-level role when the
      // caller's pane is unknown (preserves cross-ws behavior exactly).
      // #1598: a verified pane of the receiver workspace that adopted a task
      // whose receiver pane is gone speaks as the receiver, as its status
      // update did (otherwise a status+message call commits the status and
      // then refuses the message).
      const adoptedOrphan = !!callerWsUpdate && !!callerAddrUpdate && isReceiverPaneGone(
        task.metadata.to, workspaceId, callerLeavesUpdate.map((l) => l.id),
      );
      // The coordinator that marked a company task done speaks to its receiver.
      const coordinatorDone = nextState === 'completed' && callerSeat === 'coordinator' && isCompanyTask(task.history);
      const paneRole = resolvePaneRole(task.metadata, callerAddrUpdate)
        ?? (adoptedOrphan ? 'agent' : coordinatorDone ? 'user' : null);
      // A fully pane-anchored same-ws task only admits its from/to panes (mirror
      // of the reply branch). A verified non-participant pane is rejected rather
      // than defaulting to the ws-level 'user' role. (A status-only update from a
      // non-participant is already rejected by updateTaskStatus's pane authz
      // above; this covers a message-only update.)
      if (task.metadata.from.workspaceId === task.metadata.to.workspaceId
          && task.metadata.from.paneId && callerAddrUpdate && paneRole === null) {
        return { error: 'a2a.task.update: caller pane is not a participant of this task' };
      }
      const role = paneRole ?? (task.metadata.from.workspaceId === workspaceId ? 'user' : 'agent');

      // A message-only update is a reply by another name, so it carries the
      // reply path's round cap: without it a sender "thanks" -> reopen ->
      // re-complete -> ... loop had no end. A status update is the receiver
      // closing out the task and is not capped (nothing was mutated yet here
      // when there is no status).
      if (!nextState && (
        countRoundTrips(task.history) >= REPLY_ROUND_CAP ||
        maxSideMessages(task.history) > REPLY_ROUND_CAP * 2
      )) {
        return {
          error:
            `a2a.task.update: round cap reached — this thread has completed ${REPLY_ROUND_CAP} ` +
            'round trips (or one side exceeded its message ceiling). Escalate to the human, or ' +
            'have a NEW task opened that references this task id.',
          reason: 'cap_reached',
          roundTrips: countRoundTrips(task.history),
        };
      }

      // Same rule as the reply branch: a verified sender's message reopens an
      // ended task. Never in a call that also carries a status: only the
      // receiver may transition, and its completion must stay closed.
      if (params.reopenPreflight === true) {
        return { ok: true, preflight: nextState ? { reopen: false } : senderReopenPreflight(task, workspaceId, callerAddrUpdate) };
      }
      updateReopened = !nextState && applySenderReopen(taskId, params);

      const parts: Part[] = [{ kind: 'text', text: message }];
      const msg: Message = { kind: 'message', messageId: generateId('msg'), role, parts };
      store.addTaskMessage(taskId, msg);

      // Deliver the update to the OTHER party, symmetric pin (mirrors the reply
      // branch): reply-from-sender → `to` anchor, reply-from-receiver → `from`
      // anchor. Fail CLOSED on a lost pin (no active-pane fallback). Same-ws is
      // suppressed unless a non-self sibling is provable (no anchor → would loop,
      // or self-pty → skip) and is delivered as a one-line NUDGE only. The update
      // is still persisted + teed onto the bus regardless, so the other pane sees
      // it via a2a_task_query.
      const replyingToReceiver = role === 'user';
      const targetWsId = replyingToReceiver ? task.metadata.to.workspaceId : task.metadata.from.workspaceId;
      const targetWs = store.workspaces.find((w) => w.id === targetWsId);
      if (targetWs) {
        const callerWs = store.workspaces.find((w) => w.id === workspaceId);
        const callerName = callerWs ? a2aPartyName(callerWs, store.paneLabel, store.surfaceAgent, callerPtyIdUpdate, store.a2aTerminalNames) : 'unknown';
        const sameWsTask = task.metadata.from.workspaceId === task.metadata.to.workspaceId;
        const pinAnchor = replyingToReceiver ? task.metadata.to : task.metadata.from;
        const hasAnchor = !!(pinAnchor.paneId || pinAnchor.surfaceId);
        let explicitPty: string | undefined;
        let pinnedAddressLost = false;
        if (hasAnchor) {
          const addr = resolvePaneAddress(getWorkspaceLeafPanes(targetWs), pinAnchor.paneId ?? '', pinAnchor.surfaceId ?? '');
          if ('error' in addr) pinnedAddressLost = true;
          else explicitPty = addr.ptyId;
        }
        const selfLoop = !!explicitPty && !!callerPtyIdUpdate && explicitPty === callerPtyIdUpdate;
        const sameWsNoAnchor = sameWsTask && !hasAnchor;
        // Same-ws with an UNVERIFIED caller (no senderPtyId) → suppress: the
        // ws-level role defaults to 'user' and would self-route the nudge to the
        // caller's own pane (mirror of the reply branch + decideSameWsSend).
        const sameWsUnverified = sameWsTask && !callerPtyIdUpdate;
        if (!pinnedAddressLost && !sameWsNoAnchor && !selfLoop && !sameWsUnverified) {
          if (sameWsTask) {
            // #1573 — the same #1489 gate as below: a sibling pane back at its
            // shell would run the nudge line as a command. Write nothing then.
            if (a2aTargetHasAgent(targetWs, explicitPty)) {
              updateWrite = await deliverPtyNudge(targetWs, buildA2aNudge(taskId, callerName, 'reply'), explicitPty, operator, undefined, taskId);
            }
          } else {
            // #1336 — the same unaddressed rule as send/reply. Without it the
            // status-update message on a pin-less task still pasted its body
            // into whatever pane was focused, so the very bug the other two
            // paths now refuse survived on the third one.
            let updatePty = explicitPty;
            if (!updatePty) {
              const pick = resolveUnaddressedDelivery(findLeafPanes(targetWs.rootPane), store.surfaceAgent, {
                agentAlive: store.agentAliveByPtyId,
                commandRunning: store.commandRunningByPtyId,
              });
              // Ambiguous is treated like no-agent here: this delivery is a
              // side-effect of a status change (the transition is already
              // committed and teed onto the bus), so an arbitrary pick is the
              // only thing worth refusing.
              if (pick.kind === 'agent') updatePty = pick.address.ptyId;
            }
            const liveMeta = deliveryLiveMeta(store.surfaceAgent, updatePty, targetWs.metadata);
            // #1489 — a pinned anchor on a shell pane is refused like an
            // unaddressed one.
            if (!a2aTargetHasAgent(targetWs, updatePty)) {
              // Write nothing; the receiver follows the EventBus pointer.
            } else if (isLiveTuiAgent(liveMeta)) {
              updateWrite = await deliverPtyNudge(targetWs, buildA2aNudge(taskId, callerName, 'reply'), updatePty, operator, undefined, taskId);
            } else {
              updateWrite = await deliverPtyNotification(targetWs, callerName, message, updatePty, operator, undefined, taskId);
            }
          }
        }
      }
    }

    // ── Append artifact ──
    if (params.artifact && typeof params.artifact === 'object') {
      const artifact = params.artifact as { name?: string; parts?: Part[] };
      if (artifact.parts) {
        store.addTaskArtifact(taskId, { name: artifact.name, parts: artifact.parts });
      }
    }

    // Tee the status transition onto the bus (updated) — STATE TRANSITION ONLY,
    // and STRICTLY AFTER every store mutation above (status + message +
    // artifact). A poller that follows this pointer and calls a2a_task_query
    // then sees the FULLY-updated task, never a half-applied one missing the
    // message/artifact that landed in the same call. addTaskMessage/
    // addTaskArtifact never emit on their own (that would flood the 1024-event
    // ring), so this single status emit is the only update pointer — it MUST
    // fire last.
    if (transitioned && nextState) {
      const updatedTask = store.getTask(taskId);
      if (updatedTask) emitA2aTaskEvent(updatedTask, nextState === 'canceled' ? 'cancelled' : 'updated', nextState);
    } else if (updateWrite.refused || updateReopened) {
      // The message is stored but its push was withheld: tee the pointer so a
      // receiver polling wmux_events_poll still learns the thread moved (the
      // reply branch does the same for every not-notified outcome). A reopen
      // is a state change and tees the pointer too.
      const updatedTask = store.getTask(taskId);
      if (updatedTask) emitA2aTaskEvent(updatedTask, 'updated');
    }

    if (updateWrite.refused) {
      return { ok: true, taskId, delivery: refusedDelivery('update', updateWrite.refused) };
    }
    return { ok: true, taskId };
  }

  if (method === 'a2a.task.cancel') {
    const taskId = typeof params.taskId === 'string' ? params.taskId : '';
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (!taskId) return { error: 'a2a.task.cancel: missing "taskId"' };
    if (!workspaceId) return { error: 'a2a.task.cancel: missing "workspaceId". Ensure WMUX_WORKSPACE_ID is set.' };
    // envelope PR4(C6): 데몬이 이미 커밋한 취소는 verbatim 적용(재검증 없음 —
    // update 경로와 동일 계약). 마커 없으면 기존 검증 writer 폴백.
    const committedCancel =
      params.daemonCommitted === true &&
      params.committedTask && typeof params.committedTask === 'object' &&
      typeof (params.committedTask as { id?: unknown }).id === 'string'
        ? (params.committedTask as Task)
        : undefined;
    if (committedCancel) {
      store.applyDaemonTaskUpdate(committedCancel);
      const cached = store.getTask(taskId);
      if (cached) emitA2aTaskEvent(cached, 'cancelled', 'canceled');
      return { ok: true, taskId };
    }
    // Snapshot from/to BEFORE the cancel so the pointer's dual-party scope is
    // read off pre-mutation metadata (cancelTask flips status in place today,
    // but a future GC/eviction could remove the task — capture first).
    const cancelTarget = store.getTask(taskId);
    // Company mode: a company task is canceled by the pane that created it,
    // the same rule the daemon applies when it holds the task.
    if (cancelTarget) {
      const callerWs = store.workspaces.find((w) => w.id === workspaceId);
      const callerLeaves = callerWs ? getWorkspaceLeafPanes(callerWs) : [];
      const rawCallerPtyId = typeof params.senderPtyId === 'string' ? params.senderPtyId : '';
      const callerPtyId = isTerminalPtyInLeaves(callerLeaves, rawCallerPtyId) ? rawCallerPtyId : '';
      const refusal = companyCancelRefusal(cancelTarget, {
        workspaceId,
        paneId: resolveSenderPaneAddress(callerLeaves, callerPtyId)?.paneId,
        trusted: params.operatorOrigin === true || params.trustedLane === true,
      });
      if (refusal) return { error: `a2a.task.cancel: ${refusal}` };
    }
    const result = store.cancelTask(taskId, workspaceId);
    if (!result.ok) return { error: `a2a.task.cancel: ${result.error}` };
    // Tee the cancellation onto the bus (cancelled), strictly AFTER the
    // store set(). State is terminal 'canceled'; reuse the pre-cancel snapshot
    // for from/to (immutable identity).
    if (cancelTarget) emitA2aTaskEvent(cancelTarget, 'cancelled', 'canceled');
    return { ok: true, taskId };
  }

  if (method === 'a2a.broadcast') {
    const rawMessage = typeof params.message === 'string' ? params.message : '';
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    if (!workspaceId) return { error: 'a2a.broadcast: missing "workspaceId". Ensure WMUX_WORKSPACE_ID is set.' };
    if (!rawMessage) return { error: 'a2a.broadcast: missing "message"' };
    let message: string;
    try { message = validateMessage(rawMessage); } catch (e) {
      return { error: `a2a.broadcast: ${e instanceof Error ? e.message : 'invalid'}` };
    }

    const sender = store.workspaces.find((w) => w.id === workspaceId);
    const fromName = sender?.name ?? workspaceId.substring(0, 8);

    // Deliver to all other workspaces via PTY paste. A broadcast is
    // unaddressed BY DEFINITION, so it carried the #1336 hazard at the widest
    // possible blast radius: it pasted the body plus Enter into each
    // workspace's first terminal leaf — brain ptys and plain shells included —
    // and counted every one of them as `sent`. It now writes only to a pane
    // with a detected agent (the first one, keeping the historical
    // one-pane-per-workspace volume), and the counts say what really happened.
    let sent = 0;
    let skipped = 0;
    const withheld: Array<{ workspace: string; reason: string; detail: string }> = [];
    const operator = a2aOperatorOrigin(params);
    for (const ws of store.workspaces) {
      if (ws.id === workspaceId) continue;
      const pick = resolveUnaddressedDelivery(findLeafPanes(ws.rootPane), store.surfaceAgent, {
        agentAlive: store.agentAliveByPtyId,
        commandRunning: store.commandRunningByPtyId,
      });
      // Several agent panes: write to ALL of them rather than picking one
      // arbitrarily (CodeRabbit, Major) — an announcement addressed to nobody
      // in particular belongs to every agent in the workspace, and dropping it
      // would silence the broadcast for exactly the busiest workspaces.
      // `sent` still counts WORKSPACES reached, so its meaning is unchanged.
      const ptyIds = pick.kind === 'agent'
        ? [pick.address.ptyId]
        : pick.kind === 'ambiguous'
          ? pick.candidates.map((c) => c.ptyId)
          : [];
      if (ptyIds.length === 0) {
        skipped++;
        continue;
      }
      // Each pane is gated on its own: an approval in front of one agent pane
      // withholds only that write.
      const writes = await Promise.all(ptyIds.map((ptyId) => deliverA2aText(
        ptyId,
        formatA2aBroadcast(fromName, message, undefined, a2aFormatOptionsFor(ptyId)),
        operator,
      )));
      for (const w of writes) {
        if (w.refused) withheld.push({ workspace: ws.name, reason: w.refused.reason, detail: w.refused.detail });
      }
      if (writes.some((w) => w.ptyId)) sent++;
    }
    // `skipped` counts workspaces with no detected agent pane — previously
    // these were counted as delivered while their shells got the paste.
    // `withheld` names each agent pane write the approval gate refused.
    return withheld.length > 0
      ? { ok: true, sent, skipped, withheld, hint: BROADCAST_WITHHELD_HINT }
      : { ok: true, sent, skipped };
  }

  if (method === 'meta.setSkills') {
    const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
    const rawSkills = Array.isArray(params.skills) ? params.skills : [];
    if (!workspaceId) return { error: 'meta.setSkills: missing "workspaceId". Ensure WMUX_WORKSPACE_ID is set.' };
    // Accept string[] (from MCP) and convert to AgentSkill[]
    const skills: AgentSkill[] = rawSkills.map((s: unknown) =>
      typeof s === 'string' ? { id: s, name: s } : s as AgentSkill,
    );
    store.setAgentSkills(workspaceId, skills);
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Unknown method
  // -------------------------------------------------------------------------

  return { error: `unknown method: ${method}` };
}

// ---------------------------------------------------------------------------
// Browser Surface helpers
// ---------------------------------------------------------------------------

/**
 * Finds the active browser Surface in the given workspace state.
 * Returns the surface's ptyId (used as a DOM element ID key) and the webview
 * element, or an error string when nothing is found.
 */
function findActiveBrowserWebview(
  store: ReturnType<typeof import('../stores').useStore.getState>,
): HTMLElement | { error: string } {
  const ws = store.workspaces.find((w) => w.id === store.activeWorkspaceId);
  if (!ws) return { error: 'browser: no active workspace' };

  // Walk through all leaf panes and look for a browser surface.
  const leaves = getLeafPanes(ws.rootPane);
  for (const leaf of leaves) {
    const activeSurface = leaf.surfaces.find((s) => s.id === leaf.activeSurfaceId);
    // Never a bot's own tab: only a call that names one may reach it.
    if (activeSurface?.surfaceType === 'browser' && !botOfBrowserPartition(activeSurface.browserPartition)) {
      // The Pane component renders a webview with data-surface-id attribute.
      // Escape surfaceId to prevent CSS selector injection
      const safeSurfaceId = CSS.escape(activeSurface.id);
      const webview = document.querySelector<HTMLElement>(
        `webview[data-surface-id="${safeSurfaceId}"]`,
      );
      if (webview) return webview;
    }
  }

  return { error: 'browser: no active browser surface found' };
}

/**
 * Finds a specific browser Surface's webview by surfaceId.
 * Falls back to findActiveBrowserWebview if surfaceId is not provided.
 */
function findBrowserWebviewBySurfaceId(
  store: ReturnType<typeof import('../stores').useStore.getState>,
  surfaceId?: string,
): HTMLElement | { error: string } {
  if (!surfaceId) return findActiveBrowserWebview(store);

  const safeSurfaceId = CSS.escape(surfaceId);
  const webview = document.querySelector<HTMLElement>(
    `webview[data-surface-id="${safeSurfaceId}"]`,
  );
  if (webview) return webview;
  return { error: `browser: surface ${surfaceId} not found or not a browser` };
}

async function handleBrowserNavigate(
  store: ReturnType<typeof import('../stores').useStore.getState>,
  url: string,
  surfaceId?: string,
): Promise<unknown> {
  // A bot's tab has no <webview>: main opens the address in its page.
  if (surfaceId && botTabsOf(store.workspaces).some((t) => t.surfaceId === surfaceId)) {
    store.updateBrowserUrl(surfaceId, url);
    await window.electronAPI.browser.botPages.navigate(surfaceId, url);
    return { ok: true, url };
  }
  const webview = findBrowserWebviewBySurfaceId(store, surfaceId);
  if ('error' in webview) return webview;

  const wv = webview as HTMLElement & { loadURL: (url: string) => Promise<void> };
  await wv.loadURL(url);
  return { ok: true, url };
}
