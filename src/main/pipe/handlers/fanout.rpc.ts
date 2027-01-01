import { setWorkflowFanout } from '../../factory/workflowFanout';
import crypto from 'node:crypto';
import type { WorkflowDispatchBinding } from '../../factory/workflowFanout';
// ─── task.fanout.start — fan-out on the pipe / MCP surface ─────────────────
//
// J1 fan-out (one prompt → N isolated worktree tasks) was renderer-only: the
// GUI modal invoked `fanout:start` over ipcMain and the pipe RpcRouter had no
// registration, so an MCP client could not run one. This handler is that
// registration — but it is NOT "the IPC handler with a router line". The IPC
// path trusts every field because a human typed it into the modal; the wire
// does not. So this handler builds a FanOutRequest from a STRICT SUBSET of
// caller input plus server-derived values, and shares the IPC path's
// FanOutService instance (idempotency is an instance property).
//
// The gates, in order:
//
//   R4 origin allowlist — `ctx.origin === 'local'` or reject. Verbatim from the
//      a2a execute precedent (a2a.rpc.ts): fan-out spawns N processes and
//      mutates a git repository, so remote/undefined/unknown fail closed.
//   R2 identity — verifiedWorkspaceId is RESOLVED from senderPtyId via the
//      renderer (the D5 anchor a2a.channel.* mutations use), never read from
//      params — sending one is REJECTED, on the same reasoning as repoPath
//      below. An unresolvable caller gets nothing. `memberId` is likewise not
//      a wire field: it is the caller's coordinate in the mission-channel
//      roster, and accepting it without the reserved-identity guards would let
//      a caller stamp its missions under someone else's name.
//   R3 repo confinement — the fan-out repo is the git toplevel of the cwd of
//      the CALLER'S OWN SURFACE (the pane whose ptyId === senderPtyId),
//      realpath'd, and re-derived once more after the approval so the repo the
//      user saw is the repo that gets mutated. `repoPath` is NOT a wire field:
//      a caller-supplied one is REJECTED, not ignored, because silently
//      ignoring it would let a caller believe it fanned out over repo B when it
//      actually fanned out over repo A.
//   R1 agentCmd — never read from the wire. FanOutService.buildInitialCommand
//      interpolates it UNQUOTED into `<agentCmd> "$(cat '<path>')"` and writes
//      that to a PTY, so a wire value is plain shell injection. Forced to
//      FANOUT_WIRE_AGENT_CMD. (The prompt body itself never reaches the shell
//      parser: it goes to prompt.md, read back through a single-quoted path.)
//   R5/R6 caps — N ≤ FANOUT_MAX_TASKS, effective prompt ≤
//      FANOUT_PROMPT_MAX_BYTES, title ≤ CHANNEL_TOPIC_MAX, checked here (not
//      only inside the service) so the wire gets a wire-shaped rejection and an
//      oversized array is bounded before any per-element work.
//   R7 approval — see below.
//   R8 runaway brakes — depth-1 (a fan-out task cannot fan out), the app-wide
//      live / hourly caps, and the audit record written before anything
//      spawns (worktask/fanoutGuards.ts). With approval off by default these
//      are what stop a loop.
//
// Asynchrony is forced, not chosen: the MCP client's RPC deadline is 10s
// (wmux-client.ts) and one task's renderer spawn alone is allowed 30s. So the
// call is accept-then-poll — re-send the same idempotencyKey to get
// awaiting_approval / running / completed / denied. The poll answer comes from
// FanOutService's existing G1 bookkeeping plus the gate map below.
//
// R7 — by default fan-out does NOT ask (owner decision 2026-09-24): the
// renderer answers `fanout.requestApproval` with outcome 'auto', shows one
// toast, and R8's brakes carry the load. The Settings switch (main-side,
// fanoutWorkerPolicy.ts — main decides and passes `requireApproval`) turns the
// ask back on, and then it is NOT the a2a execute gate:
//
//   * It reuses the execute approval queue and dialog (one inbox, one timer),
//     but it goes through requestFanOutApproval, which does NOT consult
//     `a2aAutoApproveExecute`. That toggle is consent for A2A background
//     execution; it is not consent for creating N git worktrees and branches,
//     and letting it cover fan-out would silently widen a setting the user
//     agreed to for a different action.
//   * Because the call is async, the prompt no longer blocks the caller — so
//     the 30s auto-deny costs nothing except the fan-out. But it must not cost
//     it SILENTLY: an unattended fleet learns via the poll, which reports
//     `status: 'denied'` with the reason (declined / timeout / unavailable /
//     repo-moved) rather than letting the key go quiet.
//   * The prompt shows the EFFECTIVE prompt of every task — shared + per-task,
//     exactly what each agent is handed — and says so in bytes when it has to
//     cut. A preview built from the shared prompt alone can be filled with 500
//     benign characters while the real instructions ride in `taskPrompts`, and
//     an approval given to a preview that does not contain the instructions is
//     not consent (see buildFanOutPreview).
//
// Residual: `senderPtyId` arrives in params, not from the connection peer PID,
// so a same-user process can forge it — the #113 ceiling documented at length
// in a2a.channel.rpc.ts. Attribution here also carries privilege: a caller
// naming a pane whose live Claude runs in bypass gets bypass workers (see
// fanoutInheritedMode.ts). That is inside the same ceiling: a same-user process
// can already type into such a pane or start its own bypass agent. What keeps
// the inheritance narrow is that only a Claude MCP caller, never a plugin host
// or a brain, inherits, and only on the daemon's process truth for that pane.

import * as path from 'node:path';
import * as fs from 'node:fs';
import type { BrowserWindow } from 'electron';
import type { RpcRouter } from '../RpcRouter';
import { isHostedCaller, type RpcContext } from '../../../shared/rpc';
import { agentSlugOf } from '../paneCaller';
import { defaultBranchRefusal, noteBotRepoDefaultBranch, type DefaultBranchNote } from '../../agents/botWorkerDefaultBranch';
import { HUMAN_WORKSPACE_ID, CHANNEL_TOPIC_MAX } from '../../../shared/channels';
import {
  FANOUT_MAX_TASKS,
  FANOUT_PROMPT_MAX_BYTES,
  WORKTASK_IDEMPOTENCY_CAP,
} from '../../../shared/workTask';
import { ORCH_ROLES } from '../../../shared/orchestratorRole';
import { sendToRenderer } from './_bridge';
import { resolvePaneForPty, resolvePtyOwnerWorkspace } from '../../workspace/ptyOwnership';
import { isSpawnId } from '../../../shared/a2aSpawn';
import type { A2aBundleManifestV1 } from '../../../shared/a2aBundle';
import { A2A_BUNDLE_ASK_RPC, bringBackRefusalText, isBundleBringBackRefusal, type BundleBringBackRefusal, type HomeRepoConfigKind } from '../../../shared/a2aBundleAsk';
import { BUNDLE_IMPORT_WARNING_TEXT, importBundle, importGit, openHomeRepo, type ImportGit } from '../../worktask/bundleImport';
import { REMOTE_FANOUT_AGENT, REMOTE_TASK_FOOTER, remoteFanoutDepsOf, remoteFanoutRefusal, remoteKeyRows, startRemoteFanout, type RemoteFanoutDeps } from '../../worktask/remoteFanout';
import { git as runGit } from '../../git/git';
import type { DaemonClient } from '../../DaemonClient';
import { hostCwdForPane, type DaemonRpc } from '../../pty/wslCallerCwd';
import type { FanOutRequest, FanOutService, FanOutTaskResult } from '../../worktask/FanOutService';
import { childMayFanOut, getFanOutGuards, fanoutDepthVerdict, launchedAuditTask, promptDigest, refreshDormantTaskWorkspaces, type FanOutGuards } from '../../worktask/fanoutGuards';
import { effectiveFanoutDepth, loadFanoutRequireApproval, loadFanoutTasksPerCall, loadFanoutWorkerPermissionMode } from '../../worktask/fanoutWorkerPolicy';
import { callerPaneRunsBypass, inheritWorkerMode, type FanoutWorkerModeSource } from '../../worktask/fanoutInheritedMode';
import { workerLaunchFlags, type FanoutWorkerPermissionMode } from '../../../shared/workerLaunch';
import { loadFanoutPresets } from '../../worktask/fanoutPresets';
import { loadCustomAgents } from '../../worktask/customAgents';
import { customAgentLaunchCheck } from '../../worktask/customAgentApprovals';
import { findCustomAgent } from '../../../shared/customAgents';
import { sanitizeFanoutOrigin, type FanoutOrigin } from '../../../shared/fanoutOrigin';
import {
  approvedRoleBindings,
  describeFanoutAgentChoice,
  fanoutEffortIgnored,
  fanoutPresetKey,
  fanoutPresetOutputFolder,
  validateFanoutAgentChoice,
  type FanoutAgentChoice,
  type FanoutPreset,
} from '../../../shared/fanoutPreset';
import { childScopeWithin, validateFanoutTaskGraph, type FanoutTaskGraph } from '../../../shared/fanoutTaskGraph';
import { unreadEntry } from '../../../shared/agreedFiles';
import { agentRow } from '../../../shared/agentIdentity';
import { machineHealthSpawnGate, type SpawnGateVerdict } from '../../health/spawnGate';
import { noteUsageReserveHeld, usageReserveHoldForAccount, usageReserveHoldForWorkspace, usageReserveRefusalText, type UsageReserveHold } from '../../usage/usageReserve';
import { defaultTaskPaneShell, heldHomeKey, notePoolCallerFallback, openWorkersOn, pickFromPool, pickPoolTask, poolAllHeld, poolCandidates, poolClaudeAccounts, poolFallsBackToCaller, poolHeldInPlace, poolTaskCallerLine, poolUsageKey, preparePool, registerPoolCreateReserveHold, type PreparedPool } from '../../worktask/fanoutAccountPool';
import { getWslAccountState, type WslAccountState, type WslPlace } from '../../account/wslAccountState';
import { POOL_DEFAULT_ACCOUNT, poolRefusalText } from '../../../shared/fanoutAccountPool';
import { getAccountStore } from '../../account/accountStore';
import { botTemplate, type BotBinding, type BotProfile } from '../../../shared/bot';
import { LOOK_TURN_SURFACE_REFUSAL, SHARED_SURFACE } from '../../../shared/botSurface';
import { WAKE_LIMITS, botFanoutIdempotencyKey, wakeAskedAt, type HeldFanoutArgs, type HeldWakeKind, type WakeItem } from '../../../shared/wake';
import { getBotStore } from '../../factory/botStore';
import { OWNER_CANCELLED_ITEM, getBotWorkItemStore, linkStartedTask, taskItemRefusal } from '../../factory/botWorkItems';
import { askedWords, doneMeansMissing, parseDoneMeans, withDoneMeans } from '../../factory/doneMeans';
import { withBotWorkerAgent } from '../../../shared/botWorkerAgent';
import { keysAskedAbout, parseSecretNames, secretNamesRefusal } from '../../factory/secretGrants';
import { getSecretStore } from '../../factory/secretStore';
import { within } from '../../factory/connectedFolders';
import { ownRepoFor } from '../../factory/ownRepo';
import { getKeyAsks, joinReasons, keyReason, leaveReason, type AskReason, type KeyAskInput } from '../../factory/keyAsk';
import { giveBackKeyPermit, spendKeyPermit, useKeyPermit } from '../../factory/keyPermits';
import { recordSignInUse } from '../../factory/vaultLog';
import { getConnectorStore, isConnectionKey, type ConnectorStore } from '../../factory/connectorStore';
import { gatewayConnectorsOf, gatewayReadyRefusal, gatewayShapeRefusal, workerGatewayOAuth, type GatewayOAuth } from '../../connectors/workerGateway';
import { conversationRemembers, foldersOfWords, conversationMarks, conversationSignedIn, conversationTainted, noteMarkRefusal, signedInRefusal } from '../../factory/conversationMarks';
import { probeBotExecSupport } from '../../factory/botExecSandbox';
import { checkConnector } from '../../connectors/checkConnector';
import type { ConnectorCheckResult } from '../../../shared/connectorCheck';
import { resolveClaudeExecutable } from '../../claude/resolveClaudeExecutable';
import { CONNECTOR_LIMITS, CONNECTOR_NAME_RE, CONNECTOR_WORKER_AGENTS, type Connector } from '../../../shared/botConnector';
import { codexConnectorRefusal } from '../../../shared/codexWorkerGuard';
import { BOT_SECRET_LIMITS } from '../../../shared/botSecret';
import { getBotRuntime } from '../../factory/BotRuntime';
import { botResearchRoot } from '../../factory/botFolderPath';
import { getWmuxDir } from '../../../daemon/config';
import { RESEARCH_PRESET } from '../../../shared/ledger';
import type { RoutineRun } from '../../../shared/wake';
import type { BaseGate } from '../../worktask/TaskGateRunner';
import { repoBaseGate } from '../../factory/verifyPreset';

/** The bot preset whose worker grades a PR head (botFanoutPresets.ts). */
const VERIFY_PRESET = 'verify';
import { GENERAL_THREAD, dmThreadId, parseThreadId, prThreadId, taskOriginThread, type ThreadId } from '../../../shared/room';
import { normalizeRepoKey } from '../../../shared/repoKey';
import { isOriginPin } from '../../../shared/originPin';
import { parseRemoteKey } from '../../github/PrProvider';
import { originUrlRepoKey, readRawOriginUrl } from '../../worktask/workerGit';
import { getFactorySettings } from '../../factory/factorySettings';
import { getBotFanoutReceipts } from '../../factory/botFanoutReceipts';
import { routineRunRefusal } from '../../factory/routineRuns';
import { noticeWorkerStarts, plainStartFailure, type BotWorkerStartOutcome } from '../../factory/botNotices';
import { GUEST_TURN_STARTS_NO_WORKERS, conversationHoldsBoth, guestOfWake, lookGate, routineHoldsBoth, runningWakeTainted } from '../../factory/wakeTaint';
import { botThreadRefusal, resolveRoomPorts, runningWake } from '../../factory/roomWriter';
import { getHandoffRouter } from '../../factory/handoffRouter';
import { emitBotHook } from '../../factory/botHooks';
import { getTaskAsks } from '../../factory/taskAsks';
import { checkWorkerHours, recordWorkerStart, workerSlotsFull, type BotUsage, type WorkerSlotsFull } from '../../factory/budget';
import { sameFanoutBefore } from '../../factory/earlierRuns';
import { getHeldFanouts, heldFanoutFingerprint, heldFanoutReserved, heldFanoutStarted, heldWakeIsFor } from '../../factory/heldFanouts';
import { botFanoutPreset, botFanoutPresetList, botPresetCheckoutRefusal, botReviewHost, composeBotWorkerPrompt } from '../../worktask/botFanoutPresets';
import { getFactLog } from '../../factory/factLog';
import { currentWakeItem, dropQueuedHeldFanoutWakes, getWakeQueue } from '../../factory/wakeQueue';
import { isWakeStoppedByOwner } from '../../factory/factoryStop';
import { getAgentSlots, refreshSlotLiveness } from '../../factory/agentSlots';
import { countOpenBotWorkers, openBotWorkers, verdictedTaskIds } from '../../factory/openBotWorkers';

/** Per worker CLI: why a connection cannot reach its workers, or null. */
const CONNECTOR_AGENT_REFUSAL: Readonly<Record<string, (c: Connector) => string | null>> = { codex: codexConnectorRefusal };

type GetWindow = () => BrowserWindow | null;

/**
 * R1 — the agent command wire callers get, always. NEVER read from params:
 * FanOutService.buildInitialCommand interpolates this verbatim into
 * `${agentCmd} "$(cat '<path>')"` and writes it to a PTY, so a caller-supplied
 * value is arbitrary command execution. This matches the value the GUI modal
 * pre-fills, so wire and GUI fan-outs launch the same agent.
 */
export const FANOUT_WIRE_AGENT_CMD = 'claude';

/** The renderer prompt auto-denies at 30s. The wire call no longer waits on the
 *  verdict (accept-then-poll), so this deadline only bounds how long the
 *  detached approval hop may hang before we record the fan-out as denied. */
const APPROVAL_TIMEOUT_MS = 45_000;
/** How long a bot's new fan-out waits for a fresh read of its workers' panes
 *  before the caps are checked on what is already known (#2255). */
const LIVENESS_WAIT_MS = 2_000;
/** The extra wait for a WSL start place still being read from a slow daemon
 *  (fan-outs whose task panes start WSL only). */
const START_PLACE_WAIT_MS = 8_000;

/** Resolves when `work` settles or after `ms`, whichever is first. */
async function withinMs(work: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!work) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work.catch(() => undefined), new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Upper bound on a caller-chosen idempotency key. The key is retained in the
 * gate maps below AND captured by every detached approval closure, so an
 * unbounded one is a memory amplifier that also lands verbatim in the daemon
 * log. 128 bytes fits every uuid/ulid shape a caller would legitimately mint.
 */
export const FANOUT_IDEMPOTENCY_KEY_MAX_BYTES = 128;

/** How many TERMINAL keys are remembered. Body-free, so it is set far above the
 *  result LRU — see the tombstone note in registerFanOutRpc. */
export const FANOUT_TOMBSTONE_CAP = 10_000;

/** Total byte budget for the approval preview, split evenly across tasks so no
 *  single task's prompt can crowd the others out of the dialog. */
export const FANOUT_PREVIEW_MAX_BYTES = 4096;
/** …but never below this per task, so a max-size fan-out still shows each
 *  task's opening instructions rather than a line of ellipses. */
const FANOUT_PREVIEW_MIN_TASK_BYTES = 256;

/** Why a fan-out never started. Reported on the poll so an unattended fleet
 *  learns WHY instead of watching a key go quiet. */
export type FanOutDenyReason = 'declined' | 'timeout' | 'unavailable' | 'repo-moved' | 'audit-unavailable' | 'usage-reserve' | 'custom-agent';

const DENY_MESSAGE: Record<FanOutDenyReason, string> = {
  declined: 'the user denied the fan-out approval prompt',
  timeout: 'the fan-out approval prompt expired with no answer (no one was at the keyboard)',
  unavailable: 'the fan-out approval prompt could not be shown (the wmux window is unavailable)',
  'repo-moved':
    "the calling terminal's repository changed between the request and the approval, so the approved repository is no longer the one that would be modified",
  'audit-unavailable': 'the fan-out audit log could not be written, and a fan-out that leaves no record does not run',
  'usage-reserve': 'the usage reserve held its account when it was about to launch',
  'custom-agent': 'a task\'s role runs a custom agent that is not allowed to start',
};

/**
 * Cut `s` to `maxBytes` of UTF-8 and SAY SO. The byte count is the point: a
 * preview that just stops is indistinguishable from a prompt that ended, which
 * is precisely how a truncated preview launders instructions past the user.
 */
function truncateUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.byteLength <= maxBytes) return s;
  // Slicing mid-codepoint yields a trailing U+FFFD — drop it rather than show
  // the user a corrupted last character.
  let head = buf.subarray(0, maxBytes).toString('utf8');
  if (head.endsWith('�')) head = head.slice(0, -1);
  const dropped = buf.byteLength - Buffer.byteLength(head, 'utf8');
  return `${head}\n…(${dropped} bytes truncated)`;
}

/**
 * The approval preview: one block per task carrying that task's EFFECTIVE
 * prompt — shared + its own, joined exactly as FanOutService will join them.
 *
 * The predecessor built this from `[sharedPrompt, ...titles]`, which omitted
 * `taskPrompts` entirely. Since each task's prompt may be FANOUT_PROMPT_MAX_BYTES
 * (8 KB) on its own, that let a caller park 500 harmless characters in the
 * shared prompt and put the real instructions in the per-task ones: the user
 * approved N autonomous agents without seeing a character of what they were
 * told. Titles alone are not instructions, and a preview is not consent unless
 * it contains what is actually injected.
 */
export function buildFanOutPreview(
  sharedPrompt: string,
  titles: string[],
  taskPrompts: string[],
  roles: string[] = [],
  agents: string[] = [],
  graph?: FanoutTaskGraph,
): string {
  const perTask = Math.max(
    FANOUT_PREVIEW_MIN_TASK_BYTES,
    Math.floor(FANOUT_PREVIEW_MAX_BYTES / Math.max(1, titles.length)),
  );
  return titles
    .map((title, k) => {
      const own = typeof taskPrompts[k] === 'string' ? taskPrompts[k] : '';
      const effective = [sharedPrompt, own].filter((p) => p.length > 0).join('\n\n');
      const body =
        effective.length > 0
          ? truncateUtf8(effective, perTask)
          : '(no prompt — this task opens an agent pane with nothing typed into it)';
      // The role decides which agent CLI and model this task launches on, so it
      // belongs in what the operator approves: consenting to a prompt is not
      // consenting to run it on whatever the caller picked. Roles come from the
      // closed ORCH_ROLES vocabulary, so there is nothing to neutralize here.
      const role = typeof roles[k] === 'string' && roles[k].length > 0 ? ` [role: ${roles[k]}]` : '';
      // A preset row / agents[k] is already concrete (CLI + model), so it is
      // printed as what runs, not as a name that resolves elsewhere.
      const agent = typeof agents[k] === 'string' && agents[k].length > 0 ? ` [agent: ${agents[k]}]` : '';
      // Scope and ordering change what the task is allowed to do and when it
      // runs, so they are part of what is approved. Dependencies are printed
      // 1-based, like the task headers they refer to.
      const files = graph?.files[k]?.length ? ` [files: ${graph.files[k].join(', ')}]` : '';
      const after = graph?.dependsOn[k]?.length ? ` [after: ${graph.dependsOn[k].map((j) => `task ${j + 1}`).join(', ')}]` : '';
      return `── task ${k + 1}/${titles.length}: ${title}${role}${agent}${files}${after}\n${body}`;
    })
    .join('\n\n');
}

/**
 * Pre-start half of the poll contract. FanOutService owns the post-start half
 * (running / done); everything before `start()` is called lives here:
 *
 *   awaiting — accepted, approval prompt is up. Evictable: it holds nothing a
 *              re-request cannot rebuild, and a double spawn is still blocked
 *              by FanOutService's own in-flight/result idempotency.
 *   denied   — TERMINAL, never started, carries the reason
 *   started  — TERMINAL, start() was called; the service is the authority from
 *              here on. Kept so that a poll arriving AFTER the service's result
 *              LRU has evicted the key answers "expired" instead of restarting
 *              a fan-out that already spawned tasks.
 */
type GateState = { phase: 'awaiting' };
type Tombstone =
  | { phase: 'denied'; reason: FanOutDenyReason; /** usage-reserve: the hold's reset, and whether the bot's request is held. */ untilMs?: number; held?: boolean }
  | { phase: 'started' };

/** Typed wire error, shaped like the a2a.channel.* / task.mission.* envelope so
 *  MCP tools can branch on `error.code` instead of parsing a message. */
function deny(code: string, message: string): { ok: false; error: { code: string; message: string } } {
  return { ok: false, error: { code, message } };
}

/** Reject obviously hostile path input before it reaches `git` as a cwd.
 *  Belt-and-braces: the path is passed as a child-process cwd, never as an
 *  argv element, so this is not the load-bearing defence (R3's toplevel
 *  comparison is) — it just keeps control characters and flag-looking strings
 *  out of the process table and the logs. */
function normalizeRepoInput(raw: string, platform: NodeJS.Platform = process.platform): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('-')) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  // The host's own path rules (identical to `path` on a real host; explicit so
  // a test can stand in for win32).
  return (platform === 'win32' ? path.win32 : path.posix).resolve(trimmed);
}

/**
 * git toplevel of `dir`, realpath'd, or null. `--show-toplevel` so any
 * subdirectory of the caller's repo normalises to the same answer, and realpath
 * so a symlinked worktree cannot alias a different repository.
 *
 * `refusal` is what git said when it answered no root. It is not always "not a
 * repository": Git for Windows refuses a WSL caller's `\\wsl$\…` repository
 * for "dubious ownership", and the caller needs that cause to fix it.
 */
async function repoRootOf(dir: string): Promise<{ root: string | null; refusal: string }> {
  const res = await runGit(['rev-parse', '--show-toplevel'], dir);
  if (res.code !== 0) return { root: null, refusal: gitRefusal(res.stderr) };
  const top = res.stdout.trim();
  if (top.length === 0) return { root: null, refusal: '' };
  try {
    return { root: fs.realpathSync(top), refusal: '' };
  } catch {
    return { root: top, refusal: '' };
  }
}

/**
 * `dir`'s origin as a repo key, or null: no origin, git failed, or an address
 * with no `host/owner/repo` (a local path). Kept only when task_push reads the
 * same key back from that address (worktask/workerGit.ts), so a recorded key
 * always matches the task's own origin.
 */
async function originRepoKeyOf(dir: string): Promise<string | null> {
  try {
    // origin's URL as the repository config holds it first: the address
    // task_push compares against (get-url applies an owner's
    // `url.*.insteadOf`).
    const raw = await readRawOriginUrl(runGit, dir);
    const rawKey = raw === null ? null : normalizeRepoKey(parseRemoteKey(raw));
    if (raw !== null && rawKey && originUrlRepoKey(raw) === rawKey) return rawKey;
    const res = await runGit(['remote', 'get-url', 'origin'], dir);
    if (res.code !== 0) return null;
    const url = res.stdout.trim();
    const key = normalizeRepoKey(parseRemoteKey(url));
    return key && originUrlRepoKey(url) === key ? key : null;
  } catch {
    return null;
  }
}

/** git's stderr as one bounded line, for an error message. */
function gitRefusal(stderr: string): string {
  return stderr.replace(/\s+/g, ' ').trim().slice(0, 400);
}

/**
 * R2 — resolve the caller's workspace from a verified senderPtyId. Identical
 * anchor + resolution to a2a.channel.rpc.ts (the renderer answers which
 * workspace owns that pty RIGHT NOW). '' when unresolvable.
 */
async function resolveCallerWorkspace(getWindow: GetWindow, senderPtyId: string): Promise<string> {
  if (!senderPtyId) return '';
  try {
    // Mirror-first (workspace/ptyOwnership.ts); renderer round-trip fallback.
    const wsId = await resolvePtyOwnerWorkspace(getWindow, senderPtyId);
    return wsId ?? '';
  } catch {
    // Renderer unavailable (early boot / reload) — unresolvable, fail closed.
    return '';
  }
}

/**
 * Which pane asked (#1575): the caller's ptyId turned into the pane's stable
 * ids and a snapshot of its name, by the renderer that owns the layout,
 * scoped to the fan-out's owning workspace. Resolved ONCE per fan-out, at
 * request time, and carried unchanged to every task's spawn — so a pane that
 * closes (or whose ptyId is reused) before the tasks spawn cannot split the
 * fan-out or hand its tasks to another pane. Display data only: any failure
 * records no requester rather than refusing the fan-out.
 *
 * Trust: the ptyId is the caller-supplied senderPtyId — the same basis the
 * fan-out's ownership rests on, no more.
 */
async function resolveCallerOrigin(
  getWindow: GetWindow,
  senderPtyId: string,
  ownerWorkspaceId: string,
): Promise<FanoutOrigin | undefined> {
  if (!senderPtyId || !ownerWorkspaceId) return undefined;
  try {
    const res = await sendToRenderer(getWindow, 'fanout.resolveOrigin', {
      ptyId: senderPtyId,
      workspaceId: ownerWorkspaceId,
    });
    const origin = sanitizeFanoutOrigin((res as { origin?: unknown } | null)?.origin);
    return origin?.kind === 'pane' ? origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * R3 — the cwd of the CALLER'S OWN SURFACE: the pane whose ptyId is the
 * senderPtyId we just verified, and that surface's live cwd (OSC 7 / prompt
 * scrape), via `surface.list`.
 *
 * NOT `workspace.list` → `metadata.cwd`. That value is workspace-scoped and
 * tracks whichever surface last changed directory, so reading it would let a
 * SIBLING pane in the caller's workspace choose the repository that the caller
 * fans out over — a target the caller never touched. Per-surface is also what
 * the dialog's `repo:` line then describes: the directory of the terminal that
 * asked.
 *
 * Residual (the renderer's, not this handler's): `surface.list` reports
 * `s.cwd || workspace.metadata.cwd`, so a surface that has never emitted a cwd
 * at all still reads the workspace-level value. A caller in that state is a
 * caller whose own shell reports no directory; narrowing it further belongs in
 * the surface projection, not here.
 */
async function resolveSenderSurfaceCwd(
  getWindow: GetWindow,
  workspaceId: string,
  senderPtyId: string,
): Promise<string> {
  let surfaces: unknown;
  try {
    surfaces = await sendToRenderer(getWindow, 'surface.list', { workspaceId });
  } catch {
    return '';
  }
  if (!Array.isArray(surfaces)) return '';
  for (const entry of surfaces) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (row['ptyId'] !== senderPtyId) continue;
    // trimStart, not trim: a trailing space is part of a WSL directory name
    // (`/mnt/d/x/repo `), and dropping it here would name the sibling `repo`.
    // The host-path normalizer trims what is left after translation.
    return typeof row['cwd'] === 'string' ? row['cwd'].trimStart() : '';
  }
  return '';
}

/**
 * The pty an orchestrator BRAIN anchors its fan-out to: its workspace's active
 * pane's active surface — the terminal the operator is looking at in the
 * workspace this brain is bound to.
 *
 * A brain is a subprocess with no pane ancestry, so it has no senderPtyId of
 * its own and R3's "the caller's own surface" has nothing to resolve. Rather
 * than inventing a looser rule for it, it borrows ONE concrete pane and then
 * goes through the exact same derivation every other caller does. Resolved once
 * and reused for the post-approval re-check, so the operator moving their focus
 * between panes cannot turn an approved fan-out into a repo-moved denial — only
 * that pane actually changing directory can, which is the same rule a pty
 * caller lives under. '' when unresolvable, which fails the fan-out closed.
 *
 * What this does NOT claim (panel review): that the brain cannot influence
 * which repository it gets. `pane_focus` is on the commander surface, so a
 * brain can move the active pane before calling and thereby pick any repo its
 * workspace already has a pane in — and a pane that reports no cwd of its own
 * still reads the workspace-level one (the residual R3 already documents).
 * Neither escapes the workspace: ctx.commanderWorkspace is bound to exactly one
 * and every path here is scoped to it. Inside the workspace, the resolved
 * repository is printed in the approval prompt when approval is on, and is
 * always written to the audit record before anything spawns.
 */
async function resolveCommanderAnchorPtyId(
  getWindow: GetWindow,
  workspaceId: string,
): Promise<string> {
  let list: unknown;
  try {
    list = await sendToRenderer(getWindow, 'workspace.list', {});
  } catch {
    return '';
  }
  if (!Array.isArray(list)) return '';
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (row['id'] !== workspaceId) continue;
    return typeof row['activePtyId'] === 'string' ? row['activePtyId'].trim() : '';
  }
  return '';
}

/** R3, end to end: caller's surface → cwd → git toplevel. Returns the root, or
 *  the wire error to answer with. One function because the SAME derivation runs
 *  twice — once before the prompt and once after the approval — and a second
 *  copy would be a second thing to keep in step. */
async function deriveCallerRepoRoot(
  getWindow: GetWindow,
  workspaceId: string,
  senderPtyId: string,
  opts: { requireRepo: boolean; platform?: NodeJS.Platform; daemonRpc?: DaemonRpc } = { requireRepo: true },
): Promise<{ root: string } | { code: string; message: string }> {
  const reported = await resolveSenderSurfaceCwd(getWindow, workspaceId, senderPtyId);
  if (!reported) {
    return {
      code: 'FAILED_PRECONDITION',
      message:
        "task.fanout.start could not determine the calling terminal's working directory — the fan-out anchors on a pane whose cwd is a git repository",
    };
  }
  // A WSL pane reports a Linux cwd; translate it before the host's path rules
  // touch it (`/mnt/d/x` would otherwise resolve to `C:\mnt\d\x`).
  const host = await hostCwdForPane(reported, senderPtyId, opts);
  if ('error' in host) {
    return { code: 'FAILED_PRECONDITION', message: `the calling terminal's working directory has no Windows path: ${host.error}` };
  }
  const resolved = normalizeRepoInput(host.cwd, opts.platform);
  if (!resolved) {
    return { code: 'FAILED_PRECONDITION', message: `the calling terminal has an unusable working directory` };
  }
  const { root, refusal } = await repoRootOf(resolved);
  if (!root && !opts.requireRepo) {
    // worktree:false needs no repository: the tasks write into their own
    // folders under the wmux data dir. The anchor is still the caller's own
    // directory (realpath'd), so the audit names where the request came from
    // and the post-approval check still catches a terminal that moved.
    try {
      return { root: fs.realpathSync(resolved) };
    } catch {
      return { root: resolved };
    }
  }
  if (!root) {
    return {
      code: 'FAILED_PRECONDITION',
      message: `the calling terminal's directory is not inside a git repository: ${resolved}${refusal ? ` (git: ${refusal})` : ''}`,
    };
  }
  return { root };
}

/** Parsed + capped task list. `titles[k]` pairs with `taskPrompts[k]` and
 *  `roles[k]` ('' = no role for that task). */
interface ParsedTasks {
  titles: string[];
  taskPrompts: string[];
  roles: string[];
}

/**
 * R5/R6 — validate the task list against the SAME caps the GUI enforces.
 * Pairing happens before filtering so a non-string title cannot shift a task's
 * prompt onto its neighbour (the regression fanout.handler's normalizeRequest
 * fixed on the IPC side).
 */
function parseTasks(
  params: Record<string, unknown>,
  sharedPrompt: string,
): ParsedTasks | { error: string } {
  const rawTitles = params['titles'];
  if (!Array.isArray(rawTitles)) return { error: 'titles must be an array of task titles' };
  // Bound the RAW length before any per-element work — an oversized array is
  // rejected on length, not after N trims.
  if (rawTitles.length > FANOUT_MAX_TASKS) {
    return { error: `task count ${rawTitles.length} exceeds the cap of ${FANOUT_MAX_TASKS}` };
  }
  // The limit in force is the owner's setting, at most the wire's maximum above.
  const perCall = loadFanoutTasksPerCall();
  if (rawTitles.length > perCall) {
    return { error: `task count ${rawTitles.length} exceeds the tasks-per-call limit of ${perCall} (Settings › Roles & fan-out)` };
  }
  if (params['taskPrompts'] !== undefined && !Array.isArray(params['taskPrompts'])) {
    return { error: 'taskPrompts must be an array of strings when provided' };
  }
  const rawPrompts = Array.isArray(params['taskPrompts']) ? (params['taskPrompts'] as unknown[]) : [];
  if (rawPrompts.length > FANOUT_MAX_TASKS) {
    return { error: `taskPrompts length ${rawPrompts.length} exceeds the cap of ${FANOUT_MAX_TASKS}` };
  }
  // Roles are a CLOSED vocabulary, and an unknown one is rejected rather than
  // dropped. Silently ignoring it would spawn the task on the default agent
  // while the caller believed it had asked for the reviewer's model — the same
  // "acting on a false picture" the repoPath/agentCmd rejections above exist to
  // prevent. What a role MAPS to is still the operator's to decide: an
  // in-vocabulary role with no binding configured launches the default command.
  if (params['roles'] !== undefined && !Array.isArray(params['roles'])) {
    return { error: 'roles must be an array of role names when provided' };
  }
  const rawRoles = Array.isArray(params['roles']) ? (params['roles'] as unknown[]) : [];
  if (rawRoles.length > FANOUT_MAX_TASKS) {
    return { error: `roles length ${rawRoles.length} exceeds the cap of ${FANOUT_MAX_TASKS}` };
  }
  // More roles than titles is a caller that has miscounted its own tasks, and
  // the extras would be dropped in silence — the same "acting on a false
  // picture" the repoPath/agentCmd rejections refuse to allow. (Fewer is fine:
  // a short array means the remaining tasks are unroled, which is expressible.)
  if (rawRoles.length > rawTitles.length) {
    return { error: `roles has ${rawRoles.length} entries but there are only ${rawTitles.length} titles` };
  }
  for (const [k, r] of rawRoles.entries()) {
    if (r === undefined || r === null || r === '') continue;
    if (typeof r !== 'string' || !(ORCH_ROLES as readonly string[]).includes(r)) {
      return {
        error: `roles[${k}] is not a known orchestrator role — use one of ${ORCH_ROLES.join(', ')}, or omit it`,
      };
    }
  }

  const paired = rawTitles
    .map((t, k) => ({
      title: typeof t === 'string' ? t.trim() : '',
      taskPrompt: typeof rawPrompts[k] === 'string' ? (rawPrompts[k] as string).trim() : '',
      role: typeof rawRoles[k] === 'string' ? (rawRoles[k] as string).trim() : '',
    }))
    .filter((e) => e.title.length > 0);

  if (paired.length === 0) return { error: 'at least one non-empty task title is required' };

  for (const [k, e] of paired.entries()) {
    if (e.title.length > CHANNEL_TOPIC_MAX) {
      return { error: `task ${k + 1} title exceeds ${CHANNEL_TOPIC_MAX} characters` };
    }
    // The EFFECTIVE prompt is what FanOutService will actually write to disk
    // and interpolate: shared + per-task, empty side dropped.
    const combined = [sharedPrompt, e.taskPrompt].filter((p) => p.length > 0).join('\n\n');
    if (Buffer.byteLength(combined, 'utf8') > FANOUT_PROMPT_MAX_BYTES) {
      return {
        error: `task ${k + 1} prompt exceeds ${FANOUT_PROMPT_MAX_BYTES} bytes; shorten it and reference details from a file path`,
      };
    }
  }

  return {
    titles: paired.map((e) => e.title),
    taskPrompts: paired.map((e) => e.taskPrompt),
    roles: paired.map((e) => e.role),
  };
}

export interface FanOutRpcDeps {
  /** Injected in tests; defaults to the hosted lineage/caps/audit store. */
  guards?: FanOutGuards;
  /** Injected in tests; defaults to the main-side Settings store. */
  workerPermissionMode?: () => FanoutWorkerPermissionMode;
  /** The depth a task on this PC may fan out to (default: effectiveFanoutDepth). */
  fanoutDepth?: () => number;
  /** Injected in tests; defaults to the main-side Settings store. */
  requireApproval?: () => boolean;
  /** Injected in tests; defaults to the main-side preset store. */
  presets?: () => FanoutPreset[];
  /** A bot caller's presets (never the operator's); injected in tests,
   *  defaults to the built-in role presets (worktask/botFanoutPresets.ts). */
  botPresets?: () => FanoutPreset[];
  /** Reads a WSL caller pane's distro (its daemon session's wslTarget). */
  getDaemonClient?: () => DaemonClient | null;
  /** Injected in tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Injected in tests; defaults to the factory bot runtime. */
  bot?: () => FanOutBotPort | null;
  /** A bot's repository: read its default branch for the workers' push
   *  rules (agents/botWorkerDefaultBranch). Injected in tests. */
  botDefaultBranch?: (repoRoot: string) => Promise<DefaultBranchNote>;
  /** The gate a bot's repository declares on its base, for a verify
   *  worker's prompt (default: factory/verifyPreset.ts repoBaseGate). */
  botBaseGate?: (repoPath: string) => Promise<BaseGate>;
  /** The connection library (default: the running one). */
  connectors?: () => ConnectorStore | null;
  /** The platform workers run on (default: this process's). */
  workerPlatform?: NodeJS.Platform;
  /** The usage reserve's hold on the account a workspace's workers run on
   *  (default: main/usage/usageReserve.ts). */
  usageReserveHold?: (workspaceId: string) => UsageReserveHold | null;
  /** Machine health's word on starting workers on this machine
   *  (default: main/health/spawnGate.ts). */
  machineHealthGate?: (what: string) => SpawnGateVerdict;
  /** A launch was held by the reserve: the owner is told once per hold. */
  noteUsageReserveHeld?: (hold: UsageReserveHold) => void;
  /** The reserve's hold on one account ('default' or an id): a pool worker's
   *  (default: main/usage/usageReserve.ts). */
  usageReserveHoldForAccount?: (account: string) => UsageReserveHold | null;
  /** The fan-out account pool of a caller, null when it is off (default:
   *  main/worktask/fanoutAccountPool.ts). */
  preparePool?: (callerWorkspaceId: string) => Promise<PreparedPool | null>;
  /** The pool's pick for one worker (default: fanoutAccountPool.ts pickFromPool). */
  pickFromPool?: typeof pickFromPool;
  /** Where a plain WSL pane asking for a distro starts (default:
   *  main/account/wslAccountState.ts defaultPlace): a WSL-share task's place. */
  wslDefaultPlace?: (distro: string | null) => WslPlace | undefined;
  /** Whether a task pane with no shell of its own starts WSL (the Settings
   *  default shell, mirrored to main) and the distro it asks for (default:
   *  main/pty/defaultShellMirror.ts, defaultWslDistro.ts). A prediction:
   *  the pane's create checks the shell it really got. */
  taskPaneShell?: () => { wsl: boolean; distro: string | null };
  /** The WSL homes' sign-in and readings (default: main/account/wslAccountState.ts). */
  wslState?: Pick<WslAccountState, 'get' | 'reading'>;
  /** Learn where a distro starts, and which homes run a live claude, from
   *  the daemon's sessions after a restart (default: wslAccountState.ts
   *  learnFromLiveSessions). */
  learnWslStartPlaces?: (sessions: unknown[]) => void;
  /** Whether the daemon's sessions are still to be read for that (default:
   *  wslAccountState.ts liveSessionsPending). */
  wslStartPlacesPending?: () => boolean;
  /** The usage key a workspace's Claude launches run on, an account id or
   *  'default' (default: its bound Claude account), and the open workers on
   *  a key (default: fanoutAccountPool.ts openWorkersOn): a pool fallback
   *  onto the caller's account counts toward the per-account worker limit. */
  callerAccountKey?: (workspaceId: string) => string;
  openWorkersOn?: (key: string) => number;
  /** The connections' OAuth service, for signed-in connections (default:
   *  main/connectors/workerGateway.ts workerGatewayOAuth). */
  gatewayOAuth?: () => GatewayOAuth | null;
  /** Whether a worker can run in the command sandbox (default: the bot
   *  command sandbox probe on the claude on PATH). */
  gatewaySandbox?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Whether the bot's live conversation has taken in outside text
   *  (default: conversationMarks.ts; no conversation counts as yes). */
  conversationTainted?: (botId: string) => boolean;
  /** Whether the bot's live conversation holds data from a signed-in task
   *  (default: conversationMarks.ts; no conversation counts as yes). */
  conversationSignedIn?: (botId: string) => boolean;
  /** A signed-in connection's tool list from the service, with its token
   *  (default: checkConnector.ts). */
  gatewayListTools?: (c: Connector, headers: Record<string, string>) => Promise<ConnectorCheckResult>;
  /** The wmux data folder a bot's research scratch folders go under
   *  (default: getWmuxDir()). Injected in tests. */
  wmuxDir?: () => string;
  /** A fan-out to another PC (`pc`): the daemon and ledger it uses (default:
   *  remoteFanoutDepsOf(getDaemonClient)). Injected in tests. */
  remoteFanout?: () => RemoteFanoutDeps | null;
  /** The caller pane of a senderPtyId (default: ptyOwnership). Injected in tests. */
  resolveCallerPane?: (senderPtyId: string, workspaceId: string) => Promise<string | null>;
  /** The git top level of the calling pane's directory, or null (default: the
   *  same derivation as a local fan-out's repository). Injected in tests. */
  resolveHomeRepo?: (senderPtyId: string, workspaceId: string) => Promise<string | null>;
  /** Main's git for a bring-back import (default: bundleImport.ts importGit). Injected in tests. */
  bundleGit?: ImportGit;
}

/** How long one fanout_bring_back call waits for its ask to move on before it answers `asking`. */
const BRING_BACK_WAIT_MS = 15_000;


/**
 * What fan-out needs from the factory for a bot caller: its profile (the repo
 * it acts on, its budget), its running wake (fan-out keys are derived from
 * it), its open workers and the factory-wide count, and where to record the
 * workers it started.
 */
export interface FanOutBotPort {
  profile(botId: string): BotProfile | null;
  /** The wake the bot is running now, or null between turns. */
  currentWakeId(botId: string): string | null;
  /** The room thread of that running wake, or null (main's wake state, read
   *  with the wake id: the tasks the wake starts report in this thread unless
   *  the bot names another or they check out a PR). */
  currentWakeThread(botId: string): ThreadId | null;
  /** The handoff that running wake delivers (a dispatch the bot was given,
   *  or the one its task wake answers), or null. Its tasks record it, so
   *  their wakes still answer it. */
  currentWakeHandoff?(botId: string): string | null;
  /** The handoff a task the bot starts now belongs to, or null for none
   *  (HandoffRouter.taskHandoff): the wake's own unless the task's subject
   *  (a named thread, a checked-out PR) is another one's. Absent: the wake's. */
  taskHandoff?(bot: { workspaceId: string; botId: string }, subject: { threadId?: ThreadId; pr?: { number: number; threadId: ThreadId } }, wakeHandoffId: string | undefined): string | null;
  /** Whether that running wake carried outside text (factory/wakeTaint.ts);
   *  true when it cannot be told. Its tasks' dispatch carries the mark. */
  currentWakeTainted(botId: string): boolean;
  /** The reason kind of the wake the bot is running now, or null; a held
   *  fan-out's wake names the one that asked for it (when it was kept).
   *  Absent: not known. */
  currentWakeKind?(botId: string): HeldWakeKind | null;
  /** When what the bot's running wake answers was said: the time it was
   *  queued, a held request's the time it was first asked for. Null: no such
   *  wake. */
  currentWakeAskedAt?(botId: string): number | null;
  /** The routine run whose own conversation the bot's turn is, or null: what
   *  it starts reports back into such a one (LedgerDispatch.routineRun). */
  currentRoutineRun?(botId: string): RoutineRun | null;
  /** Why wake `wakeId` of such a run starts `n` more tasks not at all, or null. */
  routineRunRefusal?(botId: string, run: RoutineRun, wakeId: string, n: number): string | null;
  /** Whether wake `wakeId` is guest-sourced or of unknown provenance
   *  (factory/wakeTaint.ts guestOfWake). Such a wake starts no workers. */
  wakeGuestSourced(botId: string, wakeId: string): boolean;
  /** Open fan-out tasks started by this bot, and by any bot, the bot
   *  fan-outs still being started included (`botStarting`: this bot's).
   *  `live`: every live fan-out task across wmux, the owner's included, as
   *  the wmux-wide live cap counts them; absent when not known. */
  openWorkers(botId: string): { bot: number; factory: number; botStarting?: number; live?: number };
  /** Brings what openWorkers counts up to date (which workers' panes still
   *  run an agent). Awaited before the caps are checked. Never rejects. */
  refreshLiveness?(): Promise<void>;
  usage(botId: string): BotUsage;
  workersStarted(botId: string, taskIds: readonly string[]): void;
  /** The bot's worker hours for today are used: a budget limit. */
  budgetExhausted(bot: BotBinding, reason: 'worker_hours_day'): void;
  /** Every worker slot the fan-out needs is in use (not a budget limit):
   *  report it, and hold `request` so the bot is woken with it when a slot
   *  frees (factory/heldFanouts.ts). Returns whether it was held. */
  workersFull(bot: BotBinding, full: WorkerSlotsFull, request?: HeldFanoutRequest): boolean;
  /** The usage reserve holds the account its workers run on: hold `request`
   *  so the bot is woken with it once the reserve lifts (heldFanouts.ts).
   *  Returns whether it was held. */
  heldByUsageReserve?(bot: BotBinding, request: HeldFanoutRequest): boolean;
  /** Whether this fan-out key was accepted before (durable across restarts). */
  fanoutKeySeen(key: string): boolean;
  recordFanoutKey(key: string, request?: string): void;
  /** The tasks of an accepted key that started, once its start settled. */
  fanoutSettled?(key: string, taskIds: readonly string[]): void;
  /** Why this very fan-out does not start again in a message sent again
   *  (factory/earlierRuns.ts), or null. */
  fanoutBefore?(botId: string, request: string): string | null;
  /** Why a bot's fan-out may not launch now (the factory is off, the bot
   *  was disabled, removed or parked, or its wake was interrupted), or null.
   *  Asked at the call, after approval, and before each deferred task. */
  launchRefusal(botId: string, wakeId: string): string | null;
  /** What became of an accepted fan-out's tasks once its start settled:
   *  main tells the bot once per task (a `bot.notice` and a wake), and posts
   *  a card in the bot's thread for a task that could not start
   *  (factory/botNotices.ts noticeWorkerStarts). Absent: nobody is told. */
  workerStartOutcome?(botId: string, outcome: BotWorkerStartOutcome): void;
  /** Why `count` new tasks may not start for the bot's work item `n`, or
   *  null. Synchronous: asked in the tick that books the fan-out, and right
   *  before each launch. */
  workItemRefusal?(botId: string, n: number, count: number): string | null;
  /** Link a started task to that item; why it was not linked, or null. */
  linkWorkItem?(botId: string, n: number, taskId: string): Promise<string | null>;
}

/** What a fan-out the owner is asked about may carry: its key and caller,
 *  what its card shows (heldFanoutArgs), and the bot's own work item, which
 *  changes nothing its workers read or do. */
const KEY_ASK_PARAMS: ReadonlySet<string> = new Set(['idempotencyKey', 'senderPtyId', 'titles', 'prompt', 'taskPrompts', 'preset', 'files', 'checkout', 'secretNames', 'connectors', 'threadId', 'workItem', 'doneMeans']);

/** A fan-out held for a worker slot: the bot's arguments, and where its
 *  wake runs. */
export interface HeldFanoutRequest {
  args: HeldFanoutArgs;
  threadId?: ThreadId;
  tainted: boolean;
  /** The asking wake's guest provenance: a guest-sourced wake never gets
   *  this far, so false. */
  guest: boolean;
  handoffId?: string;
  /** A signed-in request's asking wake kind (factory/heldFanouts.ts). */
  wakeKind?: HeldWakeKind;
  /** The asking wake. */
  askedBy?: string;
  /** When what it answers was said (factory/heldFanouts.ts). */
  askedAt?: number;
}

/** The fanout_start arguments a bot sent, as its tool names them (the RPC
 *  params, already validated). Pure. */
export function heldFanoutArgs(params: Record<string, unknown>): HeldFanoutArgs {
  const checkout = params['checkout'] as { sha?: unknown; fetchRef?: unknown } | undefined;
  return {
    titles: Array.isArray(params['titles']) ? (params['titles'] as unknown[]).filter((t): t is string => typeof t === 'string') : [],
    ...(typeof params['prompt'] === 'string' ? { prompt: params['prompt'] } : {}),
    ...(Array.isArray(params['taskPrompts']) ? { task_prompts: params['taskPrompts'] as string[] } : {}),
    ...(typeof params['preset'] === 'string' ? { preset: params['preset'] } : {}),
    ...(Array.isArray(params['files']) ? { files: params['files'] as string[][] } : {}),
    ...(checkout && typeof checkout.sha === 'string'
      ? { checkout: { sha: checkout.sha, ...(typeof checkout.fetchRef === 'string' ? { fetch_ref: checkout.fetchRef } : {}) } }
      : {}),
    ...(Array.isArray(params['secretNames']) ? { secret_names: params['secretNames'] as string[] } : {}),
    ...(Array.isArray(params['connectors']) ? { connectors: params['connectors'] as string[] } : {}),
    ...(typeof params['threadId'] === 'string' ? { thread_id: params['threadId'] } : {}),
    ...(typeof params['workItem'] === 'number' ? { work_item: params['workItem'] } : {}),
    ...(Array.isArray(params['doneMeans']) ? { done_means: params['doneMeans'] as string[] } : {}),
  };
}

/** What a slot refusal tells the bot: whose slots are full, and that the
 *  request waits for one (or, not held, to start it again later). Pure. */
export function workersFullText(full: WorkerSlotsFull, held: boolean, heldNote = ''): string {
  const whose = full.scope === 'factory'
    ? `the factory's bot worker slots are all in use (${full.running} of ${full.limit}, every bot's workers counted)`
    : full.scope === 'wmux'
      ? `all ${full.limit} tasks that can run at once across wmux are in use (${full.running} of ${full.limit}, the owner's own tasks included)`
      : `all of this bot's worker slots are in use (${full.running} of ${full.limit})${heldNote}`;
  return `${whose}. This is not a budget limit: ${held
    ? 'wmux holds this fan-out and wakes you with its arguments when a slot frees, to start it then'
    : 'start it again once one of the running workers ends'}.`;
}

/** What a fan-out of a bot with no worker slots is told. */
export const WORKERS_OFF_TEXT =
  'this bot may not start workers: its worker limit is 0, so nothing was started, pushed or opened as a pull request. Tell the owner the work needs workers: they can allow them in your settings and then ask you again.';

/** What an accepted bot fan-out answers: the workers are not up yet. */
export const BOT_FANOUT_STARTING_NOTE =
  'Accepted: the workers are starting, not started. Say they are starting, not that they started: a worker that could not start wakes you, and one that started reports through its task.';

export { countOpenBotWorkers, verdictedTaskIds };

/** Fan-outs a bot may start inside one wake. */
export const BOT_FANOUTS_PER_WAKE_MAX = 16;

/** What fills a bot's own worker budget, for its refusal: a worker waiting
 *  for an agent slot has not started, and the bot must not say it runs. Pure. */
export function workersHeldNote(open: number, booked: number, waiting: number): string {
  const parts: string[] = [];
  if (open > 0) parts.push(`${open} of your workers ${open === 1 ? 'is' : 'are'} open`);
  const starting = Math.max(0, booked - waiting);
  if (starting > 0) parts.push(`${starting} ${starting === 1 ? 'is' : 'are'} starting`);
  if (waiting > 0) parts.push(`${waiting} ${waiting === 1 ? 'is' : 'are'} waiting for an agent slot, not started`);
  return parts.length > 0 ? `: ${parts.join(', ')}` : '';
}

/** Why a bot's fan-out may not launch now, or null. Pure. With the factory
 *  off no bot launches a worker, whatever its profile or wake say. */
export function botLaunchRefusal(
  factoryEnabled: boolean,
  profile: Pick<BotProfile, 'enabled' | 'parked'> | null,
  wakeState: WakeItem['state'] | null,
): string | null {
  if (!factoryEnabled) return 'the agent factory is off';
  if (!profile || !profile.enabled) return 'the bot was removed or disabled';
  if (profile.parked) return `the bot is parked (${profile.parked.reason})`;
  if (wakeState === 'interrupted' || wakeState === 'dropped' || wakeState === 'parked' || wakeState === null) {
    return `the wake that asked for it is ${wakeState ?? 'gone'}`;
  }
  return null;
}

/** Why a fan-out the owner's approval step stopped did not start, in plain
 *  words. Pure. */
/** Whether a worker launching `agent` (undefined: the default launch, claude)
 *  spends usage the reserve covers: the agent registry row says so. */
function spendsUsageReserve(agent: string | undefined): boolean {
  return agentRow(agent ?? FANOUT_WIRE_AGENT_CMD)?.usageReserve === true;
}

export function fanoutDenialText(reason: FanOutDenyReason): string {
  switch (reason) {
    case 'declined': return 'the owner declined it';
    case 'timeout': return 'nobody approved it in time';
    case 'repo-moved': return 'the repository moved while it waited for approval';
    case 'audit-unavailable': return 'wmux could not record the launch';
    case 'usage-reserve': return 'the usage reserve held its account';
    case 'custom-agent': return 'a role runs a custom agent that is not allowed to start';
    default: return 'wmux could not ask for approval';
  }
}

function defaultBotPort(): FanOutBotPort | null {
  const store = getBotStore();
  const runtime = getBotRuntime();
  const receipts = getBotFanoutReceipts();
  if (!store || !runtime || !receipts) return null;
  return {
    fanoutKeySeen: (key) => receipts.has(key),
    recordFanoutKey: (key, request) => receipts.add(key, request),
    fanoutSettled: (key, taskIds) => receipts.settled(key, taskIds),
    fanoutBefore: sameFanoutBefore,
    // Asked again right before each launch: a wake whose record no longer
    // says it is clean (gone, or unknown) launches nothing more.
    launchRefusal: (botId, wakeId) => (isWakeStoppedByOwner(wakeId)
      ? 'the owner stopped this bot'
      : guestOfWake(wakeId) !== false ? GUEST_TURN_STARTS_NO_WORKERS
      : botLaunchRefusal(getFactorySettings().enabled, store.get(botId), runtime.wakeState(wakeId))),
    profile: (botId) => store.get(botId),
    currentWakeId: (botId) => runtime.currentTurn(botId)?.wakeId ?? null,
    currentWakeThread: (botId) => runtime.currentTurn(botId)?.threadId ?? null,
    currentWakeTainted: (botId) => runningWakeTainted(botId),
    currentWakeKind: (botId) => {
      const item = currentWakeItem(botId);
      if (!item || item.id !== runtime.currentTurn(botId)?.wakeId) return null;
      return item.reason.kind === 'held_fanout' ? item.reason.wakeKind ?? null : item.reason.kind;
    },
    currentWakeAskedAt: (botId) => {
      const item = currentWakeItem(botId);
      if (!item || item.id !== runtime.currentTurn(botId)?.wakeId) return null;
      return wakeAskedAt(item);
    },
    currentRoutineRun: (botId) => runtime.currentRoutineRun(botId),
    routineRunRefusal: (botId, run, wakeId, n) => routineRunRefusal(botId, run, wakeId, n, openBotWorkers(botId).botStarting ?? 0),
    wakeGuestSourced: (_botId, wakeId) => guestOfWake(wakeId) !== false,
    // The same wake as the turn's: a wake that ended between the two reads has no handoff.
    currentWakeHandoff: (botId) => {
      const wake = runningWake(resolveRoomPorts(), botId);
      return wake && wake.wakeId === runtime.currentTurn(botId)?.wakeId ? wake.handoffId ?? null : null;
    },
    taskHandoff: (bot, subject, wakeHandoffId) => {
      const router = getHandoffRouter();
      return router ? router.taskHandoff(bot, subject, wakeHandoffId) : wakeHandoffId ?? null;
    },
    refreshLiveness: refreshSlotLiveness,
    // Open bot tasks whose worker still runs, plus resumed workers whose task
    // row has ended.
    openWorkers: openBotWorkers,
    usage: (botId) => store.usageOf(botId),
    workersStarted: (botId, taskIds) => {
      const now = Date.now();
      store.mutateUsage(botId, (u) => {
        for (const id of taskIds) recordWorkerStart(u, id, now);
      });
    },
    budgetExhausted: (bot, reason) => {
      emitBotHook({ type: 'bot.budget_exhausted', botId: bot.botId, workspaceId: bot.workspaceId, reason, at: Date.now() });
    },
    heldByUsageReserve: (bot, request) => {
      try {
        // Without its arguments it could not be started as asked: refused, not held.
        return getHeldFanouts()?.hold({ botId: bot.botId, workspaceId: bot.workspaceId, ...request, requireArgs: true }) != null;
      } catch (err) {
        console.warn(`[factory] a fan-out of bot ${bot.botId} could not be held for the usage reserve: ${String(err)}`);
        return false;
      }
    },
    workersFull: (bot, full, request) => {
      let held = false;
      try {
        held = !!request && getHeldFanouts()?.hold({ botId: bot.botId, workspaceId: bot.workspaceId, ...request }) != null;
      } catch (err) {
        console.warn(`[factory] a fan-out of bot ${bot.botId} could not be held: ${String(err)}`);
      }
      emitBotHook({ type: 'bot.workers_full', botId: bot.botId, workspaceId: bot.workspaceId, ...full, held, at: Date.now() });
      return held;
    },
    workerStartOutcome: (botId, outcome) => {
      noticeWorkerStarts({ factLog: getFactLog, wakes: getWakeQueue }, botId, outcome);
    },
    workItemRefusal: (botId, n, count) => taskItemRefusal(getBotWorkItemStore()?.read(botId) ?? null, n, count),
    linkWorkItem: async (botId, n, taskId) => {
      const items = getBotWorkItemStore();
      return items ? linkStartedTask(items, botId, n, taskId) : 'work items are not running';
    },
  };
}

/** `checkout` from the wire, validated: a 40-hex sha, and a fetchRef only
 *  the review head ref of the bot's repository host — `pull/<n>/head` on
 *  GitHub (or no known host), `merge-requests/<n>/head` on GitLab. */
export function parseCheckout(raw: unknown, repoKey?: string): { sha: string; detached: true; fetchRef?: string } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'checkout must be {sha, fetchRef?}' };
  const r = raw as Record<string, unknown>;
  if (typeof r['sha'] !== 'string' || !/^[0-9a-f]{40}$/.test(r['sha'])) return { error: 'checkout.sha must be a 40-hex commit id' };
  const gitlab = botReviewHost(repoKey) === 'gitlab';
  const headRef = gitlab ? /^merge-requests\/[1-9][0-9]{0,8}\/head$/ : /^pull\/[1-9][0-9]{0,8}\/head$/;
  if (r['fetchRef'] !== undefined && (typeof r['fetchRef'] !== 'string' || !headRef.test(r['fetchRef']))) {
    return { error: gitlab ? 'checkout.fetchRef must be merge-requests/<number>/head on this GitLab repository' : 'checkout.fetchRef must be pull/<number>/head' };
  }
  return { sha: r['sha'], detached: true, ...(typeof r['fetchRef'] === 'string' ? { fetchRef: r['fetchRef'] } : {}) };
}

/**
 * The per-task agent selection: `preset` (operator data), `agents` (caller,
 * closed vocabulary), or neither. Each is a list aligned with the parsed titles.
 */
type AgentSelection =
  | { kind: 'none' }
  | { kind: 'preset'; preset: FanoutPreset; agents: FanoutAgentChoice[] }
  | { kind: 'agents'; agents: FanoutAgentChoice[]; warnings: string[] };

function resolveAgentSelection(
  params: Record<string, unknown>,
  titleCount: number,
  presets: () => FanoutPreset[],
): AgentSelection | { error: string } {
  // An empty array is "not given": a caller that always sends `roles: []`
  // alongside a preset has asked for nothing that conflicts with it.
  const has = (k: string): boolean =>
    params[k] !== undefined && params[k] !== null && !(Array.isArray(params[k]) && (params[k] as unknown[]).length === 0);
  const given = ['roles', 'preset', 'agents'].filter(has);
  if (given.length > 1) {
    return { error: `${given.join(' and ')} cannot be combined — pass one of roles, preset or agents` };
  }
  if (has('preset')) {
    const name = typeof params['preset'] === 'string' ? params['preset'].trim() : '';
    const list = presets();
    const names = list.map((p) => p.name);
    const available = names.length > 0 ? names.join(', ') : '(none — add one in Settings → Roles & fan-out → Fan-out presets)';
    if (!name) return { error: `preset must be a preset name; available presets: ${available}` };
    const preset = list.find((p) => fanoutPresetKey(p.name) === fanoutPresetKey(name));
    if (!preset) return { error: `unknown preset "${name.slice(0, 64)}"; available presets: ${available}` };
    // Task k runs on row k. More tasks than rows is a caller that miscounted,
    // and cycling the rows would put tasks on agents nobody chose for them.
    if (titleCount > preset.items.length) {
      return {
        error: `preset "${preset.name}" has ${preset.items.length} agent row(s) but ${titleCount} titles were given — pass at most ${preset.items.length}`,
      };
    }
    return { kind: 'preset', preset, agents: preset.items.slice(0, titleCount) };
  }
  if (has('agents')) {
    const raw = params['agents'];
    if (!Array.isArray(raw)) return { error: 'agents must be an array of { agent, model?, effort? }' };
    if (raw.length !== titleCount) {
      return { error: `agents has ${raw.length} entries but there are ${titleCount} titles — one agent per title` };
    }
    const agents: FanoutAgentChoice[] = [];
    const warnings: string[] = [];
    for (const [k, entry] of raw.entries()) {
      // No `unattended` from the wire: an approval-free non-claude worker is
      // an operator decision, made in a preset.
      const v = validateFanoutAgentChoice(entry, { allowEffort: true });
      if (!v.ok) return { error: `agents[${k}]: ${v.error}` };
      // An effort the agent cannot take is dropped, not refused: the task
      // still runs, and the preview no longer names a flag the line lacks.
      const ignored = fanoutEffortIgnored(v.choice);
      if (ignored) {
        warnings.push(`agents[${k}]: ${ignored}`);
        delete v.choice.effort;
      }
      agents.push(v.choice);
    }
    return { kind: 'agents', agents, warnings };
  }
  return { kind: 'none' };
}

/**
 * Register `task.fanout.start`. `service` MUST be the same instance the
 * renderer IPC handler uses — see worktask/createFanOutService.ts.
 */
export function registerFanOutRpc(
  router: RpcRouter,
  service: FanOutService,
  getWindow: GetWindow,
  deps: FanOutRpcDeps = {},
): void {
  const guardsOf = (): FanOutGuards => deps.guards ?? getFanOutGuards();
  const daemonRpc: DaemonRpc = async (method, params) => {
    const dc = deps.getDaemonClient?.();
    if (!dc?.isConnected) throw new Error('daemon not connected');
    return dc.rpc(method, params);
  };
  // Gate bookkeeping lives in this closure rather than at module scope: it is
  // per-router state, and a fresh map per registration keeps tests isolated.
  //
  // TWO maps, not one, and that split is the whole point. A single LRU evicted
  // its oldest entry regardless of phase, so a `started` or `denied` key could
  // fall out of BOTH this map and FanOutService's result LRU — after which
  // `statusOf` said `unknown`, the poll fell through as a NEW request, and the
  // caller got a fresh approval prompt and a full re-execution of tasks that
  // had already spawned. Terminal states therefore live in a separate map that
  // holds no result body (a phase and at most a reason), so retaining far more
  // of them costs almost nothing.
  const pending = new Map<string, GateState>();
  const terminal = new Map<string, Tombstone>();

  /** Insertion-ordered LRU over the AWAITING keys only. */
  const claim = (key: string): void => {
    pending.delete(key);
    pending.set(key, { phase: 'awaiting' });
    while (pending.size > WORKTASK_IDEMPOTENCY_CAP) {
      const oldest = pending.keys().next();
      if (oldest.done) break;
      pending.delete(oldest.value);
    }
  };

  /**
   * Move a key to its terminal state. Body-free tombstones, capped an order of
   * magnitude above the result LRU: with keys bounded at
   * FANOUT_IDEMPOTENCY_KEY_MAX_BYTES this is a couple of MB at worst, and a
   * session would have to terminate FANOUT_TOMBSTONE_CAP fan-outs (up to
   * FANOUT_MAX_TASKS worktrees each) before the oldest one could return to
   * `unknown`. Residual, deliberately not solved here: tombstones are
   * per-process, so a poll that survives an app restart still reads `unknown`
   * — restart-safety needs durable state the service side does not have
   * either, and is a separate change.
   */
  const settle = (key: string, state: Tombstone): void => {
    pending.delete(key);
    terminal.delete(key);
    terminal.set(key, state);
    while (terminal.size > FANOUT_TOMBSTONE_CAP) {
      const oldest = terminal.keys().next();
      if (oldest.done) break;
      terminal.delete(oldest.value);
    }
  };

  /**
   * fanout_bring_back: the work of a task another PC ran for this one is
   * imported into the home repository its row recorded at fanout_start, on
   * `wmux/returned/<spawnId>`. Only the workspace that owns the row may ask;
   * a fan-out task may not. Nothing the other PC sent is shown: the answer is
   * fixed words, a commit sha and a branch name.
   */
  const bringBack = async (params: Record<string, unknown>, ctx?: RpcContext) => {
    if (ctx?.origin !== 'local') return deny('NOT_AUTHORIZED', 'task.fanout.bringBack is local-origin only');
    if (ctx?.commanderWorkspace || ctx?.bot) return deny('NOT_AUTHORIZED', 'only an agent in a pane brings back work from another PC');
    const senderPtyId = typeof params['senderPtyId'] === 'string' ? params['senderPtyId'].trim() : '';
    const callerWorkspaceId = await resolveCallerWorkspace(getWindow, senderPtyId);
    if (!callerWorkspaceId || callerWorkspaceId === HUMAN_WORKSPACE_ID) {
      return deny('NOT_AUTHORIZED', 'task.fanout.bringBack requires a verifiable caller (no resolvable senderPtyId)');
    }
    try {
      if (guardsOf().fanoutOwnerOf(callerWorkspaceId) !== null) {
        return deny('NOT_AUTHORIZED', 'a fan-out task cannot bring back work from another PC; its owner can');
      }
    } catch (err) {
      return deny('FAILED_PRECONDITION', `task.fanout.bringBack could not read the fan-out lineage store (${(err as Error).message})`);
    }
    const spawnId = params['spawnId'];
    if (!isSpawnId(spawnId)) return deny('INVALID_ARGUMENT', 'spawn_id is the sp-<uuid> a task on another PC was started with (its row\'s remote.spawnId)');
    const remote = (deps.remoteFanout ?? (() => remoteFanoutDepsOf(() => deps.getDaemonClient?.() ?? null)))();
    const dc = deps.getDaemonClient?.();
    if (!remote || !dc?.isConnected) return deny('UNAVAILABLE', 'the background service is not connected');
    // The row's owner only, as for its other changes: another workspace learns nothing of it.
    const row = remote.ledger.list().find((e) => e.remote?.spawnId === spawnId && e.ownerWorkspaceId === callerWorkspaceId);
    if (!row?.remote) return deny('NOT_FOUND', `no task on another PC with spawn id ${spawnId} belongs to this workspace`);
    const { hostId, homeRepo } = row.remote;
    // Fixed words and the short form of the host id: the PC's name is chosen by that PC.
    const from = `the other PC (host ${hostId.replace(/[^0-9a-fA-F-]/g, '').slice(0, 8)})`;
    // One call per spawn at a time, from the cancel through the release: a second call waits, so it never imports a
    // staged file the first one released (it asks anew instead).
    return bringBackLock(`${hostId}:${spawnId}`, async () => {
      const refused = (reason: BundleBringBackRefusal, kind?: HomeRepoConfigKind) => ({ ok: true as const, state: 'refused' as const, reason, text: `Not brought back from ${from}: ${bringBackRefusalText(reason, kind)}.` });
      // A cancel needs no home repository: it frees the ask even when that repository is gone.
      if (params['cancel'] === true) {
        const released = await dc.rpc(A2A_BUNDLE_ASK_RPC.release, { hostId, spawnId }).then(() => true, () => false);
        if (!released) return deny('UNAVAILABLE', 'the background service did not take the cancel');
        return { ok: true as const, state: 'cancelled' as const, text: `The bring-back from ${from} was cancelled.` };
      }
      if (!homeRepo) return refused('no-home-repo');
      const git = deps.bundleGit ?? importGit;
      const home = await openHomeRepo(homeRepo, git);
      if (!home.ok) return refused(home.reason, home.reason === 'home-repo-config' ? home.kind : undefined);
      const asked = (await dc.rpc(A2A_BUNDLE_ASK_RPC.bringBack, { hostId, spawnId, origin: home.origin, waitMs: BRING_BACK_WAIT_MS }, { timeoutMs: BRING_BACK_WAIT_MS + 15_000 })) as
        { ok?: unknown; state?: unknown; reason?: unknown; file?: unknown; manifest?: unknown; ref?: unknown } | null;
      if (asked?.ok !== true) return deny('UNAVAILABLE', 'the background service did not take the bring-back');
      if (asked.state === 'refused') return refused(isBundleBringBackRefusal(asked.reason) ? asked.reason : 'unavailable');
      if (asked.state !== 'staged' || typeof asked.file !== 'string' || typeof asked.ref !== 'string' || !asked.manifest) {
        return { ok: true as const, state: 'asking' as const, text: `Bringing the work back from ${from}: call fanout_bring_back again in a minute.` };
      }
      const imported = await importBundle({
        top: home.top, gitDir: home.gitDir, commonDir: home.commonDir, spawnId, file: asked.file, manifest: asked.manifest as A2aBundleManifestV1, ref: asked.ref,
        noHooksDir: path.join((deps.wmuxDir ?? getWmuxDir)(), 'factory', 'no-hooks'),
      }, git);
      // Imported or refused, the staged file is done with; a refusal is final for this bundle. Imported: the box
      // is told the commit is here now (its prune may then count that work as kept).
      await dc.rpc(A2A_BUNDLE_ASK_RPC.release, { hostId, spawnId, ...(imported.ok ? { imported: imported.sha } : {}) }).catch(() => undefined);
      if (!imported.ok) {
        console.warn(`[fanout.rpc] bring-back ${spawnId} from ${hostId}: not imported (${imported.reason})`);
        return refused(imported.reason, imported.reason === 'home-repo-config' ? imported.kind : undefined);
      }
      // One audit line per import.
      console.info(`[fanout.rpc] bring-back ${spawnId} from ${hostId}: ${imported.noop ? 'already at' : 'imported'} ${imported.sha} on ${imported.branch} in ${home.top}`);
      const notes = imported.warnings.map((w) => ` Note: ${BUNDLE_IMPORT_WARNING_TEXT[w]}.`).join('')
        + (home.linked ? ' Note: the home repository is a linked worktree, so the branch is in the repository it shares.' : '');
      return {
        ok: true as const,
        state: 'imported' as const,
        branch: imported.branch,
        sha: imported.sha,
        ...(imported.warnings.length > 0 ? { warnings: imported.warnings } : {}),
        text: `${imported.noop ? 'Already brought back' : 'Brought back'} from ${from}: branch ${imported.branch} at ${imported.sha} in the home repository. Nothing was checked out: the commits are inert until checked out, not after, so review them first.${notes}`,
      };
    });
  };
  /** Bring-backs in flight, by `hostId:spawnId`: each waits for the one before it. */
  const bringBackTails = new Map<string, Promise<unknown>>();
  const bringBackLock = <T>(k: string, fn: () => Promise<T>): Promise<T> => {
    const before = bringBackTails.get(k) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    bringBackTails.set(k, tail);
    void tail.then(() => { if (bringBackTails.get(k) === tail) bringBackTails.delete(k); });
    return run;
  };

  const start = async (params: Record<string, unknown>, ctx?: RpcContext, workflow?: WorkflowDispatchBinding) => {
    // ── R4: origin allowlist, fail-closed ────────────────────────────────
    // local + nothing else. `origin` is a REQUIRED RpcContext field, so a
    // future remote transport cannot silently inherit fan-out by forgetting to
    // classify itself. Same lane as the a2a execute spawn.
    if (ctx?.origin !== 'local') {
      return deny('NOT_AUTHORIZED', 'task.fanout.start is local-origin only (remote callers cannot spawn tasks)');
    }

    const callerKey = typeof params['idempotencyKey'] === 'string' ? params['idempotencyKey'].trim() : '';
    if (!callerKey) {
      return deny(
        'INVALID_ARGUMENT',
        'task.fanout.start requires an idempotencyKey — it is also the handle you poll this fan-out with',
      );
    }
    // Bounded before it is retained anywhere (gate maps, detached closures,
    // daemon log). Checked in BYTES because that is what it costs.
    if (Buffer.byteLength(callerKey, 'utf8') > FANOUT_IDEMPOTENCY_KEY_MAX_BYTES) {
      return deny(
        'INVALID_ARGUMENT',
        `idempotencyKey exceeds ${FANOUT_IDEMPOTENCY_KEY_MAX_BYTES} bytes — it is a handle, not a payload`,
      );
    }

    // ── R2: caller identity, server-resolved ─────────────────────────────
    // Resolved BEFORE the poll branch on purpose: the poll answer carries the
    // full FanOutResult (task ids, branches, worktree paths), so it has to be
    // scoped to the workspace that started the fan-out. Keys are caller-chosen
    // strings; without the scoping below, guessing "fanout-1" would read a
    // neighbouring workspace's result.
    //
    // Two ways to be verifiable, and BOTH are server-side facts:
    //   - a pane agent proves itself with a PID-map-walked senderPtyId, which
    //     the renderer resolves to the workspace that owns that pty right now;
    //   - an orchestrator brain proves itself with its commander token, which
    //     RpcRouter validated before this handler ran and turned into
    //     ctx.commanderWorkspace. The brain is a subprocess with no pane
    //     ancestry, so it has no ptyId to offer and the walk above would refuse
    //     it forever — which is why it could not fan out at all until now.
    // A validated commander binding OUTRANKS a stated senderPtyId: the token is
    // the stronger claim, and honouring the pty field for a commander would let
    // a brain aim a fan-out at a workspace it is not bound to.
    const commanderWorkspaceId = ctx?.commanderWorkspace ?? '';
    // A factory bot is a commander token bound to one bot: RpcRouter put the
    // binding on ctx, and its workspace is the commander workspace.
    const bot: BotBinding | null = ctx?.bot && ctx.bot.workspaceId === commanderWorkspaceId ? ctx.bot : null;
    if (ctx?.bot && !bot) {
      return deny('NOT_AUTHORIZED', 'task.fanout.start: the bot binding does not match its workspace');
    }
    const senderPtyId = commanderWorkspaceId
      ? ''
      : typeof params['senderPtyId'] === 'string'
        ? params['senderPtyId'].trim()
        : '';
    const callerWorkspaceId =
      commanderWorkspaceId || (await resolveCallerWorkspace(getWindow, senderPtyId));
    if (!callerWorkspaceId) {
      return deny(
        'NOT_AUTHORIZED',
        'task.fanout.start requires a verifiable caller (no resolvable senderPtyId)',
      );
    }
    // Defence in depth: ws-human owns no panes, so no senderPtyId can resolve
    // into it — but the reserved human workspace must never own agent-created
    // tasks, and this stays symmetric with a2a.channel.rpc.ts's guards.
    if (callerWorkspaceId === HUMAN_WORKSPACE_ID) {
      return deny(
        'NOT_AUTHORIZED',
        `'${HUMAN_WORKSPACE_ID}' is the reserved human workspace and cannot fan out from the pipe`,
      );
    }
    // ── Depth: a fan-out task fans out only as deep as the owner allows ──
    // The caller's workspace carries the lineage stamp FanOutService wrote
    // before its agent launched (or the one a workspace it created inherited),
    // or the ledger knows it as a task workspace. Both reads ignore the ledger
    // STATUS: a worker that marks itself `failed` is still a worker. A store
    // that cannot be read refuses — "maybe a task" is not "not a task". Only
    // the comparison reads the depth setting (default 1: a task cannot fan out).
    // The refusal is returned only for a NEW fan-out, after the poll and
    // cancelPending branches below: a task that started one while a deeper
    // setting allowed it still reads its results and stops its waiting tasks
    // after the setting is lowered.
    // A task's stamp may record its level and the limit in force for its
    // tree (#3021): the depth is the larger of that level and the walk, and
    // the limit the smaller of that record and the current one, so raising
    // the setting does not deepen a running tree.
    let depthRefusal: ReturnType<typeof deny> | null = null;
    /** A task whose depth allows this call (only above depth 1): its tree's
     *  root and its own stored write scope. */
    let nested: { root: string; files: string[] } | null = null;
    try {
      const verdict = fanoutDepthVerdict(guardsOf(), callerWorkspaceId, (deps.fanoutDepth ?? effectiveFanoutDepth)());
      if (verdict.kind === 'nested') nested = { root: verdict.root, files: verdict.files };
      if (verdict.kind === 'refused') {
        const { owner: fanoutOwner, depth, allowed: allowedDepth } = verdict;
        depthRefusal = deny(
          'NOT_AUTHORIZED',
          (allowedDepth === 1
            ? `task.fanout.start refused: workspace ${callerWorkspaceId} is a fan-out task of ${fanoutOwner}, and fan-out is one level deep — `
            : `task.fanout.start refused: workspace ${callerWorkspaceId} is a fan-out task ${depth} levels deep (owner ${fanoutOwner}), and fan-out may go ${allowedDepth} levels deep (Settings › Roles & fan-out) — `) +
            'record your result with ledger_update and let the owner fan out instead',
        );
      }
    } catch (err) {
      depthRefusal = deny(
        'FAILED_PRECONDITION',
        `task.fanout.start could not read the fan-out lineage store, so it cannot rule out that the caller is itself a fan-out task (${(err as Error).message})`,
      );
    }
    /** Per-workspace key space (see above). The GUI mints uuid keys of its own,
     *  so a wire caller also cannot collide with an in-flight GUI fan-out.
     *
     *  The brain gets its own sub-space inside that workspace. Keys are
     *  caller-chosen strings and a brain and a pane agent in one workspace now
     *  both reach this handler, so a brain polling an obvious key like
     *  "fanout-1" would otherwise read a pane agent's result — task ids,
     *  branches, worktree paths — and see its own start silently answered as a
     *  poll. Pane callers keep the exact key space they had. */
    const key = bot
      ? `${callerWorkspaceId}::bot::${bot.botId}::${callerKey}`
      : commanderWorkspaceId
        ? `${callerWorkspaceId}::commander::${callerKey}`
        : `${callerWorkspaceId}::${callerKey}`;

    // ── Another PC (`pc`): missions here, agents there ──────────────────
    // Its own path: no worktree, workspace or pane here, so none of the
    // checks below apply. Every call re-sends the same keys, so a repeat is
    // the poll (answered from the ledger rows, nothing asked twice).
    if (params['pc'] !== undefined) {
      if (bot || commanderWorkspaceId) {
        return deny('NOT_AUTHORIZED', 'tasks on another PC reply to a pane, so only an agent in a pane can start them');
      }
      if (depthRefusal) return depthRefusal;
      // Tasks on another PC are started from a workspace nobody started; a
      // fan-out task's own tasks stay on this PC, in its tree (#3021).
      if (nested) return deny('NOT_AUTHORIZED', 'a fan-out task cannot start tasks on another PC: start them from the workspace at the top of its tree');
      const pc = typeof params['pc'] === 'string' ? params['pc'].trim() : '';
      const root = typeof params['root'] === 'string' ? params['root'].trim() : '';
      const sub = typeof params['sub'] === 'string' ? params['sub'].trim() : '';
      if (!pc || !root) return deny('INVALID_ARGUMENT', 'a fan-out to another PC needs pc and root (the folder id that PC offers)');
      const refusal = remoteFanoutRefusal(params);
      if (refusal) return deny('INVALID_ARGUMENT', refusal);
      const sharedPrompt = typeof params['prompt'] === 'string' ? params['prompt'].trim() : '';
      const parsed = parseTasks(params, sharedPrompt);
      if ('error' in parsed) return deny('INVALID_ARGUMENT', parsed.error);
      const prompts = parsed.taskPrompts.map((own) => [sharedPrompt, own].filter((p) => p.length > 0).join('\n\n'));
      const empty = prompts.findIndex((p) => p.length === 0);
      if (empty >= 0) return deny('INVALID_ARGUMENT', `task ${empty + 1} has no prompt; a task on another PC starts on its prompt`);
      const paneId = await (deps.resolveCallerPane ?? ((pty, ws) => resolvePaneForPty(getWindow, pty, ws).catch(() => null)))(senderPtyId, callerWorkspaceId);
      if (!paneId) return deny('NOT_AUTHORIZED', 'the calling pane could not be resolved; tasks on another PC reply to it');
      const remote = (deps.remoteFanout ?? (() => remoteFanoutDepsOf(() => deps.getDaemonClient?.() ?? null)))();
      if (!remote) return deny('UNAVAILABLE', 'the background service is not connected');
      // A new key (not a poll of one already started): the owner's approval
      // switch, the hourly cap and the audit record apply as to any fan-out.
      // A key is known from its rows (they keep the request's digest and
      // outlast the hour) or, when no row was written, from its hourly stamp.
      const guards = guardsOf();
      const stamped = guards.remoteStamped(key);
      const digests = remoteKeyRows(remote.ledger, key).flatMap((e) => (e.remote?.requestDigest ? [e.remote.requestDigest] : []));
      // A repeat is a poll of the same request: one that differs (another
      // count, title, prompt, PC or folder) would start tasks that were never
      // approved, stamped or audited.
      const digest = crypto.createHash('sha256').update(JSON.stringify([pc, root, sub, parsed.titles, prompts])).digest('hex');
      if ((stamped !== null && stamped.digest !== digest) || digests.some((d) => d !== digest)) {
        return deny('INVALID_ARGUMENT', `this key started a different request on another PC (${stamped?.count ?? digests.length} task(s)); send the same request to poll it, or use a new key`);
      }
      const poll = stamped !== null || digests.length > 0;
      // Where bring-back will import the work: the repository of the calling pane, as main resolves it now. Optional:
      // a pane outside any repository still starts tasks on another PC, and bring-back then says there is no home repo.
      // Resolved only while some task of this key has no row yet: a poll of written rows does not use it.
      const homeRepo = remoteKeyRows(remote.ledger, key).length >= parsed.titles.length ? null : await (deps.resolveHomeRepo ?? (async (pty, ws) => {
        const r = await deriveCallerRepoRoot(getWindow, ws, pty, { requireRepo: true, platform: deps.platform, daemonRpc });
        if (!('root' in r)) return null;
        // Kept as its native real path (a Windows short name expanded), as bring-back compares it.
        try {
          return fs.realpathSync.native(r.root);
        } catch {
          return r.root;
        }
      }))(senderPtyId, callerWorkspaceId).catch(() => null);
      if (!poll) {
        if ((deps.requireApproval ?? loadFanoutRequireApproval)()) {
          return deny('FAILED_PRECONDITION', 'tasks on another PC do not start while fan-out approval is on (Settings › Roles & fan-out): they have no approval prompt yet');
        }
        const room = guards.stampRemote(key, parsed.titles.length, digest);
        if (!room.ok) return deny('RESOURCE_EXHAUSTED', room.message);
        try {
          guards.appendAudit({
            at: Date.now(),
            idempotencyKey: callerKey,
            ownerWorkspaceId: callerWorkspaceId,
            callerIdentity: 'pty',
            ...(senderPtyId ? { callerPtyId: senderPtyId } : {}),
            // Not a path here: the other PC and its folder id.
            repoPath: `${pc}:${root}${sub ? `/${sub}` : ''}`,
            titles: parsed.titles,
            roles: parsed.roles,
            roleCommands: [],
            promptSha256: prompts.map((p) => promptDigest(p)),
            approvedBy: 'auto',
            workerPermissionMode: 'set by the other PC',
            agents: parsed.titles.map(() => REMOTE_FANOUT_AGENT),
          });
        } catch (err) {
          guards.refundStart(key, parsed.titles.length);
          console.warn(`[fanout.rpc] remote fan-out ${key} denied (audit-unavailable): ${String(err)}`);
          return deny('NOT_AUTHORIZED', `fan-out was not approved: ${DENY_MESSAGE['audit-unavailable']}`);
        }
      }
      const started = await startRemoteFanout({
        idempotencyKey: callerKey, scopedKey: key, ownerWorkspaceId: callerWorkspaceId, paneId, ptyId: senderPtyId, pc, root,
        ...(sub ? { sub } : {}),
        ...(homeRepo ? { homeRepo } : {}),
        titles: parsed.titles,
        prompts: prompts.map((p) => `${p}\n\n${REMOTE_TASK_FOOTER}`),
        digest,
      }, remote);
      if ('error' in started) {
        // Refused before anything was sent. A mistake in the call (an unknown
        // PC, a bad folder id) gives back the hour it stamped; a passing
        // failure keeps it, so the same key again is a poll, not a second charge.
        if (!poll && !started.retry) guards.refundStart(key, parsed.titles.length);
        return deny('FAILED_PRECONDITION', started.error);
      }
      return {
        ok: true as const,
        status: 'completed' as const,
        idempotencyKey: callerKey,
        ownerWorkspaceId: callerWorkspaceId,
        result: { remote: { pc: started.pc, hostId: started.hostId }, tasks: started.tasks },
      };
    }

    // A bot's caps below count its live workers: read their panes as they are
    // now, not as the previous check saw them (#2255). The live cap counts
    // open task workspaces less the dormant ones: read those fresh too (#2387).
    // A second layer: a task already seen gone is dormant from its durable
    // fact without a read (agentGoneFacts.ts, #2393); the read adds the ones
    // that ended since.
    // Here, ahead of the synchronous stretch from the poll branch to the
    // booking. A key already known is answered from bookkeeping and never
    // waits, and a new one waits at most LIVENESS_WAIT_MS (both reads at
    // once), well inside the caller's own deadline.
    const keyKnown = params['cancelPending'] === true
      || service.statusOf(key).state !== 'unknown'
      || pending.has(key)
      || terminal.has(key);
    // A bot's verify worker is told the gate its repository declares on its
    // base (botFanoutPresets.ts VERIFY_PROMPT): read here too, for the same
    // reason. Not read in time: the prompt says wmux could not tell.
    let verifyGate: BaseGate | undefined;
    const readVerifyGate = async (): Promise<void> => {
      if (typeof params['preset'] !== 'string' || fanoutPresetKey(params['preset']) !== fanoutPresetKey(VERIFY_PRESET)) return;
      const repoPath = bot ? (deps.bot ?? defaultBotPort)()?.profile(bot.botId)?.repo?.repoPath : undefined;
      if (repoPath) verifyGate = await (deps.botBaseGate ?? repoBaseGate)(repoPath);
    };
    // The fan-out account pool (null when off, or not read in time: the
    // reserve then checks the caller's account, as without a pool). Read
    // again before each launch.
    const readPool = deps.preparePool ?? preparePool;
    let pool: PreparedPool | null = null;
    const POOL_FRESH_MS = 10_000;
    let poolReadAt = 0;
    let poolRead: Promise<void> | null = null;
    let poolReadSeq = 0;
    let poolSettled = true;
    const refreshPool = (): Promise<void> => {
      // A read still under way is joined, and a fresh one reused.
      if (poolRead && (!poolSettled || Date.now() - poolReadAt < POOL_FRESH_MS)) return poolRead;
      poolReadAt = Date.now();
      poolSettled = false;
      const seq = ++poolReadSeq;
      poolRead = readPool(callerWorkspaceId).then(
        (p) => { if (seq === poolReadSeq) pool = p; },
        // A failed read is not a fresh one: the next call asks again (the
        // pool keeps what the last good read found, or none).
        () => { if (seq === poolReadSeq) poolReadAt = 0; },
      ).finally(() => { if (seq === poolReadSeq) poolSettled = true; });
      return poolRead;
    };
    // Where a task pane will run, predicted from main's mirrors before it
    // exists, read again at each use (a setting pushed after boot counts): a
    // WSL default shell starts every task pane WSL on its Windows worktree,
    // in the chosen distro as whoever a plain pane there starts as.
    const wslDefaultPlace = deps.wslDefaultPlace ?? ((d: string | null) => getWslAccountState().defaultPlace(d));
    const paneShellNow = (): { wsl: boolean; distro: string | null } => (deps.taskPaneShell ?? (() => defaultTaskPaneShell(deps.platform ?? process.platform)))();
    // Task panes that start WSL, in a distro whose start place this run has
    // not seen yet (after a restart; the unnamed default's is never kept): a
    // plain pane that survived by reattach says where it starts. Read with
    // the pool, before the reserve gate and the claim, so nothing is awaited
    // between them.
    // Read whatever the default shell says now: it may be pushed after this
    // fan-out began, and the pick reads it again.
    const learnStartPlaces = async (): Promise<void> => {
      if (!(deps.wslStartPlacesPending ?? (() => getWslAccountState().liveSessionsPending()))()) return;
      try {
        const sessions = await daemonRpc('daemon.listSessions', {});
        if (Array.isArray(sessions)) (deps.learnWslStartPlaces ?? ((s: unknown[]) => getWslAccountState().learnFromLiveSessions(s as Array<Record<string, unknown>>, poolClaudeAccounts())))(sessions);
      } catch { /* not known: such a task runs on the caller's account */ }
    };
    let learning: Promise<void> | null = null;
    let learned = false;
    if (!keyKnown && !depthRefusal) {
      learning = learnStartPlaces().finally(() => { learned = true; });
      try {
        await Promise.all([
          withinMs(refreshPool(), LIVENESS_WAIT_MS),
          withinMs(learning, LIVENESS_WAIT_MS),
          bot ? withinMs((deps.bot ?? defaultBotPort)()?.refreshLiveness?.(), LIVENESS_WAIT_MS) : undefined,
          refreshDormantTaskWorkspaces(LIVENESS_WAIT_MS),
          bot ? withinMs(readVerifyGate(), LIVENESS_WAIT_MS) : undefined,
        ]);
      } catch {
        /* the caps count what is known */
      }
      // A slow daemon (a reattach burst) may still be answering: when task
      // panes start WSL and no usable home is known at their place yet (the
      // place itself, or a home whose pane survived the restart), wait for it
      // once more, so the reserve check below does not decide without it.
      const shell = paneShellNow();
      const place = shell.wsl ? wslDefaultPlace(shell.distro) : undefined;
      const usableHome = !!place && !!pool && poolCandidates(pool, { place, ...(deps.wslState ? { wslState: deps.wslState } : {}) }).some((c) => c.verdict.usable);
      if (learning && !learned && shell.wsl && !usableHome) {
        await withinMs(learning, START_PLACE_WAIT_MS);
      }
    }

    // ── Poll branch ──────────────────────────────────────────────────────
    // A repeat of a key we already know answers from bookkeeping and starts
    // nothing. This is the whole poll protocol.
    //
    // Everything from here to the `claim(key)` below is SYNCHRONOUS on purpose.
    // The gate used to be set after two renderer round-trips and a git call, so
    // two concurrent calls on one key both observed no gate and both raised an
    // approval prompt — two visually identical dialogs carrying different
    // payloads. Reading the gate and claiming it in one tick makes the second
    // caller a poll instead.
    // The owner's way to stop tasks that are still waiting on dependencies.
    // The key is already scoped to the calling workspace, so only the fan-out's
    // owner can reach its waiting tasks.
    if (params['cancelPending'] === true) {
      const dropped = service.cancelDependents(key, 'cancelled by the fan-out owner');
      if (dropped === null) {
        return deny('NOT_FOUND', 'no task of this fan-out is waiting on its dependencies');
      }
      return { ok: true as const, status: 'pending_cancelled' as const, idempotencyKey: callerKey, dropped };
    }
    const known = service.statusOf(key);
    if (workflow && (known.state !== 'unknown' || pending.has(key) || terminal.has(key))) {
      return deny('FAILED_PRECONDITION', 'this fan-out key already names a dispatch; use a fresh current-wake ordinal for a workflow step');
    }
    if (known.state === 'running') {
      return { ok: true as const, status: 'running' as const, idempotencyKey: callerKey };
    }
    if (known.state === 'done') {
      return {
        ok: true as const,
        status: 'completed' as const,
        idempotencyKey: callerKey,
        result: known.result,
        // Lifted to the envelope so the MCP tool prints each as a WARNING line.
        ...(known.result.warnings?.length ? { warnings: known.result.warnings } : {}),
      };
    }
    if (pending.get(key)?.phase === 'awaiting') {
      return { ok: true as const, status: 'awaiting_approval' as const, idempotencyKey: callerKey };
    }
    const gate = terminal.get(key);
    if (gate?.phase === 'denied' && gate.reason === 'usage-reserve' && gate.untilMs !== undefined) {
      // Refused at its launch, after the approval: the same answer as before it.
      return {
        ok: false as const,
        status: 'denied' as const,
        idempotencyKey: callerKey,
        reason: gate.reason,
        error: { code: 'RESOURCE_EXHAUSTED', message: usageReserveRefusalText(gate.untilMs, Date.now(), gate.held === true) },
      };
    }
    if (gate?.phase === 'denied') {
      return {
        ok: false as const,
        status: 'denied' as const,
        idempotencyKey: callerKey,
        reason: gate.reason,
        error: { code: 'NOT_AUTHORIZED', message: `fan-out was not approved: ${DENY_MESSAGE[gate.reason]}` },
      };
    }
    if (gate?.phase === 'started') {
      // Started, and the service's result LRU has since evicted the key. The
      // one thing we must NOT do is treat this as a new request.
      return {
        ok: false as const,
        status: 'expired' as const,
        idempotencyKey: callerKey,
        error: {
          code: 'NOT_FOUND',
          message: 'this fan-out already ran and its result is no longer retained; list your missions instead',
        },
      };
    }
    // Past every answer for a key already known: from here on this call books
    // a new fan-out, which the depth setting may refuse (see above).
    if (depthRefusal) return depthRefusal;

    // ── A bot starts a fan-out only inside a running wake ────────────────
    // and only under the key that wake owns (R8): a retried or replayed turn
    // re-sends the same keys and polls what it started, never a second copy.
    let botPort: FanOutBotPort | null = null;
    let botProfile: BotProfile | null = null;
    let botWakeId = '';
    // The thread its tasks' wakes and cards go to: the one the bot names,
    // else the PR its tasks check out, else the asking wake's.
    let botWakeThread: ThreadId | undefined;
    // Whether that wake, or the conversation it runs in, carried outside
    // text: its tasks are marked tainted.
    let botWakeTainted = false;
    // The same without what its own connections add: whether the asking wake
    // or its conversation had read outside text.
    let botReadOutside = false;
    // The owner's yes to the keys this fan-out carries (factory/keyPermits.ts).
    let keyPermit: string | null = null;
    // The wake's own mark, without its conversation's (a signed-in task's
    // check reads the two apart, gatewayShapeRefusal).
    let botWakeOwnTainted = false;
    // The reason kind of that wake (a held fan-out's: the asking one's).
    let botWakeKind: HeldWakeKind | null = null;
    let botAskedAt: number | null = null;
    let botRoutineRun: RoutineRun | undefined;
    // The handoff that wake delivers: its tasks' wakes answer it.
    let botWakeHandoff: string | undefined;
    // Where the bot was talking when it asked (general included): how its
    // workers' start went is told there.
    let botNoticeThread: ThreadId = GENERAL_THREAD;
    // The thread the bot named for its tasks, if any.
    let botNamedThread: ThreadId | undefined;
    if (bot) {
      try {
        botPort = (deps.bot ?? defaultBotPort)();
      } catch {
        botPort = null;
      }
      botProfile = botPort?.profile(bot.botId) ?? null;
      if (!botPort || !botProfile || !botProfile.enabled) {
        return deny('FAILED_PRECONDITION', 'task.fanout.start: this bot is not running in the factory');
      }
      if (workflow && workflow.repoKey !== botProfile.repo?.repoKey) return deny('FAILED_PRECONDITION', 'the workflow repository no longer matches this bot');
      // Accepted before this process started (the in-memory poll above did
      // not know it): it ran, and must never run twice.
      if (botPort.fanoutKeySeen(key)) {
        return {
          ok: false as const,
          status: 'expired' as const,
          idempotencyKey: callerKey,
          error: { code: 'NOT_FOUND', message: 'this fan-out already ran and its result is no longer retained; check your tasks instead' },
        };
      }
      const wakeId = botPort.currentWakeId(bot.botId);
      if (!wakeId) return deny('FAILED_PRECONDITION', 'task.fanout.start: a bot fans out only during a wake');
      const refusal = botPort.launchRefusal(bot.botId, wakeId);
      if (refusal) return deny('FAILED_PRECONDITION', `task.fanout.start: ${refusal}`);
      // Workers run unattended (botFanoutPresets.ts): a turn an external
      // guest's message started (or one derived from it, or one whose
      // provenance is not known) starts none.
      if (botPort.wakeGuestSourced(bot.botId, wakeId)) {
        return deny('FAILED_PRECONDITION', `task.fanout.start: ${GUEST_TURN_STARTS_NO_WORKERS}`);
      }
      // A look around only reads (RpcRouter already refuses this method in
      // one): it starts no workers, whatever reaches here.
      if (lookGate(bot.botId)) return deny('FAILED_PRECONDITION', `task.fanout.start: ${LOOK_TURN_SURFACE_REFUSAL}`);
      botWakeId = wakeId;
      // Read in the same tick as the wake id, before any await: the wake can
      // end while the worktrees are being made.
      const wakeThread = botPort.currentWakeThread(bot.botId);
      botWakeThread = taskOriginThread(wakeThread);
      botNoticeThread = parseThreadId(wakeThread) ?? GENERAL_THREAD;
      // The bot may name its workers' subject instead (a wake about one PR
      // starting the next queued one), as freely as it names a post's thread.
      if (params['threadId'] !== undefined) {
        const named = parseThreadId(params['threadId']);
        if (named === null) return deny('INVALID_ARGUMENT', 'threadId is not a thread id');
        const refused = botThreadRefusal(resolveRoomPorts(), bot, named);
        if (refused) return deny('INVALID_ARGUMENT', `threadId: ${refused}`);
        botNamedThread = named;
      }
      // A researcher's tasks read outside text whatever woke it. Text an
      // earlier wake brought into the conversation is still in it.
      botWakeOwnTainted = botPort.currentWakeTainted(bot.botId) !== false || botTemplate(botProfile) === 'researcher' || workflow?.tainted === true;
      botWakeTainted = botWakeOwnTainted || (deps.conversationTainted ?? conversationTainted)(bot.botId) !== false;
      botReadOutside = botWakeTainted;
      botWakeKind = botPort.currentWakeKind?.(bot.botId) ?? null;
      botAskedAt = botPort.currentWakeAskedAt?.(bot.botId) ?? null;
      botWakeHandoff = botPort.currentWakeHandoff?.(bot.botId) ?? undefined;
      botRoutineRun = botPort.currentRoutineRun?.(bot.botId) ?? undefined;
      const ordinal = /^wake:.+:([1-9][0-9]*)$/.exec(callerKey)?.[1];
      if (!ordinal || Number(ordinal) > BOT_FANOUTS_PER_WAKE_MAX || callerKey !== botFanoutIdempotencyKey(wakeId, Number(ordinal))) {
        return deny(
          'INVALID_ARGUMENT',
          `a bot's fan-out key is "${botFanoutIdempotencyKey(wakeId, 1)}", then ":2" and so on (at most ${BOT_FANOUTS_PER_WAKE_MAX} per wake)`,
        );
      }
    }
    let checkout: { sha: string; detached: true; fetchRef?: string } | undefined;
    if (params['checkout'] !== undefined) {
      if (!bot) return deny('INVALID_ARGUMENT', 'task.fanout.start accepts checkout only from a factory bot');
      const c = parseCheckout(params['checkout'], botProfile?.repo?.repoKey);
      if ('error' in c) return deny('INVALID_ARGUMENT', c.error);
      checkout = c;
    }
    if (params['threadId'] !== undefined && !bot) return deny('INVALID_ARGUMENT', 'task.fanout.start accepts threadId only from a factory bot');
    if (bot) {
      // The PR a task checks out is its subject, unless the wake is a
      // conversation (a handoff's, a 1:1, a group chat) the flow stays in.
      const inConversation = /^(handoff|dm|group):/.test(botWakeThread ?? '');
      const checkoutPr = /^(?:pull|merge-requests)\/([1-9][0-9]*)\/head$/.exec(checkout?.fetchRef ?? '')?.[1];
      const pr = inConversation ? undefined : checkoutPr;
      const repoKey = botProfile?.repo?.repoKey;
      const prThread = pr && repoKey ? parseThreadId(prThreadId(repoKey, Number(pr))) ?? undefined : undefined;
      // The handoff the tasks answer: the wake's, unless their subject is
      // another one's (the reviewer's wake about PR #Y starting the queued
      // worker for #X binds it to #X's dispatch, else to none).
      // General names no subject (every card of the room is there).
      const subjectThread = taskOriginThread(botNamedThread ?? prThread);
      const namedPr = Number(/^pr:.+#([1-9][0-9]*)$/.exec(subjectThread ?? '')?.[1]);
      const subjectPr = checkoutPr ? Number(checkoutPr) : repoKey && namedPr && subjectThread === prThreadId(repoKey, namedPr) ? namedPr : undefined;
      const subjectPrThread = subjectPr && repoKey ? parseThreadId(prThreadId(repoKey, subjectPr)) : null;
      if (botPort?.taskHandoff) {
        botWakeHandoff = botPort.taskHandoff(
          { workspaceId: bot.workspaceId, botId: bot.botId },
          {
            ...(subjectThread ? { threadId: subjectThread } : {}),
            ...(subjectPr && subjectPrThread ? { pr: { number: subjectPr, threadId: subjectPrThread } } : {}),
          },
          botWakeHandoff,
        ) ?? undefined;
      }
      // General names no subject: such tasks keep a thread of their own, as
      // from a wake in General.
      botWakeThread = taskOriginThread(botNamedThread ?? prThread ?? botWakeThread);
    }
    // The bot's work item these tasks are for. Optional: a turn from outside
    // text cannot add an item, and still starts work. Items are per bot, so
    // the number is looked up among the calling bot's own.
    let workItem: number | undefined;
    if (params['workItem'] !== undefined) {
      if (!bot) return deny('INVALID_ARGUMENT', 'task.fanout.start accepts workItem only from a factory bot');
      const n = params['workItem'];
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) return deny('INVALID_ARGUMENT', 'workItem is the number of one of your work items');
      workItem = n;
    }
    // A bot's named secrets for its workers (factory/secretGrants.ts): names
    // only, each stored now; the values reach each worker's process alone.
    let secretNames: string[] | undefined;
    if (params['secretNames'] !== undefined) {
      if (!bot) return deny('INVALID_ARGUMENT', 'task.fanout.start accepts secretNames only from a factory bot');
      const names = parseSecretNames(params['secretNames']);
      if (!names) return deny('INVALID_ARGUMENT', `secretNames must be 1-${BOT_SECRET_LIMITS.NAMES_PER_FANOUT} distinct credential-shaped env names (for example NPM_TOKEN)`);
      // A connection's key reaches a worker only through its connection.
      const owned = names.filter((n) => isConnectionKey(n));
      if (owned.length > 0) return deny('INVALID_ARGUMENT', `not a key you can hand to a worker: ${owned.join(', ')}`);
      // A key the owner is asked about first: asked once the request is whole (below).
      const refusal = secretNamesRefusal({ botId: bot.botId, names, allowed: () => true });
      if (refusal) return deny('INVALID_ARGUMENT', refusal.message);
      secretNames = names;
    }
    // A bot's connections for its workers (shared/botConnector.ts): names it
    // picks from its own set, resolved now from main's library. The records
    // resolved here are what each worker launches with, whatever the library
    // says later; their keys go to each worker with the task's other secrets.
    let connectors: Connector[] | undefined;
    // Its signed-in connections, and whether the asking wake had taken in
    // outside text before them (such a wake gets none).
    let gatewayConnectors: Connector[] = [];
    let gatewayWakeTainted = true;
    if (params['connectors'] !== undefined) {
      if (!bot) return deny('INVALID_ARGUMENT', 'task.fanout.start accepts connectors only from a factory bot');
      const raw = params['connectors'];
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > CONNECTOR_LIMITS.PER_FANOUT
        || !raw.every((n) => typeof n === 'string' && CONNECTOR_NAME_RE.test(n)) || new Set(raw).size !== raw.length) {
        return deny('INVALID_ARGUMENT', `connectors must be 1-${CONNECTOR_LIMITS.PER_FANOUT} distinct connection names from your wake prompt`);
      }
      if ((deps.workerPlatform ?? process.platform) === 'win32') {
        return deny('FAILED_PRECONDITION', 'connections do not reach workers on Windows yet; start the task without connectors');
      }
      const lib = (deps.connectors ?? getConnectorStore)();
      if (!lib) return deny('FAILED_PRECONDITION', 'connections are not running');
      const mine = lib.forBot(bot.botId);
      const unknown = (raw as string[]).filter((n) => !mine.some((c) => c.name === n));
      if (unknown.length > 0) return deny('INVALID_ARGUMENT', `not one of your connections: ${unknown.join(', ')} (your wake prompt lists them)`);
      connectors = (raw as string[]).map((n) => mine.find((c) => c.name === n)!);
      // The ones signed in (an OAuth record): through main's gateway only
      // (main/connectors/workerGateway.ts), each with a bearer in the task's
      // env. The wake's own taint is read before this task's connections mark it.
      const split = gatewayConnectorsOf(connectors, (deps.gatewayOAuth ?? workerGatewayOAuth)());
      if ('refusal' in split) return deny('FAILED_PRECONDITION', split.refusal);
      gatewayConnectors = split.gateway;
      gatewayWakeTainted = botWakeOwnTainted;
      const keys = [...new Set(connectors.flatMap((c) => c.secrets.map((s) => s.secret)))];
      if (keys.length + (secretNames?.length ?? 0) + gatewayConnectors.length > BOT_SECRET_LIMITS.NAMES_PER_FANOUT) {
        return deny('INVALID_ARGUMENT', `a task carries at most ${BOT_SECRET_LIMITS.NAMES_PER_FANOUT} keys, its connections' (and one per signed-in connection) included`);
      }
      if (keys.length > 0) {
        const refusal = secretNamesRefusal({ botId: bot.botId, names: [], connectionNames: keys, allowed: () => true });
        if (refusal) return deny('FAILED_PRECONDITION', refusal.message);
      }
      // Its tools return outside text: the task counts as started from it.
      botWakeTainted = true;
      // What its worker reads with the owner's sign-in is the bot's alone:
      // the task's thread, where main writes its result card and wakes the
      // bot with it (taskThreadOf), is the bot's own 1:1, whatever thread
      // asked or was named.
      if (gatewayConnectors.length > 0) botWakeThread = dmThreadId(bot.botId);
    }
    // A conversation that holds data from a signed-in task starts no other
    // task (a code or research worker can carry it out); a signed-in one is
    // refused from it below (gatewayShapeRefusal: a tainted conversation).
    if (bot && gatewayConnectors.length === 0 && (deps.conversationSignedIn ?? conversationSignedIn)(bot.botId) !== false) {
      return deny('FAILED_PRECONDITION', signedInRefusal('start another task', bot.botId));
    }

    // ── Fields the renderer may state but a wire caller may not ──────────
    // Rejected loudly rather than dropped: a caller that believes it chose the
    // repository, the agent command or its own member coordinate, and was
    // silently overruled, is a caller acting on a false picture.
    if (params['repoPath'] !== undefined) {
      return deny(
        'INVALID_ARGUMENT',
        "task.fanout.start does not accept repoPath — the repository is derived from the calling workspace's own working directory",
      );
    }
    if (params['agentCmd'] !== undefined) {
      return deny(
        'INVALID_ARGUMENT',
        'task.fanout.start does not accept agentCmd — pick the CLI with `agents` ([{agent, model?, effort?}]) or an operator `preset`',
      );
    }
    if (params['memberId'] !== undefined) {
      return deny(
        'INVALID_ARGUMENT',
        'task.fanout.start does not accept memberId — your mission-channel coordinate is your resolved workspace',
      );
    }
    // Same class as the three above, and it used to be the one that was merely
    // overwritten in silence — which left a caller believing its tasks were
    // owned by the workspace it named. The stated principle applies to it too.
    if (params['verifiedWorkspaceId'] !== undefined) {
      return deny(
        'INVALID_ARGUMENT',
        'task.fanout.start does not accept verifiedWorkspaceId — your workspace is resolved from your verified terminal',
      );
    }

    // ── R5/R6: caps ──────────────────────────────────────────────────────
    // Before the claim below, so a malformed request never occupies a key.
    const sharedPrompt = typeof params['prompt'] === 'string' ? params['prompt'].trim() : '';
    if (Buffer.byteLength(sharedPrompt, 'utf8') > FANOUT_PROMPT_MAX_BYTES) {
      return deny('INVALID_ARGUMENT', `prompt exceeds ${FANOUT_PROMPT_MAX_BYTES} bytes`);
    }
    // With preset/agents every title must be non-empty: parseTasks drops empty
    // titles, and agents[k] / preset row k are aligned with the titles AS SENT,
    // so a dropped title would silently shift every later task onto its
    // neighbour's agent. Refused rather than guessed.
    if (
      (params['preset'] !== undefined || params['agents'] !== undefined) &&
      Array.isArray(params['titles']) &&
      (params['titles'] as unknown[]).some((t) => typeof t !== 'string' || t.trim().length === 0)
    ) {
      return deny(
        'INVALID_ARGUMENT',
        'with preset or agents every title must be a non-empty string — task k runs on agent k, so an empty title would shift the others',
      );
    }
    // Same reason for files / dependsOn: both are indexed by the titles as sent.
    const hasGraph = params['files'] !== undefined || params['dependsOn'] !== undefined;
    if (
      hasGraph &&
      Array.isArray(params['titles']) &&
      (params['titles'] as unknown[]).some((t) => typeof t !== 'string' || t.trim().length === 0)
    ) {
      return deny(
        'INVALID_ARGUMENT',
        'with files or dependsOn every title must be a non-empty string — they are indexed by title, so an empty title would shift the others',
      );
    }
    const parsed = parseTasks(params, sharedPrompt);
    if ('error' in parsed) return deny('INVALID_ARGUMENT', parsed.error);
    const graph = validateFanoutTaskGraph(params['files'], params['dependsOn'], parsed.titles.length);
    if ('error' in graph) return deny('INVALID_ARGUMENT', graph.error);
    // A bot task's push is held to its files (worktask/agreedFiles.ts): one
    // main could not read then is refused now.
    const unread = bot ? graph.files.flatMap((files, k) => files.map((f) => ({ k, why: unreadEntry(f) }))).find((u) => u.why) : undefined;
    if (unread) return deny('INVALID_ARGUMENT', `files[${unread.k}]: ${unread.why}`);
    // A task fanning out again gives each child only a part of its own write
    // scope (#3021). Reached only once the depth check allowed the call.
    if (nested) {
      for (const [k, files] of graph.files.entries()) {
        const within = childScopeWithin(nested.files, files);
        if ('error' in within) return deny('INVALID_ARGUMENT', `files[${k}]: ${within.error}`);
      }
    }
    // Titles are counted AFTER parseTasks drops empty ones, so a preset row
    // lines up with the task that actually spawns.
    const selection = resolveAgentSelection(
      params,
      parsed.titles.length,
      bot ? deps.botPresets ?? botFanoutPresetList : deps.presets ?? (() => loadFanoutPresets()),
    );
    if ('error' in selection) return deny('INVALID_ARGUMENT', selection.error);
    // A bot's workers run on the engine its owner picked in its profile
    // (main's record of the bot, never the bot's arguments): the bot names
    // only a preset. Applied before the labels, so the ledger names it.
    const agentChoices = selection.kind === 'none' ? [] : bot ? withBotWorkerAgent(selection.agents, botProfile?.workerAgent) : selection.agents;
    // A preset row may name one of the operator's custom agents: its label
    // shows the unattended flags the operator gave it.
    const customAgents = loadCustomAgents();
    // A row naming one of the operator's custom agents runs only once the
    // person allowed that agent; refused before anything is created (the
    // pane create checks it again).
    for (const c of agentChoices) {
      if (!findCustomAgent(c.agent, customAgents)) continue;
      const verdict = customAgentLaunchCheck(c.agent, { definition: findCustomAgent(c.agent, customAgents) });
      if (!verdict.ok) return deny('FAILED_PRECONDITION', verdict.error);
    }
    const agentLabels = agentChoices.map((c) => describeFanoutAgentChoice(c, customAgents));
    const worktree = !(selection.kind === 'preset' && selection.preset.worktree === false);
    // §13 rule 3: a bot fans out only with the bot presets (every bot holds
    // all of them), always into worktrees; a detached checkout is the verify
    // preset's alone.
    const botPreset = bot ? (selection.kind === 'preset' ? selection.preset.name : 'default') : undefined;
    /** The surface's spelling of the preset: what the ledger row records. */
    let botPresetName: string | undefined;
    /** The preset's worker prompt + the bot's prompt (bot callers only). */
    let botWorkerPrompt: string | undefined;
    /** A bot's code tasks: when each counts as done (factory/doneMeans.ts). */
    let criteria: string[][] | undefined;
    /** Those the bot gave itself. */
    let givenCriteria: string[][] | undefined;
    /** Each task's own prompt as its worker reads it, with those lines. */
    let workerTaskPrompts = parsed.taskPrompts;
    /** A bot's research task: no repository, no worktree (botFanoutPresets.ts). */
    let botResearch = false;
    if (bot && selection.kind !== 'preset') {
      return deny('NOT_AUTHORIZED', `a bot fans out only through a bot preset (${SHARED_SURFACE.fanoutPresets.join(', ')}); roles and agents are refused`);
    }
    if (bot && params['dependsOn'] !== undefined) {
      return deny('INVALID_ARGUMENT', 'a bot fan-out cannot use dependsOn: start the next step from a later wake');
    }
    if (connectors && agentChoices.some((c) => !CONNECTOR_WORKER_AGENTS.has(c.agent))) {
      return deny('FAILED_PRECONDITION', `connections reach ${[...CONNECTOR_WORKER_AGENTS].join(' and ')} workers only; start the task without connectors`);
    }
    if (connectors) {
      const why = agentChoices.flatMap((a) => connectors!.map((c) => CONNECTOR_AGENT_REFUSAL[a.agent]?.(c) ?? null)).find((r) => r !== null);
      if (why) return deny('FAILED_PRECONDITION', `${why}; start the task without that connection`);
    }
    // null: a bot's tool that lists done_means, and the bot gave none.
    const doneMeans = params['doneMeans'];
    if (doneMeans !== undefined && !bot) return deny('INVALID_ARGUMENT', 'task.fanout.start accepts doneMeans only from a factory bot');
    if (bot && botPreset !== undefined) {
      const allowed = SHARED_SURFACE.fanoutPresets;
      botPresetName = allowed.find((p) => fanoutPresetKey(p) === fanoutPresetKey(botPreset));
      if (!botPresetName) {
        return deny('NOT_AUTHORIZED', `a bot may fan out only with ${allowed.map((p) => `preset "${p}"`).join(', ')}`);
      }
      botResearch = botPresetName === RESEARCH_PRESET;
      // Only the research preset runs without a worktree (its own table row).
      if (!worktree && !botResearch) return deny('NOT_AUTHORIZED', 'a bot fans out only into worktrees (worktree:false is refused)');
      if (botResearch) {
        // Research runs on its preset's own engine: another engine's launch
        // guard may need a git worktree (codex's does), and a scratch folder
        // has none.
        const engine = botFanoutPreset(RESEARCH_PRESET)?.agent.agent;
        const other = agentChoices.find((c) => c.agent !== engine);
        if (other) {
          return deny('FAILED_PRECONDITION', `research tasks run on ${engine} workers only, and this bot's workers run on ${other.agent}; pick ${engine} for its workers in the bot's profile to research`);
        }
        // A research worker reads the web: its task is outside text whatever
        // woke the bot.
        botWakeTainted = true;
      }
      // verify: a detached checkout of one commit; every other preset: none.
      const checkoutRefusal = botPresetCheckoutRefusal(botPresetName, checkout);
      if (checkoutRefusal) return deny('INVALID_ARGUMENT', checkoutRefusal);
      // The preset's worker prompt goes ahead of the bot's own, and every
      // task's effective prompt must still fit the cap.
      const composed = composeBotWorkerPrompt(botPresetName, sharedPrompt, checkout, botProfile?.repo?.repoKey, botPresetName === VERIFY_PRESET ? verifyGate : undefined);
      if (doneMeans !== undefined && doneMeans !== null) {
        if (!botFanoutPreset(botPresetName)?.criteria) return deny('INVALID_ARGUMENT', `the ${botPresetName} preset takes no done_means: it is for default, repro and maintain. Send the call without it`);
        const given = parseDoneMeans(doneMeans, parsed.titles.length);
        if ('error' in given) return deny('INVALID_ARGUMENT', given.error);
        criteria = givenCriteria = given.criteria;
        workerTaskPrompts = withDoneMeans(composed, parsed.taskPrompts, criteria);
      }
      const tooLong = workerTaskPrompts.some((own) =>
        Buffer.byteLength(own ? `${composed}\n\n${own}` : composed, 'utf8') > FANOUT_PROMPT_MAX_BYTES);
      if (tooLong) return deny('INVALID_ARGUMENT', `a task prompt with the ${botPresetName} preset's worker prompt${criteria ? ' and its done_means' : ''} exceeds ${FANOUT_PROMPT_MAX_BYTES} bytes`);
      botWorkerPrompt = composed;
      if (checkout && (params['files'] !== undefined || params['dependsOn'] !== undefined)) {
        return deny('INVALID_ARGUMENT', 'checkout cannot be combined with files or dependsOn');
      }
      const both = bot ? routineHoldsBoth(bot.botId, ownRepoFor(botProfile, { repoKey: botProfile?.repo?.repoKey, worktree })) : null;
      if (both) return deny('FAILED_PRECONDITION', both);
      // Every preset that changes code needs the bot's repository; research
      // runs in a scratch folder and needs none.
      if (!botResearch && !botProfile?.repo) {
        return deny('FAILED_PRECONDITION', `this bot has no repository to fan out in (set its repo); a question that needs no code runs with preset "${RESEARCH_PRESET}"`);
      }
    }
    // A task with signed-in connections: macOS and Linux, only signed-in
    // connections, a clean wake and conversation, the research preset, the
    // owner's picked tools (workerGateway.ts).
    const gatewayConversationTainted = gatewayConnectors.length > 0 && !!bot
      && (deps.conversationTainted ?? ((id: string) => conversationMarks(id)?.tainted !== false))(bot.botId);
    const gatewayShape = {
      connectors: gatewayConnectors,
      all: connectors ?? [],
      platform: deps.workerPlatform ?? process.platform,
      preset: botPresetName,
      wakeTainted: gatewayWakeTainted,
      conversationTainted: gatewayConversationTainted,
    };
    const gatewayRefusal = gatewayShapeRefusal(gatewayShape);
    if (gatewayRefusal) {
      // Only when the conversation is all that refuses it.
      if (bot && gatewayShapeRefusal({ ...gatewayShape, conversationTainted: false }) === null) noteMarkRefusal(bot.botId, 'tainted');
      return deny('FAILED_PRECONDITION', gatewayRefusal);
    }

    // A bot's request as a hold keeps it, for a worker slot or the usage
    // reserve. A workflow's durable intent owns its dispatch: a plain held
    // retry cannot carry that internal binding or its verified predecessor
    // SHA. A signed-in request keeps the asking wake's own mark (its
    // connections taint its tasks, not the wake): a held one forced tainted
    // would be refused on its retry. It keeps the asking wake's kind with it.
    const readFolders = (workflow ? workflow.readFolders : bot ? foldersOfWords(bot.botId) : null) ?? undefined;
    const heldRequest: HeldFanoutRequest | undefined = bot && !workflow ? {
      args: heldFanoutArgs(params),
      threadId: botNoticeThread,
      ...(botAskedAt !== null ? { askedAt: botAskedAt } : {}),
      tainted: gatewayConnectors.length > 0 ? gatewayWakeTainted : botWakeTainted,
      guest: false,
      ...(botWakeHandoff ? { handoffId: botWakeHandoff } : {}),
      ...(gatewayConnectors.length > 0 && botWakeKind ? { wakeKind: botWakeKind } : {}),
      askedBy: botWakeId,
      ...(botRoutineRun ? { routineRun: botRoutineRun } : {}),
      ...(readFolders ? { readFolders } : {}),
    } : undefined;
    const requested = bot ? heldFanoutFingerprint(heldFanoutArgs(params)) : undefined;
    const before = bot && requested ? botPort?.fanoutBefore?.(bot.botId, requested) ?? null : null;
    if (before) return deny('FAILED_PRECONDITION', `task.fanout.start: ${before}`);
    // A code task without done_means: asked for when the bot itself starts it
    // with a tool that has it, else the preset's own lines. After the check
    // above, so work that runs already is not asked for again; before the
    // slots, so what is held is whole.
    const presetCriteria = botPresetName && !criteria ? botFanoutPreset(botPresetName)?.criteria : undefined;
    if (bot && botPresetName && presetCriteria) {
      const wake = currentWakeItem(bot.botId);
      const held = wake?.id === botWakeId && wake.reason.kind === 'held_fanout' ? wake.reason : null;
      // A request held without one comes back as it was kept.
      const asKept = !!held && (held.args ? held.fingerprint === requested && !held.args.done_means : !held.doneMeans);
      if (doneMeans === null && !workflow && !asKept) return deny('INVALID_ARGUMENT', `task.fanout.start: ${doneMeansMissing(botPresetName, parsed.titles.length)}`);
      criteria = parsed.titles.map(() => [...presetCriteria]);
      workerTaskPrompts = withDoneMeans(botWorkerPrompt ?? sharedPrompt, parsed.taskPrompts, criteria, true);
    }
    // After the check above: work that runs already is not refused for the
    // links it took itself. Before the slots, so nothing refused is held.
    if (bot && workItem !== undefined) {
      const n = parsed.titles.length;
      const refusal = botPort?.workItemRefusal ? botPort.workItemRefusal(bot.botId, workItem, n) : taskItemRefusal(null, workItem, n);
      if (refusal) {
        // A held request the owner cancelled the item of ends here, its hold
        // gone: the owner gets a card of it too. The bot has this answer.
        const wake = currentWakeItem(bot.botId);
        const held = wake?.id === botWakeId && wake.reason.kind === 'held_fanout' ? wake.reason : null;
        const reason = plainStartFailure(`not launched: ${refusal}`);
        if (held && (held.args?.work_item ?? held.workItem) === workItem && reason.endsWith(OWNER_CANCELLED_ITEM)) {
          botPort?.workerStartOutcome?.(bot.botId, {
            workspaceId: callerWorkspaceId, threadId: botNoticeThread, key: `item:${key}`, tainted: botWakeTainted, told: true,
            tasks: parsed.titles.map((title, index) => ({ index, title, started: false, reason })),
          });
        }
        return deny('FAILED_PRECONDITION', `task.fanout.start: ${refusal}`);
      }
    }
    const runRefusal = bot && botRoutineRun && !workflow ? botPort?.routineRunRefusal?.(bot.botId, botRoutineRun, botWakeId, parsed.titles.length) ?? null : null;
    if (runRefusal) return deny('FAILED_PRECONDITION', `task.fanout.start: ${runRefusal}`);

    // ── Global caps (live + rolling hour), reserved in this same tick ────
    // Over a cap is a refusal, never a queued prompt: with approval off by
    // default there is nobody to drain a queue, and with it on a loop would
    // bury the operator in dialogs.
    // A bot's worker hours are its budget. Its worker slots, and the
    // factory-wide ones, are not: counted over open bot tasks plus bot
    // fan-outs still being started (booked in this same tick, so two
    // concurrent starts cannot both pass), a full one holds the request and
    // the bot is woken with it when a slot frees (factory/heldFanouts.ts).
    // The bot holders (factory/workerHolders.ts) count the fan-outs still
    // being started: each is booked under the live cap below in this tick.
    if (bot && botPort && botProfile) {
      const open = botPort.openWorkers(bot.botId);
      const bookedBot = open.botStarting ?? 0;
      const n = parsed.titles.length;
      const hours = checkWorkerHours(botProfile.budget, botPort.usage(bot.botId), Date.now());
      if (!hours.ok) {
        botPort.budgetExhausted(bot, 'worker_hours_day');
        return deny('RESOURCE_EXHAUSTED', 'this bot\'s worker budget refuses the fan-out (worker_hours_day): its worker hours for today are used');
      }
      // The wmux-wide live cap (the owner's fan-outs count too) is the same
      // wait for a slot: checked here, with the count the reserve below
      // reads in this same tick, so its refusal is held like the others
      // instead of reaching the reserve and being lost.
      const wmuxLimit = guardsOf().liveTaskCap();
      const wmux = open.live !== undefined && wmuxLimit !== null ? { live: open.live, limit: wmuxLimit } : undefined;
      const full = workerSlotsFull(botProfile.budget, open.bot, open.factory, n, WAKE_LIMITS.GLOBAL_CONCURRENT_WORKERS, wmux);
      const most = Math.min(botProfile.budget.maxConcurrentWorkers, WAKE_LIMITS.GLOBAL_CONCURRENT_WORKERS);
      if (botProfile.budget.maxConcurrentWorkers === 0) {
        // No worker slots at all (the first run's bot starts with none): not
        // held, since nothing should start by itself once the owner allows
        // workers. The card tells the owner why nothing started.
        botPort.workersFull(bot, { scope: 'bot', running: open.bot, limit: 0 });
        return deny('RESOURCE_EXHAUSTED', WORKERS_OFF_TEXT);
      }
      if (n > most) {
        // More tasks than the slots could ever hold: reported only when the
        // slots are all in use too (the card would say so).
        if (full && full.running >= full.limit) botPort.workersFull(bot, full);
        return deny('RESOURCE_EXHAUSTED', `this bot runs at most ${most} worker${most === 1 ? '' : 's'} at once: start at most ${most} task${most === 1 ? '' : 's'} per fan-out`);
      }
      // Keys the owner is asked about first (factory/keyAsk.ts): without
      // their yes to exactly this fan-out nothing starts, and they are asked.
      // Before the slots, so that a bot is not woken for a free one only to
      // ask. A workflow carries no keys, and its start could not wait.
      const connectionKeys = (connectors ?? []).flatMap((c) => c.secrets.map((x) => x.secret));
      const askedKeys = keysAskedAbout({ botId: bot.botId, names: secretNames ?? [], connectionNames: connectionKeys });
      const reasons: AskReason[] = [];
      const named = { botId: bot.botId, name: botProfile.name };
      if (askedKeys.length > 0) reasons.push(keyReason({ bot: named, keys: [...new Set(askedKeys)], all: [...(secretNames ?? []), ...connectionKeys], connectors: connectors ?? [], readOutside: botReadOutside }, getSecretStore));
      // What the bot read in the owner's folders could go out in the task's
      // text because outside text said so. A workflow's step has its text from
      // when it was set up, which such a conversation cannot do.
      const both = workflow ? null : conversationHoldsBoth(bot.botId, ownRepoFor(botProfile, { repoKey: botProfile.repo?.repoKey, worktree }));
      if (both) {
        const repoPath = botResearch ? undefined : botProfile.repo?.repoPath;
        const repoIn = repoPath ? botProfile.connected?.find((f) => within(f.path, repoPath))?.path : undefined;
        reasons.push(leaveReason({ bot: named, folders: both.folders, remembered: conversationRemembers(bot.botId), ...(repoIn ? { repoIn } : {}) }));
      }
      const [first, ...more] = reasons;
      if (first) {
        const reason = joinReasons(first, ...more);
        const asks = getKeyAsks();
        if (!asks || !heldRequest) return deny('FAILED_PRECONDITION', `the owner is asked before ${reason.subject}, which is not possible here`);
        // The card shows all of what the bot asked for, so nothing else is taken.
        const unshown = Object.keys(params).filter((p) => !KEY_ASK_PARAMS.has(p));
        if (unshown.length > 0) return deny('INVALID_ARGUMENT', `the owner is asked before ${reason.subject} and sees the whole task, which takes no ${unshown.join(', ')}`);
        const question: KeyAskInput = {
          bot, request: { ...heldRequest, tainted: botReadOutside },
          reason,
          ...(!botResearch && botProfile.repo ? { repo: botProfile.repo.repoKey } : {}),
          connectors: connectors ?? [],
          tasks: parsed.titles.map((title, k) => ({
            title, text: [sharedPrompt, workerTaskPrompts[k]].filter((p) => p.length > 0).join('\n\n'),
            ...(graph.files[k]?.length ? { files: [...graph.files[k]] } : {}),
          })),
        };
        keyPermit = asks.permitFor(question);
        if (!keyPermit) return deny('FAILED_PRECONDITION', asks.ask(question));
      }
      if (full) {
        const held = botPort.workersFull(bot, full, heldRequest);
        const note = full.scope === 'bot'
          ? workersHeldNote(open.bot - bookedBot, bookedBot, getAgentSlots()?.waiting().filter((w) => w.botId === bot.botId).length ?? 0)
          : '';
        return deny('RESOURCE_EXHAUSTED', workersFullText(full, held, note));
      }
    }

    // ── Usage reserve ─────────────────────────────────────────────────────
    // Workers run unattended, so none that spend usage wmux reads (Claude's:
    // the default launch, or an agent whose row says so) start while the
    // account they run on is in the 5h share its owner keeps
    // (main/usage/usageReserve.ts). Checked after the bot's own limits, so a
    // request those refuse is not held here. A bot's request is held and the
    // bot woken with it once the reserve lifts; any other caller is refused
    // with the reset time, to relay or retry. Here only the tasks whose agent
    // is known before the approval: a role's binding comes with the approval,
    // and every task is checked again at its launch (below).
    // With the fan-out account pool on, a Claude worker runs on one of the
    // pool's accounts, not the caller's: the reserve stops the fan-out only
    // when it holds every one of them, and each launch checks the account
    // picked for it. Read again right before each launch (accountPick).
    const holdForAccount = deps.usageReserveHoldForAccount ?? usageReserveHoldForAccount;

    // The tasks run in folders under the wmux data dir (worktrees, output
    // and research folders), Windows ones even for a repository on a WSL
    // share: the whole fan-out is decided on the pool's Windows members, as
    // each task's own pick is. A task whose own folder is a WSL share is
    // left to its pick (accountPick), which runs it on its home there or on
    // the caller's account.
    const reserveHoldOf = (agents: ReadonlyArray<string | undefined>): UsageReserveHold | null => {
      if (!agents.some(spendsUsageReserve)) return null;
      // Task panes that start WSL (the default shell) run on the pool
      // accounts' homes at their place: held when every usable home there
      // is. With no usable home there, or no place known, they run on the
      // caller's account (below).
      const paneShell = paneShellNow();
      if (pool && paneShell.wsl) {
        const place = wslDefaultPlace(paneShell.distro);
        if (place && poolCandidates(pool, { place, holdFor: holdForAccount, ...(deps.wslState ? { wslState: deps.wslState } : {}) }).some((c) => c.verdict.usable)) {
          return poolHeldInPlace(pool, place, { holdFor: holdForAccount, ...(deps.wslState ? { wslState: deps.wslState } : {}) });
        }
      }
      // A pool with no account that can run a worker sends them to the
      // caller's account, checked on its own hold (as with the pool off).
      if (pool && !paneShell.wsl && !poolFallsBackToCaller((deps.pickFromPool ?? pickFromPool)(pool))) return poolAllHeld(pool, holdForAccount);
      return (deps.usageReserveHold ?? usageReserveHoldForWorkspace)(callerWorkspaceId);
    };
    /** Hold a bot's request for the reserve (once), and say why nothing started. */
    let reserveHeld = false;
    const reserveRefusal = (reserve: UsageReserveHold, mayHold: boolean): string => {
      if (!reserveHeld && mayHold) {
        reserveHeld = !!bot && !!heldRequest && botPort?.heldByUsageReserve?.(bot, heldRequest) === true;
        if (reserveHeld) (deps.noteUsageReserveHeld ?? noteUsageReserveHeld)(reserve);
      }
      return usageReserveRefusalText(reserve.untilMs, Date.now(), reserveHeld);
    };
    const knownAgents = agentChoices.length > 0
      ? agentChoices.map((c) => c.agent)
      : parsed.titles.flatMap((_, k) => (parsed.roles[k] ? [] : [undefined]));
    const reserve = reserveHoldOf(knownAgents);
    if (reserve) return deny('RESOURCE_EXHAUSTED', reserveRefusal(reserve, true));

    // ── Machine health ────────────────────────────────────────────────────
    // Under critical memory pressure the workers would start on a machine
    // already stalling: machineHealth.spawnPolicy says warn (start, with a
    // warning) or hold (refuse, retryable). Anything less changes nothing.
    const health = (deps.machineHealthGate ?? machineHealthSpawnGate)('Fan-out workers');
    if (health.kind === 'hold') return deny('RESOURCE_EXHAUSTED', health.reason);

    const guards = guardsOf();
    // A task's own fan-out is also booked against its tree's live budget.
    const reservation = guards.reserve(key, parsed.titles.length, { ownerWorkspaceId: callerWorkspaceId, ...(bot ? { botId: bot.botId } : {}), ...(nested ? { root: nested.root } : {}) });
    if (!reservation.ok) return deny('RESOURCE_EXHAUSTED', reservation.message);
    /** Nothing starts under this key: its booking goes, and the owner's yes
     *  to its keys may be used by the next try. */
    const releaseKey = (): void => {
      guards.release(key);
      giveBackKeyPermit(keyPermit);
    };
    // The owner's yes is this fan-out's from this tick on.
    if (keyPermit && !useKeyPermit(keyPermit, key)) {
      guards.release(key);
      return deny('FAILED_PRECONDITION', 'the owner\'s yes to the keys of this task is no longer good; start it again and they are asked');
    }
    if (bot) botPort?.recordFanoutKey(key, requested);
    // A held fan-out's wake booked its workers: the slot it was handed is
    // this booking's now (factory/heldFanouts.ts).
    const bookingWake = bot ? currentWakeItem(bot.botId) : null;
    if (bookingWake && bookingWake.id === botWakeId && bookingWake.reason.kind === 'held_fanout') heldFanoutReserved(botWakeId);
    // The request as a hold would name it (read here: params is not read
    // after the approval): a hold of it retires once a worker of it started.
    const heldArgs = bot && !workflow ? heldFanoutArgs(params) : null;
    const heldContext = { threadId: botNoticeThread, ...(botWakeHandoff ? { handoffId: botWakeHandoff } : {}) };

    // ── Claim the key ────────────────────────────────────────────────────
    // Last synchronous statement of the tick that read the gate above: from
    // here on a concurrent call on this key is a poll, not a second prompt.
    claim(key);

    // ── Requester: resolved once, before approval / git / worktree work ──
    // A brain is the orchestrator; a pane caller is looked up now, while the
    // pane that asked is certainly still there (see resolveCallerOrigin).
    const callerOrigin: FanoutOrigin | undefined = bot
      // A guest-sourced wake was refused above.
      ? { kind: 'bot', botId: bot.botId, tainted: botWakeTainted, guest: false, ...(gatewayConnectors.length > 0 ? { gatewayConnectors: gatewayConnectors.map((c) => c.name) } : {}) }
      : commanderWorkspaceId
        ? { kind: 'orchestrator' }
        : await resolveCallerOrigin(getWindow, senderPtyId, callerWorkspaceId);

    // ── R3: repo confinement ─────────────────────────────────────────────
    // A pane agent anchors on its OWN surface; a brain has none, so it anchors
    // on its workspace's active pane (resolved once — see the helper).
    // Read ONCE for this call: the approval decision, the preview, the audit
    // record and every task's launch use it.
    // A bot's workers run unattended in the preset's mode, whatever the
    // operator's fan-out setting is.
    const botPresetMode = bot && botPresetName ? botFanoutPreset(botPresetName)?.permissionMode : undefined;
    // A pane caller whose own Claude runs in bypass hands bypass to its
    // workers; any other parent mode keeps the setting. Only the pane that
    // asked (senderPtyId) — never a brain's anchor pane, which it can focus —
    // and only as the daemon reports it, never from the request.
    const settingMode = (deps.workerPermissionMode ?? loadFanoutWorkerPermissionMode)();
    const inherited = botPresetMode === undefined && !commanderWorkspaceId && senderPtyId
      && !isHostedCaller(ctx) && agentSlugOf(ctx?.clientName) === 'claude'
      ? inheritWorkerMode(settingMode, await callerPaneRunsBypass(senderPtyId, daemonRpc))
      : null;
    const workerMode = botPresetMode ?? inherited?.mode ?? settingMode;
    const workerModeSource: FanoutWorkerModeSource =
      botPresetMode !== undefined ? 'bot-preset' : inherited?.source ?? 'setting';
    if (workerModeSource === 'inherited-caller-pane') {
      console.info(`[fanout.rpc] fan-out ${key}: workers launch in bypassPermissions, inherited bypass from the calling pane ${senderPtyId}`);
    }
    // A bot has no pane: it fans out in the repository its profile names,
    // which must still be a git repository root.
    const botRepoPath = bot ? botProfile?.repo?.repoPath ?? '' : '';
    // A research task's scratch folders: under wmux's data folder, apart
    // from the bot's own (botFolderPath.ts), never in a repository (FanOutService.runOutputTasks makes the batch).
    const researchRoot = bot && botResearch ? botResearchRoot((deps.wmuxDir ?? getWmuxDir)(), bot.botId) : '';
    const deriveBotRoot = async (): Promise<{ root: string } | { code: string; message: string }> => {
      if (researchRoot) return { root: researchRoot };
      let expected = botRepoPath;
      try {
        expected = fs.realpathSync(botRepoPath);
      } catch {
        /* compared as given */
      }
      const { root } = await repoRootOf(botRepoPath);
      return root && root === expected
        ? { root }
        : { code: 'FAILED_PRECONDITION', message: `the bot's repository is not a git repository root: ${botRepoPath}` };
    };
    const anchorPtyId = commanderWorkspaceId && !bot
      ? await resolveCommanderAnchorPtyId(getWindow, commanderWorkspaceId)
      : senderPtyId;
    const preflight = bot
      ? await deriveBotRoot()
      : await deriveCallerRepoRoot(getWindow, callerWorkspaceId, anchorPtyId, { requireRepo: worktree, platform: deps.platform, daemonRpc });
    if (!('root' in preflight)) {
      // Nothing was started and nothing was asked, so the key must go back —
      // otherwise a transient renderer miss would brick it until eviction.
      pending.delete(key);
      if (bot) botPort?.fanoutSettled?.(key, []);
      releaseKey();
      return deny(preflight.code, preflight.message);
    }
    const callerRepoRoot = preflight.root;

    // A bot's workers may not push to this repository's own default branch:
    // read it before they launch (main and master are covered regardless).
    // A research task has no repository.
    if (bot && !botResearch) {
      const note = await (deps.botDefaultBranch ?? noteBotRepoDefaultBranch)(callerRepoRoot).catch((): DefaultBranchNote => ({ name: null, recorded: false }));
      const refusal = defaultBranchRefusal(note);
      if (refusal) {
        pending.delete(key);
        if (bot) botPort?.fanoutSettled?.(key, []);
        releaseKey();
        return deny('FAILED_PRECONDITION', refusal);
      }
    }
    // Signed-in connections: each signed in now (a refresh, never a sign-in)
    // and the worker's command sandbox available, or nothing starts.
    if (gatewayConnectors.length > 0) {
      const notReady = await gatewayReadyRefusal({
        connectors: gatewayConnectors,
        oauth: (deps.gatewayOAuth ?? workerGatewayOAuth)(),
        sandbox: deps.gatewaySandbox ?? (() => probeBotExecSupport(resolveClaudeExecutable())),
        listTools: deps.gatewayListTools ?? ((c, headers, signal) => checkConnector(c, headers, signal)),
        recordUse: (c) => recordSignInUse({ actor: 'bot', purpose: 'tool_list', ...(bot ? { botId: bot.botId } : {}), signIns: [c.name] }),
      });
      if (notReady) {
        pending.delete(key);
        if (bot) botPort?.fanoutSettled?.(key, []);
        releaseKey();
        return deny('FAILED_PRECONDITION', notReady);
      }
    }
    // An owner's code task: the repository its origin names, read from the
    // root the tasks are made in. None for a local-path origin.
    const ownerRepoKey = worktree && !bot ? await originRepoKeyOf(callerRepoRoot) : null;
    // ── Build the request from SERVER-DERIVED values only ────────────────
    // Note what is absent: agentCmd (R1), verifiedWorkspaceId and memberId
    // (R2), repoPath (R3). The request is constructed field by field — params
    // is never spread — so a field added to the wire later cannot leak through
    // by accident.
    // Both policy reads happen ONCE: the approval decision, the preview, the
    // audit record and every task's launch all use these same values (the
    // worker mode was read above).
    // A task's own fan-out (its children two or more levels down) always asks
    // the owner while no app-wide live cap bounds it (#3021).
    const switchOn = (deps.requireApproval ?? loadFanoutRequireApproval)();
    const requireApproval = switchOn || (nested !== null && guards.liveTaskCap() === null);
    const req: FanOutRequest = {
      idempotencyKey: key,
      prompt: botWorkerPrompt ?? sharedPrompt,
      titles: parsed.titles,
      taskPrompts: workerTaskPrompts,
      ...(criteria ? { criteria } : {}),
      repoPath: callerRepoRoot,
      agentCmd: FANOUT_WIRE_AGENT_CMD,
      // Roles ride along where agentCmd cannot: the caller names a role, never
      // an executable, and the renderer resolves it against the operator's own
      // bindings. That is what lets a wire fan-out put its reviewer tasks on a
      // different agent/model than its builders without the wire ever carrying
      // a command string.
      roles: parsed.roles,
      // A preset row / agents[k] per task. Validated data from the closed
      // table, never a command: the renderer re-validates it and turns it into
      // a RoleBinding on the same rewrite path a role uses.
      ...(agentChoices.length > 0 ? { agents: agentChoices } : {}),
      // The definitions the approval described, so a later edit in Settings
      // cannot change what an approved task launches.
      customAgents,
      ...(worktree
        ? {}
        : {
            worktree: false,
            outputFolder: fanoutPresetOutputFolder((selection as { preset: FanoutPreset }).preset),
            ...(researchRoot ? { outputRoot: researchRoot } : {}),
          }),
      verifiedWorkspaceId: callerWorkspaceId,
      // A task's own fan-out (only above depth 1): its tasks branch from the
      // commit its worktree has checked out, so its adopt can land on its
      // branch (#3021).
      ...(nested ? { baseAtCallerHead: true as const } : {}),
      workerPermissionMode: workerMode,
      // Who asked, for each task's lineage stamp — resolved above, the same
      // origin for every task. An unresolvable pane records no requester.
      ...(callerOrigin ? { caller: callerOrigin } : {}),
      // Each field only when the caller sent it (#1919). The validated graph
      // fills an absent one with empty lists, and the service re-validates
      // what it is handed: `files: [[], …]` from a dependsOn-only call failed
      // there ("files[0] must be a non-empty array") AFTER this handler had
      // already answered `accepted`.
      ...(params['files'] !== undefined ? { files: graph.files } : {}),
      ...(params['dependsOn'] !== undefined ? { dependsOn: graph.dependsOn } : {}),
      ...(bot
        ? botPresetName && selection.kind === 'preset' ? { preset: botPresetName } : {}
        : selection.kind === 'preset' ? { preset: selection.preset.name } : {}),
      ...(checkout ? { checkout } : {}),
      ...(bot && botWakeThread ? { threadId: botWakeThread } : {}),
      ...(bot && botAskedAt !== null ? { askedAt: botAskedAt } : {}),
      ...(bot && botWakeHandoff ? { handoffId: botWakeHandoff } : {}),
      // A workflow goes on in the bot's own conversation, step after step.
      ...(bot && botRoutineRun && !workflow ? { routineRun: botRoutineRun } : {}),
      ...(readFolders ? { readFolders } : {}),
      ...(bot && workflow ? { workflow: { id: workflow.id, step: workflow.step }, ...(workflow.baseSha ? { workflowBaseSha: workflow.baseSha } : {}) } : {}),
      // The repository a bot's code task runs in: a merged PR ends only a task
      // of its own repository (factory/taskGate.ts), whatever the bot's
      // profile names later.
      ...(bot && !botResearch && normalizeRepoKey(botProfile?.repo?.repoKey) ? { repoKey: normalizeRepoKey(botProfile?.repo?.repoKey) as string } : {}),
      // Its origin pin: the repository's origin must still match it.
      ...(bot && !botResearch && isOriginPin(botProfile?.repo?.originPin) ? { originPin: botProfile?.repo?.originPin as string } : {}),
      // An owner's code task: its origin's, which task_fetch reads.
      ...(ownerRepoKey ? { repoKey: ownerRepoKey } : {}),
      ...(bot && secretNames ? { secretNames } : {}),
      ...(keyPermit ? { keyPermit } : {}),
      ...(bot && connectors ? { connectors } : {}),
      ...(bot && gatewayConnectors.length > 0 ? { gatewayConnectors: gatewayConnectors.map((c) => c.name) } : {}),
    };
    const presetName = selection.kind === 'preset' ? selection.preset.name : undefined;

    // ── R7: approval, then the detached run ──────────────────────────────
    // The key is already claimed (above), so a poll that arrives while the
    // prompt is still up answers awaiting_approval instead of raising a second
    // prompt for it.
    //
    // The verdict is bound to THIS payload by construction, not by a digest:
    // `req` is frozen-by-value before the prompt goes up, the preview below is
    // built from the same `sharedPrompt` / `parsed` values, and `start(req)`
    // spawns that same object — `params` is never re-read after this point, so
    // there is no window in which the approved request and the executed request
    // can differ. The one field that CAN drift is the repository, because it
    // lives outside the payload (the caller's terminal may `cd`), and that one
    // is re-derived and compared below. A canonical hash would restate a
    // property the closure already guarantees.
    // A bot is told how its accepted fan-out's start went, once per task,
    // unless it may not act on it now (stopped, parked, disabled, factory off).
    const tellBot = (tasks: BotWorkerStartOutcome['tasks']): void => {
      if (workflow && tasks.length > 0 && tasks.every((task) => !task.started)) {
        workflow.onStartFailed('The existing fan-out executor did not start the workflow worker.');
      }
      if (bot && tasks.length > 0) botPort?.fanoutSettled?.(key, tasks.flatMap((t) => (t.started && t.taskId ? [t.taskId] : [])));
      if (!bot || !botPort?.workerStartOutcome || tasks.length === 0) return;
      try {
        if (botPort.launchRefusal(bot.botId, botWakeId)) return;
        botPort.workerStartOutcome(bot.botId, { workspaceId: callerWorkspaceId, threadId: botNoticeThread, key, tainted: botWakeTainted, tasks });
      } catch (err) {
        console.warn(`[fanout.rpc] bot fan-out ${key}: start outcome not told: ${String(err)}`);
      }
    };
    const noneStarted = (reason: string, detail?: string): BotWorkerStartOutcome['tasks'] =>
      parsed.titles.map((title, index) => ({ index, title, started: false, reason, ...(detail ? { detail } : {}) }));
    void (async () => {
      try {
        let verdict: { approved?: unknown; outcome?: unknown; roleCommands?: unknown; roleBindings?: unknown } | null = null;
        try {
          verdict = (await sendToRenderer(
            getWindow,
            'fanout.requestApproval',
            {
              workspaceId: callerWorkspaceId,
              repoPath: callerRepoRoot,
              taskCount: parsed.titles.length,
              // Main decides whether anyone is asked (see fanoutWorkerPolicy.ts);
              // the renderer only carries it out.
              requireApproval,
              // The owner allowed this very start on a card: it is not told as
              // one that nobody was asked about.
              ...(keyPermit ? { allowed: true } : {}),
              // Asked because a task started it with no live limit set, not
              // because the owner turned approval on: the prompt says which.
              ...(requireApproval && !switchOn ? { taskAsk: true } : {}),
              // The renderer expands role-bound custom agents from main's
              // snapshot, the same one every task then launches.
              customAgents,
              // What a claude worker's line gets appended, so an approval covers
              // the permission mode and tool rules, not just the prompt.
              promptPreview:
                buildFanOutPreview(sharedPrompt, parsed.titles, workerTaskPrompts, parsed.roles, agentLabels, graph) +
                (worktree ? '' : researchRoot
                  ? `\n\nno worktree: a research task; each task works in its own scratch folder under ${researchRoot}`
                  : '\n\nno worktree: each task writes into its own folder under the wmux outputs directory') +
                // Only when a task can actually run claude: the flags are claude-only.
                (agentChoices.length === 0 || agentChoices.some((c) => c.agent === 'claude')
                  ? `\n\nclaude workers launch with: ${workerLaunchFlags(workerMode, [], childMayFanOut(guardsOf(), callerWorkspaceId, (deps.fanoutDepth ?? effectiveFanoutDepth)()))}${workerModeSource === 'inherited-caller-pane' ? ' (inherited bypass from the calling pane)' : ''}` +
                    // A role's or agent's own deny rules join that list at launch (applyWorkerPermissionFlags).
                    '\nplus the launcher\'s own --disallowedTools rules, which stay denied'
                  : ''),
              // The roles again, as data. The preview prints the role NAME, but
              // what a role resolves to — agent, model, extra args — lives in the
              // renderer's bindings, and approving "[role: Reviewer]" without
              // seeing that it means `codex --model o3 --some-flag` is approving
              // a string that is not what runs. The renderer expands them.
              roles: parsed.roles,
            },
            { timeoutMs: APPROVAL_TIMEOUT_MS },
          )) as { approved?: unknown; outcome?: unknown; roleCommands?: unknown; roleBindings?: unknown } | null;
        } catch {
          // Renderer unavailable / bridge timeout. Fail closed — an unattended
          // spawn is exactly what the gate exists to prevent — but record WHY.
          verdict = null;
        }

        if (!verdict || verdict.approved !== true) {
          const reason: FanOutDenyReason =
            !verdict ? 'unavailable' : verdict.outcome === 'timeout' ? 'timeout' : 'declined';
          settle(key, { phase: 'denied', reason });
          releaseKey();
          console.warn(`[fanout.rpc] fan-out ${key} denied (${reason})`);
          tellBot(noneStarted(fanoutDenialText(reason)));
          return;
        }

        // R3, second half. The prompt named a repository and the user approved
        // THAT repository; the call is asynchronous now, so between the preflight
        // and this line the calling terminal may have moved (its own `cd`, or a
        // sibling pane's if the surface reports no cwd of its own). Re-derive and
        // require the same root, or the approval was given for one repo and spent
        // on another.
        const atApproval = bot
          ? await deriveBotRoot()
          : await deriveCallerRepoRoot(getWindow, callerWorkspaceId, anchorPtyId, { requireRepo: worktree, platform: deps.platform, daemonRpc });
        // A bot that was disabled, removed or parked, or whose wake was
        // interrupted while the approval was up, launches nothing.
        const botRefusal = bot && botPort ? botPort.launchRefusal(bot.botId, botWakeId) : null;
        if (botRefusal) {
          settle(key, { phase: 'denied', reason: 'unavailable' });
          releaseKey();
          console.warn(`[fanout.rpc] bot fan-out ${key} not launched: ${botRefusal}`);
          workflow?.onStartFailed(botRefusal);
          return;
        }
        if (!('root' in atApproval) || atApproval.root !== callerRepoRoot) {
          settle(key, { phase: 'denied', reason: 'repo-moved' });
          releaseKey();
          console.warn(`[fanout.rpc] fan-out ${key} denied (repo-moved)`);
          tellBot(noneStarted(fanoutDenialText('repo-moved')));
          return;
        }

        // The usage reserve at the launch, with each task's agent resolved:
        // its preset row / agents[k], else its role's binding as approved,
        // else the default launch. A hold that began while the approval was
        // up stops it here; one that begins later stops each task at its own
        // launch (mayLaunch), a slot or dependency wait included.
        const roleBindings = parsed.roles.some((r) => r) ? approvedRoleBindings(parsed.roles, verdict.roleBindings) : undefined;
        const taskAgent = (k: number): string | undefined => agentChoices[k]?.agent ?? roleBindings?.[parsed.roles[k]?.trim() ?? '']?.agent;
        const taskAgents = parsed.titles.map((_, k) => taskAgent(k));
        // A role bound to a custom agent that is not allowed (or is no longer
        // the definition this approval showed) starts nothing: refused here,
        // before any worktree or pane exists.
        const customRefusal = taskAgents
          .filter((a): a is string => !!a && !!findCustomAgent(a, customAgents))
          .map((a) => customAgentLaunchCheck(a, { definition: findCustomAgent(a, customAgents) }))
          .find((v) => !v.ok);
        if (customRefusal && !customRefusal.ok) {
          settle(key, { phase: 'denied', reason: 'custom-agent' });
          releaseKey();
          console.warn(`[fanout.rpc] fan-out ${key} not launched: ${customRefusal.error}`);
          tellBot(noneStarted(fanoutDenialText('custom-agent')));
          return;
        }
        await refreshPool();
        const atLaunch = reserveHoldOf(taskAgents);
        if (atLaunch) {
          const why = reserveRefusal(atLaunch, true);
          settle(key, { phase: 'denied', reason: 'usage-reserve', untilMs: atLaunch.untilMs, ...(reserveHeld ? { held: true } : {}) });
          releaseKey();
          console.warn(`[fanout.rpc] fan-out ${key} not launched: the usage reserve holds its account`);
          tellBot(noneStarted(why));
          return;
        }
        // Whether a task passed its launch check: a request part of which
        // launched is not held again whole (the rest is refused).
        let launchPassed = false;
        // Tasks the pool left out (their folder starts a WSL pane it knows no
        // account home for, or no pool account can run them): they run on
        // the caller's account, as without the pool.
        const callerTasks = new Set<number>();
        // Of those, the ones the pool sent there because none of its accounts
        // can run them: the owner is told once, when one actually launches.
        const fallbackTasks = new Set<number>();
        const reserveAtTaskLaunch = (index: number | undefined, accountId?: string, wslPlace?: WslPlace): string | null => {
          const agents = index === undefined ? taskAgents : [taskAgent(index)];
          const spends = agents.some(spendsUsageReserve);
          // A pool worker: the account picked for it (its WSL home's key in a
          // WSL pane), not the caller's.
          const poolKey = accountId !== undefined ? poolUsageKey(accountId, wslPlace) : null;
          const hold = accountId !== undefined
            ? (spends && poolKey ? holdForAccount(poolKey) : null)
            : index !== undefined && callerTasks.has(index)
              ? (spends ? (deps.usageReserveHold ?? usageReserveHoldForWorkspace)(callerWorkspaceId) : null)
              : reserveHoldOf(agents);
          return hold ? reserveRefusal(hold, !launchPassed) : null;
        };
        // The pool's account for each Claude worker, picked and booked right
        // before its launch (FanOutService accountPick). Null: no pool, or
        // a worker of another agent.
        const pick = deps.pickFromPool ?? pickFromPool;
        const accountPick = {
          prepare: async (task: { index: number }) => {
            if (spendsUsageReserve(taskAgent(task.index))) await refreshPool();
          },
          pick: (task: { index: number; cwd?: string }): { accountId: string; wslPlace?: WslPlace } | { callerAccount: string } | { refusal: string } | null => {
            const current = pool;
            if (!current || !spendsUsageReserve(taskAgent(task.index))) return null;
            // Where its pane runs and the pool's answer (pickPoolTask, shared
            // with the GUI's fan-outs).
            const decided = pickPoolTask(current, task, {
              paneShell: paneShellNow,
              defaultPlace: wslDefaultPlace,
              pick,
              ...(deps.wslState ? { wslState: deps.wslState } : {}),
            });
            // A pick of its own decides again each time (a dependent's or a retry's).
            callerTasks.delete(task.index);
            fallbackTasks.delete(task.index);
            if (decided.kind === 'pick') return { accountId: decided.accountId, ...(decided.wslPlace ? { wslPlace: decided.wslPlace } : {}) };
            // A WSL pane with no usable home there, or no start place known:
            // the caller's account, as before the pool took WSL panes in,
            // said once when one launches (and why, in the log).
            if (decided.kind === 'wsl-caller') {
              console.log(poolTaskCallerLine(task.index, decided));
              callerTasks.add(task.index);
              fallbackTasks.add(task.index);
              return null;
            }
            const picked = decided.pick;
            const wslPlace = decided.wslPlace;
            // No pool account can run it at all (none eligible): the
            // caller's account, as with the pool off, said once. The
            // per-account worker limit the owner set still holds there: such
            // workers are booked on that account and count toward it.
            if (poolFallsBackToCaller(picked)) {
              const callerKey = (deps.callerAccountKey ?? ((ws: string) => getAccountStore().getBinding(ws, 'claude') ?? POOL_DEFAULT_ACCOUNT))(callerWorkspaceId);
              const max = current.settings.maxWorkersPerAccount;
              if (max > 0 && (deps.openWorkersOn ?? openWorkersOn)(callerKey) >= max) {
                return { refusal: poolRefusalText({ kind: 'none', reason: 'full', availableAtMs: null }, Date.now()) };
              }
              callerTasks.add(task.index);
              fallbackTasks.add(task.index);
              return { callerAccount: callerKey };
            }
            // Every usable account is in the reserve: held as the reserve
            // holds a fan-out without the pool (a bot's request is kept).
            if (picked.reason === 'held') {
              // A WSL pick's hold is its held home's that ends first, named by
              // that home's key (the owner is told of the account in WSL).
              const hold = (wslPlace ? poolHeldInPlace(current, wslPlace, { holdFor: holdForAccount, ...(deps.wslState ? { wslState: deps.wslState } : {}) }) : poolAllHeld(current, holdForAccount))
                ?? (picked.availableAtMs !== null ? { account: (wslPlace ? heldHomeKey(current, wslPlace, { ...(deps.wslState ? { wslState: deps.wslState } : {}) }) : current.members[0]?.id) ?? 'default', untilMs: picked.availableAtMs } : null);
              if (hold) return { refusal: reserveRefusal(hold, !launchPassed) };
            }
            return { refusal: poolRefusalText(picked, Date.now()) };
          },
        };

        // The audit record goes down BEFORE anything spawns, and a fan-out that
        // cannot leave one does not run: with no human in the loop by default,
        // this line is the only after-the-fact account of what was launched.
        try {
          guards.appendAudit({
            at: Date.now(),
            idempotencyKey: callerKey,
            ownerWorkspaceId: callerWorkspaceId,
            callerIdentity: commanderWorkspaceId ? 'commander' : 'pty',
            // #1481 — which pane asked, for the sidebar's provenance tooltip.
            ...(commanderWorkspaceId || !senderPtyId ? {} : { callerPtyId: senderPtyId }),
            repoPath: callerRepoRoot,
            titles: parsed.titles,
            roles: parsed.roles,
            roleCommands: Array.isArray(verdict.roleCommands)
              ? verdict.roleCommands.filter((c): c is string => typeof c === 'string')
              : [],
            promptSha256: workerTaskPrompts.map((own) =>
              promptDigest([sharedPrompt, own].filter((p) => p.length > 0).join('\n\n')),
            ),
            approvedBy: verdict.outcome === 'auto' ? 'auto' : 'human',
            workerPermissionMode: workerMode,
            ...(workerModeSource === 'inherited-caller-pane' ? { workerPermissionModeSource: workerModeSource } : {}),
            ...(presetName ? { preset: presetName } : {}),
            ...(agentLabels.length > 0 ? { agents: agentLabels } : {}),
          });
        } catch (err) {
          settle(key, { phase: 'denied', reason: 'audit-unavailable' });
          releaseKey();
          console.warn(`[fanout.rpc] fan-out ${key} denied (audit-unavailable): ${String(err)}`);
          tellBot(noneStarted(fanoutDenialText('audit-unavailable')));
          return;
        }

        // start() registers the key in-flight synchronously, before its first
        // await, so there is no window in which the gate says 'started' and the
        // service still says 'unknown'.
        settle(key, { phase: 'started' });
        // A task with dependencies is stamped on the hour when it starts, not
        // now (see stampDeferredStart); its live slot is booked from here on.
        const isDeferred = (index: number): boolean => (graph.dependsOn[index]?.length ?? 0) > 0;
        const deferredCount = parsed.titles.filter((_, k) => isDeferred(k)).length;
        guards.commitStart(key, deferredCount);
        /** Dependent tasks that passed their start-time cap check (and so hold a stamp). */
        const stamped = new Set<number>();
        // The second half of the record: the line each task was ACTUALLY
        // launched with (after the role rewrite and the worker flags). Written
        // once for the first wave, then once per dependent task as it launches.
        const appendLaunched = (tasks: FanOutTaskResult[], outputBatchDir?: string): void => {
          try {
            guards.appendAudit({
              at: Date.now(),
              kind: 'launched',
              idempotencyKey: callerKey,
              ownerWorkspaceId: callerWorkspaceId,
              callerIdentity: commanderWorkspaceId ? 'commander' : 'pty',
              ...(commanderWorkspaceId || !senderPtyId ? {} : { callerPtyId: senderPtyId }),
              repoPath: callerRepoRoot,
              titles: parsed.titles,
              roles: parsed.roles,
              roleCommands: [],
              promptSha256: [],
              approvedBy: verdict.outcome === 'auto' ? 'auto' : 'human',
              workerPermissionMode: workerMode,
              ...(workerModeSource === 'inherited-caller-pane' ? { workerPermissionModeSource: workerModeSource } : {}),
              ...(presetName ? { preset: presetName } : {}),
              ...(agentLabels.length > 0 ? { agents: agentLabels } : {}),
              ...(outputBatchDir ? { outputBatchDir } : {}),
              launched: tasks.map(launchedAuditTask),
            });
          } catch (err) {
            console.warn(`[fanout.rpc] could not append the launch record for ${key}: ${String(err)}`);
          }
        };
        let holdsDependents = false;
        /** Per started task main tried to link to its work item: why it could
         *  not, or null. One missing here has no ledger row to link. */
        const linkTried = new Map<string, string | null>();
        const unlinkedOf = (taskId: string | undefined): { unlinked?: { item: number; why: string } } => {
          if (workItem === undefined || !taskId) return {};
          const why = linkTried.has(taskId) ? linkTried.get(taskId) : 'its ledger row could not be written';
          return why ? { unlinked: { item: workItem, why } } : {};
        };
        const agentSlots = getAgentSlots();
        try {
          const result = await service.start({
            ...req,
            // The bindings the approval showed: a role rebound while a
            // dependent task waits does not change what that task runs.
            // A verdict without them freezes every role as unbound (fails
            // closed) rather than letting tasks read the live bindings.
            ...(roleBindings ? { roleBindings } : {}),
            // A bot's worker is launched only while the bot may still spend,
            // and any worker only while the usage reserve does not hold its
            // account: asked again right before each pane spawns.
            accountPick,
            mayLaunch: (task) => {
              const firstPass = !launchPassed;
              // Its work item is read again: the owner may have cancelled it
              // while the task waited for an approval or a slot.
              const refusal = (bot && botPort ? botPort.launchRefusal(bot.botId, botWakeId) : null)
                ?? (bot && workItem !== undefined ? botPort?.workItemRefusal?.(bot.botId, workItem, 0) : null)
                ?? reserveAtTaskLaunch(task?.index, task?.accountId, task?.wslPlace);
              if (!refusal) launchPassed = true;
              // The bot's own words, for the owner's window (factory/taskAsks.ts).
              if (!refusal && bot && task?.taskId) getTaskAsks()?.keep(task.taskId, askedWords([sharedPrompt, parsed.taskPrompts[task.index] ?? ''].filter((p) => p.length > 0).join('\n\n'), givenCriteria?.[task.index]));
              if (!refusal && task && fallbackTasks.has(task.index)) notePoolCallerFallback();
              // A pool worker whose pane turns out WSL is checked on the
              // caller's account at its create: held there as it would be here.
              if (!refusal && task?.accountId && task.taskId) registerPoolCreateReserveHold(task.taskId, (hold) => reserveRefusal(hold, firstPass));
              return refusal;
            },
            // ...and only once the factory's agent budget has a slot for it
            // (factory/agentSlots.ts); a stop while it waits ends the wait.
            ...(bot && botPort && agentSlots
              ? {
                  awaitLaunchSlot: (t: { taskId: string; title: string }) => agentSlots.acquire(
                    { taskId: t.taskId, title: t.title, botId: bot.botId, ownerWorkspaceId: callerWorkspaceId, ...(botWakeThread ? { threadId: botWakeThread } : {}) },
                    () => botPort.launchRefusal(bot.botId, botWakeId),
                  ),
                }
              : {}),
            ...(bot && workItem !== undefined
              ? {
                  onTaskRegistered: async (taskId: string) => {
                    let why: string | null;
                    try {
                      why = botPort?.linkWorkItem ? await botPort.linkWorkItem(bot.botId, workItem, taskId) : 'work items are not running';
                    } catch (err) {
                      console.warn(`[fanout.rpc] task ${taskId}: work item #${workItem} of ${bot.botId} not written: ${String(err)}`);
                      why = 'the work items file could not be written';
                    }
                    // It keeps running; the bot is told with its start (tellBot).
                    linkTried.set(taskId, why);
                  },
                }
              : {}),
            beforeDeferredLaunch: (index) => {
              const r = guards.stampDeferredStart(key);
              if (r.ok) stamped.add(index);
              return r;
            },
            // Settled once per task by the service. Only a task that was
            // stamped and still got no workspace is refunded; one dropped
            // before its start was never charged.
            onDeferredLaunch: (t, info) => {
              if (stamped.delete(t.index) && !t.workspaceId) guards.refundStart(key, 1);
              appendLaunched([t], info.outputBatchDir);
              if (info.remaining === 0) guards.settleStarted(key);
            },
          });
          holdsDependents = result.tasks.some((t) => t.pending);
          // A started worker is what the owner's yes was for (counted as below).
          if (result.tasks.some((t) => !!(t.workspaceId && t.taskId) && !t.launchFailed && !t.setupFailed)) spendKeyPermit(keyPermit);
          // Every task that started or could not start (a bot fan-out has no
          // dependents); a fan-out that failed before its tasks, all of them.
          tellBot(result.tasks.length === 0
            ? noneStarted(plainStartFailure(result.error ?? ''), result.error)
            : result.tasks.filter((t) => !t.pending).map((t) => {
                // A pane whose agent never came up (launchFailed) or whose
                // setup failed is no started worker; a later launch failure
                // reaches the bot as its task's failure.
                const started = !!(t.workspaceId && t.taskId) && !t.launchFailed && !t.setupFailed;
                return {
                  index: t.index,
                  title: t.title,
                  ...(t.taskId ? { taskId: t.taskId } : {}),
                  started,
                  ...(started ? unlinkedOf(t.taskId) : {}),
                  ...(started ? {} : { reason: plainStartFailure(t.error ?? ''), ...(t.error ? { detail: t.error } : {}) }),
                };
              }));
          if (bot && botPort) {
            const started = result.tasks
              .filter((t) => t.workspaceId && t.taskId)
              .map((t) => t.taskId as string);
            try {
              if (started.length > 0) botPort.workersStarted(bot.botId, started);
            } catch {
              /* worker-hours are best effort; the open ledger rows still count */
            }
            // Started after all (a retry found a free slot): the same request
            // is no longer held, nor is a wake already queued for it (a slot
            // freed while this ran). A refusal, or a start that launched no
            // worker, keeps both.
            // A pane whose agent never came up, or whose setup failed, is no
            // started worker (as tellBot counts them above).
            const launched = result.tasks.some((t) => !!(t.workspaceId && t.taskId) && !t.launchFailed && !t.setupFailed);
            if (launched && heldArgs) {
              heldFanoutStarted(bot.botId, heldArgs, heldContext);
              try {
                dropQueuedHeldFanoutWakes(bot.botId, (w) => heldWakeIsFor(w, heldArgs, heldContext));
              } catch {
                /* that wake says to end the turn when the work is done */
              }
            }
          }
          // Tasks that never got a workspace (the output folder could not be
          // created, a worktree preflight failed) launched nothing, so they
          // must not keep counting against the rolling hour. Dependent tasks
          // are settled through onDeferredLaunch instead, never here.
          const unspawned =
            result.tasks.length === 0
              ? parsed.titles.length - deferredCount
              : result.tasks.filter((t) => !t.workspaceId && !isDeferred(t.index)).length;
          if (unspawned > 0) guards.refundStart(key, unspawned);
          appendLaunched(
            result.tasks.filter((t) => !isDeferred(t.index)),
            result.outputBatchDir,
          );
        } catch (err) {
          // start() records a throw as a failed result rather than releasing the
          // key, so this is belt-and-braces.
          console.error(`[fanout.rpc] fan-out ${key} failed:`, err);
          tellBot(noneStarted(plainStartFailure(String(err)), String(err)));
        } finally {
          // Whatever of it is still booked as spawning stops counting; the
          // tasks that did start are counted by their open workspaces. Tasks
          // waiting on dependencies keep their booking: the service settles
          // each one as it launches or is dropped.
          if (!holdsDependents) {
            guards.settleStarted(key);
            // Not when a worker started or a key went out under it.
            giveBackKeyPermit(keyPermit);
          }
        }
      } catch (err) {
        // Anything that throws before the spawn (a renderer round-trip, a git
        // call in the repo re-derivation) must not leave the key awaiting and
        // its cap reservation held until the app restarts.
        if (!terminal.has(key)) settle(key, { phase: 'denied', reason: 'unavailable' });
        releaseKey();
        // ...nor booked as spawning, past commitStart.
        guards.settleStarted(key);
        console.error(`[fanout.rpc] fan-out ${key} aborted:`, err);
        tellBot(noneStarted(plainStartFailure(String(err)), String(err)));
      }
    })();

    const warnings = [
      ...(selection.kind === 'agents' ? selection.warnings : []),
      ...(health.kind === 'warn' ? [health.warning] : []),
    ];
    return {
      ok: true as const,
      status: 'accepted' as const,
      idempotencyKey: callerKey,
      taskCount: parsed.titles.length,
      repoPath: callerRepoRoot,
      // The OWNER's workspace — the caller's own, never a task's (no task has
      // a workspace yet; each task's is in the completed poll's result.tasks[]).
      // `workspaceId` is the deprecated alias kept for older callers: an agent
      // read it as a task workspace and closed its own.
      ownerWorkspaceId: callerWorkspaceId,
      workspaceId: callerWorkspaceId,
      ...(warnings.length > 0 ? { warnings } : {}),
      // A bot's workers are not up yet: a later wake says whether each one
      // started or could not start.
      ...(bot ? { starting: true as const, note: BOT_FANOUT_STARTING_NOTE } : {}),
    };
  };
  router.register('task.fanout.start', (params, ctx) => start(params, ctx));
  router.register('task.fanout.bringBack', (params, ctx) => bringBack(params, ctx));
  setWorkflowFanout(start);
}
