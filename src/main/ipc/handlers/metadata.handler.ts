import { onPrStatusTurnedOff, prStatusEnabled } from '../../metadata/prStatusSetting';
import { reviewNudgeHolds } from '../../deck/reviewNudgeHold';
import { ipcMain, BrowserWindow } from 'electron';
import fs from 'node:fs';
import { IPC } from '../../../shared/constants';
import type { AgentStatus, MetadataUpdatePayload, PrStatus } from '../../../shared/types';
import { isWindowDisplayed } from '../../window/windowDisplayed';
import { MetadataCollector } from '../../metadata/MetadataCollector';
import { prStatusCache } from '../../metadata/PrStatusCache';
import { gitSyncStatusCache } from '../../metadata/GitSyncStatusCache';
import { PTYManager } from '../../pty/PTYManager';
import { wrapHandler } from '../wrapHandler';
import { metadataStore } from '../../metadata/MetadataStore';
import { fetchLivePaneIds } from '../../metadata/livePaneIds';
import { PaneLabelError, type PaneLabelRejection } from '../../../shared/paneLabelRules';
import { ORCH_ROLE_KEY, readOrchRole } from '../../../shared/orchestratorRole';
import { eventBus } from '../../events/EventBus';
import { findWorkspaceIdForPty } from '../../pipe/handlers/hooks.rpc';
import { sendToRenderer } from '../../pipe/handlers/_bridge';
import { PrCiRouter } from '../../metadata/PrCiRouter';
import { PrCiTodos } from '../../metadata/PrCiTodos';
import { PrFixCycles, routeCiFailing } from '../../metadata/PrFixCycles';
import { prFixCycleCap } from '../../metadata/prFixCycleSetting';
import { dispatchNotification } from '../../notification/dispatchNotification';
import type { PrCiEmit } from '../../metadata/PrCiRouter';
import { getWmuxDir } from '../../../daemon/config';
import path from 'node:path';
import os from 'node:os';
import { BOT_EVENT } from '../../../shared/bot';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { startPrGrading } from '../../metadata/prGradeHost';
import { ghPrReviewService } from '../../github/GhPrReviewService';
import { prUrlParts } from '../../../shared/prDragRef';
import { isMainWindowSender } from '../mainWindowSender';
import { PrReviewRouter } from '../../metadata/PrReviewRouter';
import { ghPrService } from '../../github/GhPrService';
import { publishPrOwnerEvent } from '../../deck/prOwnerNotify';
import { clearTurnEvidence, noteBroadcastStatus } from '../../notification/turnEvidence';
import { notifyAgentFirstNamed, notifyAgentRecordDropped } from '../../notification/agentFirstNamed';
import { shellPromptOf } from '../../shellPrompt/shellPromptMirror';
import { idleRiseTracker } from '../../usage/idleRise';

// AO-style CI feedback (owner decision 2026-07-18). Module singletons set at
// registration (they need getWindow for workspace resolution). The poll feeds
// them each pane's PR status; PrCiRouter fires a one-shot `pr.ci` bus event on
// the red transition, PrReviewRouter a `pr.review` per batch of new comments.
// Null until registered, so the exported poll tick stays usable in unit tests
// that don't wire them.
let prCiRouter: PrCiRouter | null = null;
let prReviewRouter: PrReviewRouter | null = null;
// The failing required checks on the panes' PRs, as Inbox to-dos (level
// state beside the edge-triggered router). Null until registered.
let prCiTodos: PrCiTodos | null = null;
let notifyPrCiTodos: () => void = () => undefined;
// Red heads in a row per PR, and the cap that pauses the owner's nudges
// (#1904). Fed every reading, so green, merged or closed resets a count
// whichever pane or tick saw it. Null until registered.
let prFixCycles: PrFixCycles | null = null;
/** Stops grading reported PRs (prGradeHost); null while not started. */
let stopPrGrading: (() => void) | null = null;

/** "Show pull request status" changed: the Inbox lists the to-dos again
 *  (none while it is off). */
export function prCiTodosSettingChanged(): void {
  notifyPrCiTodos();
}

/** The failing required checks on one PR head: the merge lane's read, which
 *  has `isRequired`. Null when it could not be read, or read another head. */
async function readRequiredFailing(cwd: string | undefined, url: string, number: number, headSha: string): Promise<string[] | null> {
  const parts = prUrlParts(url);
  if (!cwd || !parts || parts.number !== number) return null;
  const read = await ghPrReviewService.laneFacts(cwd, `${parts.host}/${parts.owner}/${parts.repo}`, number);
  if (!read.ok) return null;
  const facts = read.value;
  if (facts.headRefOid !== headSha || facts.checksHeadOid !== headSha) return null;
  return facts.checks.filter((c) => c.isRequired === true && (c.bucket === 'fail' || c.bucket === 'cancel')).map((c) => c.name);
}
// The PR each pane's checkout showed on the last poll tick. The PR owner
// nudge re-checks it right before a write (main/deck/fanoutCallerSubmit.ts):
// a pane that has since moved to another branch is not told about the old PR.
// A cwd or branch change drops the proof at once and bumps the pane's
// generation, so a poll lookup that started before the change cannot put the
// old PR back when it lands.
const prByPty = new Map<string, PrStatus>();
const prGeneration = new Map<string, number>();

function invalidatePrProof(ptyId: string): void {
  prByPty.delete(ptyId);
  prGeneration.set(ptyId, (prGeneration.get(ptyId) ?? 0) + 1);
}

/** The PR the pane's checkout showed on the last poll tick, or null. */
export function currentPrOfPty(ptyId: string): { number: number; url: string } | null {
  const pr = prByPty.get(ptyId);
  return pr ? { number: pr.number, url: pr.url } : null;
}

/**
 * Feed one pane's PR observation to the CI router from outside the poll. The
 * workspace settle host does this while the window is hidden (the poll is
 * stopped then), so a CI failure still reaches the deck and wakes a snoozed
 * workspace. The router is edge-triggered per pane, so it never double-emits.
 */
export function notePrCiObservation(ptyId: string, pr: PrStatus | null): void {
  // Before the router: a reading that resets the count lands before a red edge counts.
  prFixCycles?.observe(ptyId, pr);
  if (pr && (pr.state === 'merged' || pr.state === 'closed')) lastCiFailed.delete(pr.url);
  void prCiRouter?.note(ptyId, pr);
}

// The last red reading per open PR, for "Resume nudges" to nudge once.
const lastCiFailed = new Map<string, PrCiEmit>();

// Minimal shape findWorkspaceIdForPty reads from the renderer's workspace.list.
interface WorkspaceListEntry {
  id: string;
  name: string;
  activePtyId?: string | null;
  ptyIds?: string[];
}

/**
 * Last `agentStatus` actually broadcast for a PTY (#935 direction 3),
 * recorded at the one funnel every agentStatus broadcast passes through
 * rather than at each of the half-dozen call sites that construct one
 * (PTYBridge's detector/burst paths, hooks.rpc's turn-boundary + awaiting
 * input broadcasts, DaemonNotificationRouter's arbitrated + replay paths).
 * A withheld status (governed pane — see hooks.rpc's `withholdStatus`) never
 * reaches this map because it never reaches `payload.agentStatus` either: the
 * call site omits the field rather than sending it, so "nothing landed that a
 * later idle clear would need to defer to" falls out of the funnel for free
 * instead of needing a `if (!withheld)` at every site that writes here.
 *
 * Consumed by `PTYBridge`/`DaemonNotificationRouter`'s idle-clear suppression
 * window to tell "a precise status is still standing, defer to it" apart from
 * "a precise status was standing, then a burst's unconditional 'running'
 * clobbered it, so the clear must go through anyway" — a distinction the
 * shared suppression timestamp alone cannot make.
 */
const lastBroadcastAgentStatus = new Map<string, AgentStatus>();
// Companion identity mirror for main-process consumers that must prove a PTY
// still hosts the same agent before writing unattended input. Kept beside the
// status funnel so detector/hook/local/daemon paths cannot drift.
const lastBroadcastAgentName = new Map<string, string>();
// #1463 — PTYs the renderer may still paint 'running' from: a 'running' status
// went out and no settle has withdrawn it since. The renderer keeps such a
// stamp for up to 120 s, through any unmarked idle. Cleared with the rest of
// a PTY's record (clearLastBroadcastAgentStatus) on every pane teardown.
const runningClaimOutstanding = new Set<string>();

/** Whether a 'running' claim went out for this PTY that no settle has withdrawn. */
export function hasOutstandingRunningClaim(ptyId: string): boolean {
  return runningClaimOutstanding.has(ptyId);
}

/** Read side of {@link lastBroadcastAgentStatus} for the idle-clear deferral check. */
export function getLastBroadcastAgentStatus(ptyId: string): AgentStatus | undefined {
  return lastBroadcastAgentStatus.get(ptyId);
}

export function getLastBroadcastAgentName(ptyId: string): string | undefined {
  return lastBroadcastAgentName.get(ptyId);
}

/** Drop a PTY's entry on cleanup, so a reused id never inherits a stale status. */
export function clearLastBroadcastAgentStatus(ptyId: string): void {
  notifyAgentRecordDropped(ptyId);
  idleRiseTracker.notePaneGone(ptyId);
  lastBroadcastAgentStatus.delete(ptyId);
  lastBroadcastAgentName.delete(ptyId);
  runningClaimOutstanding.delete(ptyId);
  clearTurnEvidence(ptyId);
}

/** Test-only: reset between PTYs when a suite reuses the same id across cases. */
export function resetLastBroadcastAgentStatusForTests(): void {
  lastBroadcastAgentStatus.clear();
  lastBroadcastAgentName.clear();
  runningClaimOutstanding.clear();
  clearTurnEvidence();
}

/**
 * Single source for IPC.METADATA_UPDATE outgoing messages. All metadata-like
 * channels (this handler's CWD/git polling, PTYBridge's agent status events,
 * meta.rpc's status/progress RPCs) send through `MetadataUpdatePayload` so
 * the preload + renderer contract has exactly one shape.
 */
export function broadcastMetadataUpdate(
  window: BrowserWindow | null,
  payload: MetadataUpdatePayload,
): void {
  // #935 direction 3: record regardless of whether the send below actually
  // goes out. This mirrors what the call sites did before the funnel existed
  // (the .set() ran right after calling this function, unconditionally) — the
  // record's job is "what status does this component believe is current",
  // not "what the renderer actually received"; a window-less/destroyed
  // window is a transport detail the idle-clear deferral logic doesn't need
  // to know about.
  if (payload.ptyId && payload.agentStatus !== undefined) {
    // Turn evidence for the idle stops of bot workers (turnEvidence.ts).
    noteBroadcastStatus(payload.ptyId, payload.agentStatus, payload.hookKind);
    lastBroadcastAgentStatus.set(payload.ptyId, payload.agentStatus);
  }
  if (payload.ptyId) {
    if (payload.settled === true) runningClaimOutstanding.delete(payload.ptyId);
    else if (payload.agentStatus === 'running') runningClaimOutstanding.add(payload.ptyId);
  }
  // Idle rise (usage/idleRise.ts): which panes had a running turn, and when.
  if (payload.ptyId && (payload.agentStatus !== undefined || payload.agentName !== undefined)) {
    idleRiseTracker.noteStatus(payload.ptyId, payload.agentStatus, payload.agentName);
  }
  if (payload.ptyId && payload.agentName !== undefined) {
    if (payload.agentName) {
      const first = !lastBroadcastAgentName.has(payload.ptyId);
      lastBroadcastAgentName.set(payload.ptyId, payload.agentName);
      if (first) notifyAgentFirstNamed(payload.ptyId);
    } else lastBroadcastAgentName.delete(payload.ptyId);
  }
  if (!window || window.isDestroyed()) return;
  window.webContents.send(IPC.METADATA_UPDATE, payload);
}

/**
 * Whether the 5 s metadata poll should run for this window right now.
 *
 * Metadata (git branch, listening ports, PR badge) is purely cosmetic and
 * only matters for a UI the user can actually see. When the window is hidden
 * to tray or minimized, the per-PTY git / `gh` / `/proc` work the poll drives
 * is the dominant idle cost on the main process for a UI nobody is looking at.
 * Skipping it then makes a backgrounded wmux go quiet; the next visible tick
 * (≤5 s after the window returns) refreshes everything, so staleness is
 * bounded. Mirrors UsagePoller's hidden-window cost control.
 */
export function shouldPollMetadata(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false;
  if (win.webContents.isLoading()) return false;
  // Shared with the #882 viewer-visibility report so the two definitions of
  // "the window is on screen" cannot drift apart. The loading check above stays
  // local: a loading renderer is a reason not to poll it for cosmetics, but not
  // a reason to tell the daemon nobody can see the window.
  return isWindowDisplayed(win);
}

const collector = new MetadataCollector();

// Track CWD per ptyId (updated via OSC 7, prompt detection, or initial registration)
const cwdMap = new Map<string, string>();

// Track git branch per ptyId. X1: fed by the fs.watch GitContextWatcher
// (daemon broadcast → WorkspaceContextRouter, or localContextWatch in local
// mode); OSC 7727 shell integration also still writes here.
const branchMap = new Map<string, string>();

// Panes the watcher knows have no branch (cwd outside any repo, watched for a
// `.git` appearing). With branchMap this keeps the watcher's three answers
// apart: a branch, known absent, and unknown (in neither: no watcher event
// yet, or a failed read). Only unknown falls back to exec-ing git.
const branchKnownAbsent = new Set<string>();

// X1 — linked-worktree flag per ptyId (same watcher as branchMap).
const worktreeMap = new Map<string, boolean>();

// X1 — PID-tree-scoped listening ports per ptyId, fed by PortWatcher.
// Replaces the old machine-global Get-NetTCPConnection scan that showed the
// same first-20 ports on every workspace.
const portsMap = new Map<string, number[]>();

// X1 — local-mode hook: GitContextWatcher needs to re-resolve the repo on
// every cwd change, and updateCwd() is the single funnel both PTY modes
// already call. Daemon mode registers nothing here (the daemon process owns
// the watcher); local mode registers via localContextWatch.
type CwdListener = (ptyId: string, cwd: string) => void;
const cwdListeners = new Set<CwdListener>();
export function onCwdUpdate(listener: CwdListener): () => void {
  cwdListeners.add(listener);
  return () => { cwdListeners.delete(listener); };
}

/**
 * Build the poll/request payload for one PTY from the watcher-fed caches.
 * `gh` PR resolution rides the 5 min PrStatusCache TTL, so including it on
 * the 5 s tick costs one subprocess per repo per TTL window.
 */
async function buildMetadataPayload(ptyId: string): Promise<MetadataUpdatePayload | null> {
  const cwd = cwdMap.get(ptyId);
  if (!cwd) return null;
  const generation = prGeneration.get(ptyId) ?? 0;
  // Watcher/shell-integration branch wins, and a watcher-known "no branch"
  // is final. Exec git (behind MetadataCollector's per-directory cache) only
  // when the watcher has no answer, so a session that predates the watcher
  // (or a failed read) still resolves.
  const gitBranch = branchMap.get(ptyId)
    ?? (branchKnownAbsent.has(ptyId) ? '' : (await collector.getGitBranch(cwd)) ?? '');
  const payload: MetadataUpdatePayload = { ptyId, cwd, gitBranch };
  // Rides every poll so a renderer that reloaded gets a waiting shell prompt back.
  payload.shellPrompt = shellPromptOf(ptyId);
  const isWorktree = worktreeMap.get(ptyId);
  if (isWorktree !== undefined) payload.gitIsWorktree = isWorktree;
  const ports = portsMap.get(ptyId);
  if (ports !== undefined) payload.listeningPorts = ports;
  if (gitBranch) {
    payload.pr = await prStatusCache.get(cwd, gitBranch);
    // A failed lookup (network, auth, gh missing) says nothing: the pane keeps
    // the PR it last showed on this branch, and a notice queued for it stays.
    if (!payload.pr && prStatusEnabled() && prStatusCache.lookupFailed(cwd, gitBranch)) payload.pr = prByPty.get(ptyId) ?? null;
    // Rides the same 5 s tick behind a 15 s TTL — one git subprocess per
    // repo per TTL window (same cost discipline as the gh cache above).
    payload.gitSync = await gitSyncStatusCache.get(cwd);
  } else {
    payload.pr = null;
    payload.gitSync = null;
  }
  // The folder or the branch changed while this waited, and the window was
  // told: read again, so that neither the old name nor its PR comes after it.
  if ((prGeneration.get(ptyId) ?? 0) !== generation) return buildMetadataPayload(ptyId);
  return payload;
}

// app-weight P1-2 — last-payload diff for the 5 s poll. Key = ptyId, value =
// JSON of the last payload actually SENT (buildMetadataPayload constructs
// fields in a fixed order and they are primitives/arrays/plain objects, so
// plain JSON.stringify equality is stable). Skipping identical payloads stops
// the renderer's per-pane immer store commit at idle (`shallowCopy` in
// profiles). Scoped to the poll ONLY: METADATA_REQUEST and the event-driven
// broadcastMetadataUpdate call sites elsewhere are never suppressed. The map
// is rebuilt from live panes each tick, so entries for closed panes are
// pruned automatically (leak-free without a separate cleanup hook).
// Known, accepted duplicate: an event-driven broadcast (OSC cwd etc.) does
// not update this cache, so the next poll tick re-sends once — self-healing
// and still strictly better than the old every-tick broadcast.
let lastPolledPayloads = new Map<string, string>();

/** Reset the poll dedup cache. Called on (re)registration: a recreated
 *  window's renderer starts with empty state, and a stale cache would
 *  suppress the first poll payload it actually needs (GLM review, PR #471).
 *  Cost: one duplicate burst per re-registration. */
export function resetMetadataPollCache(): void {
  lastPolledPayloads = new Map();
}

/**
 * Reset the poll cache whenever `win` (re)loads its renderer. A reloaded
 * renderer starts with empty per-pane state, and the poll only re-sends
 * changed payloads: without this, only the active pane's metadata came back
 * (the renderer pulls that one itself), and the PR owner nudge could not
 * address any other pane's PR until its payload happened to change.
 */
export function resetPollCacheOnRendererLoad(win: Pick<BrowserWindow, 'webContents'>): void {
  win.webContents.on('did-finish-load', resetMetadataPollCache);
}

/**
 * One tick of the metadata poll. Exported for unit tests; production calls it
 * from the 5 s interval in registerMetadataHandlers.
 */
export async function runMetadataPollTick(
  ptyManager: PTYManager,
  win: BrowserWindow,
  localPtyOwnership: boolean,
): Promise<void> {
  const nextPayloads = new Map<string, string>();
  for (const [ptyId] of cwdMap) {
    const instance = ptyManager.get(ptyId);
    if (localPtyOwnership && !instance) {
      cwdMap.delete(ptyId);
      branchMap.delete(ptyId);
      branchKnownAbsent.delete(ptyId);
      worktreeMap.delete(ptyId);
      portsMap.delete(ptyId);
      prCiRouter?.forget(ptyId);
      prReviewRouter?.forget(ptyId);
      prCiTodos?.forget(ptyId);
      prByPty.delete(ptyId);
      continue;
    }

    // On Linux/macOS, try reading /proc/PID/cwd for live CWD detection
    if (instance && process.platform !== 'win32') {
      try {
        const liveCwd = await fs.promises.readlink(`/proc/${instance.process.pid}/cwd`);
        if (liveCwd && liveCwd !== cwdMap.get(ptyId)) {
          updateCwd(ptyId, liveCwd);
        }
      } catch { /* not available on macOS without /proc */ }
    }

    // Of the branch the pane is on now (it reads again when that changed).
    const payload = await buildMetadataPayload(ptyId);
    if (!payload) continue;
    if (payload.pr && typeof payload.pr.number === 'number' && payload.pr.url) {
      prByPty.set(ptyId, payload.pr);
    } else {
      prByPty.delete(ptyId);
    }
    // AO-style CI + review feedback: fire-and-forget — both routers are
    // edge/watermark-triggered and never throw, so they must not gate the
    // metadata broadcast below.
    // With "Show pull request status" off no PR was looked up: a null here is
    // not "the PR is gone", so the routers keep what they last knew.
    // Nor is a null from a failed lookup, where no PR was known before.
    const lookupFailed = !payload.pr && !!payload.cwd && !!payload.gitBranch && prStatusCache.lookupFailed(payload.cwd, payload.gitBranch);
    if (prStatusEnabled() && !lookupFailed) {
      notePrCiObservation(ptyId, payload.pr ?? null);
      prCiTodos?.note(ptyId, payload.pr ?? null);
      if (payload.cwd) void prReviewRouter?.note(ptyId, payload.cwd, payload.pr ?? null);
    }
    const serialized = JSON.stringify(payload);
    // First payload for a pane always sends (no cache entry); a value that
    // reverts after a change also sends (cache holds the last SENT payload).
    if (serialized !== lastPolledPayloads.get(ptyId)) {
      broadcastMetadataUpdate(win, payload);
    }
    nextPayloads.set(ptyId, serialized);
  }
  lastPolledPayloads = nextPayloads;
}

/** PR router cadence while the window is hidden (the full poll is paused). */
export const HIDDEN_PR_TICK_MS = 60_000;
/** The review router reads gh on every call it is not throttled for, so while
 *  hidden it is fed only once per PrStatusCache TTL. */
export const HIDDEN_PR_REVIEW_MS = 5 * 60_000;
let lastHiddenPrTickAt = Number.NEGATIVE_INFINITY;
let lastHiddenReviewAt = Number.NEGATIVE_INFINITY;
/** Panes whose PR this hidden stretch saw merged or closed: nothing left to
 *  route, so no more PR reads for them until the window is shown again. */
const hiddenPrSettled = new Set<string>();

/**
 * While the window is hidden: keep only the PR routers going, so a CI result,
 * a review or a conflict still reaches the pane that owns the PR. Only panes
 * whose PR is already known; the PR status comes through PrStatusCache (a gh
 * call only past its 5 min TTL), with no branch lookup, ports or broadcast.
 * Nothing at all when no pane has a PR. Exported for unit tests.
 */
export async function runHiddenPrTick(now: number = Date.now()): Promise<void> {
  if (prByPty.size === 0 || now - lastHiddenPrTickAt < HIDDEN_PR_TICK_MS) return;
  lastHiddenPrTickAt = now;
  const feedReview = now - lastHiddenReviewAt >= HIDDEN_PR_REVIEW_MS;
  if (feedReview) lastHiddenReviewAt = now;
  for (const ptyId of [...prByPty.keys()]) {
    if (hiddenPrSettled.has(ptyId)) continue;
    const cwd = cwdMap.get(ptyId);
    const branch = branchMap.get(ptyId);
    if (!cwd || !branch) continue;
    const pr = await prStatusCache.get(cwd, branch);
    // A PR that changed or vanished is left to the visible poll: it owns the
    // pane's PR proof, and the owner nudge can only address the PR it shows.
    const known = prByPty.get(ptyId);
    if (!pr || !known || pr.number !== known.number || pr.url !== known.url) continue;
    if (pr.state === 'merged' || pr.state === 'closed') hiddenPrSettled.add(ptyId);
    notePrCiObservation(ptyId, pr);
    prCiTodos?.note(ptyId, pr);
    if (feedReview) void prReviewRouter?.note(ptyId, cwd, pr);
  }
}

export function registerMetadataHandlers(
  ptyManager: PTYManager,
  getWindow: () => BrowserWindow | null,
  // X1: in daemon mode, PTYs live in the daemon — `ptyManager.get()` is
  // empty for every daemon session, and the historical unconditional prune
  // wiped cwdMap within one tick of registration (which is why the 5 s poll
  // never produced metadata on the default production path). Liveness-prune
  // only when this process actually owns the PTYs; daemon-session cleanup
  // is event-driven via WorkspaceContextRouter's session:died/destroyed.
  opts: { localPtyOwnership?: boolean } = {},
): () => void {
  const localPtyOwnership = opts.localPtyOwnership !== false;

  // AO-style CI feedback router. Resolver: cache-free workspace.list round-trip
  // (a red transition is rare, so one lookup per fire is negligible); an
  // unresolved pty drops the event (workspace isolation). Sink: eventBus, whose
  // deck subscription routes pr.ci → the event-push coalescer.
  const resolvePtyWorkspace = async (ptyId: string): Promise<string | null> => {
    try {
      const result = await sendToRenderer(getWindow, 'workspace.list');
      if (!Array.isArray(result)) return null;
      return findWorkspaceIdForPty(ptyId, result as WorkspaceListEntry[]);
    } catch {
      return null;
    }
  };
  // Every PR sink also tells the pane that owns the PR when its workspace has
  // no brain (main/deck/prOwnerNotify.ts) — the bus events stay as they were.
  const toOwner = (
    kind: Parameters<typeof publishPrOwnerEvent>[0]['kind'],
    e: { workspaceId: string; prNumber: number; url: string; headSha?: string; episode?: string },
  ): void =>
    publishPrOwnerEvent({
      workspaceId: e.workspaceId, prNumber: e.prNumber, url: e.url, kind,
      ...(e.headSha ? { headSha: e.headSha } : {}),
      ...(e.episode ? { episode: e.episode } : {}),
    });
  // A red reading's nudge: the bus event a brain workspace reads, and the
  // owner pane's line. Past the fix-cycle cap neither happens (PrFixCycles).
  const nudgeCi = (e: PrCiEmit, cancelled = false): void => {
    eventBus.emit({
      type: 'pr.ci',
      workspaceId: e.workspaceId,
      ptyId: e.ptyId,
      prNumber: e.prNumber,
      url: e.url,
      checks: 'failing',
      ...(cancelled ? { cancelled: true as const } : {}),
    });
    toOwner(cancelled ? 'pr.checks_cancelled' : 'pr.ci_failed', e);
  };
  lastCiFailed.clear();
  notifyPrCiTodos = () => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.PR_CI_TODOS_CHANGED);
  };
  prFixCycles = new PrFixCycles({
    file: path.join(getWmuxDir(), 'pr-fix-cycles.json'),
    cap: prFixCycleCap,
    enabled: prStatusEnabled,
    changed: () => notifyPrCiTodos(),
    log: (message) => console.warn(message),
  });
  const fixCycles = prFixCycles;
  prCiRouter = new PrCiRouter(
    resolvePtyWorkspace,
    (e) => {
      // A reply that lands after this registration was torn down (a daemon
      // reconnect registers again) must not count into, or write, the store.
      if (prFixCycles !== fixCycles) return;
      lastCiFailed.set(e.url, e);
      if (lastCiFailed.size > 200) lastCiFailed.delete(lastCiFailed.keys().next().value as string);
      routeCiFailing(fixCycles, e, {
        nudge: (x) => nudgeCi(x),
        // No pane line: the owner is asked, once per head.
        escalate: (x) => {
          const cycles = fixCycles.state(x.url)?.cycles ?? prFixCycleCap();
          dispatchNotification(getWindow(), x.ptyId, {
            title: `PR #${x.prNumber} is still failing`,
            body: `Failing pushes in a row: ${cycles}. wmux no longer tells the agent about it; it is in your Inbox.`,
            type: 'warning',
            category: 'system',
            workspaceId: x.workspaceId,
          });
        },
      });
    },
    (e) => toOwner('pr.checks_passed', e),
    // Not a failed push: no fix cycle is counted. A PR whose nudges are paused stays quiet.
    (e) => {
      if (prFixCycles !== fixCycles) return false;
      // The last reading is no failure any more: "Resume nudges" must not say so.
      lastCiFailed.delete(e.url);
      if (fixCycles.state(e.url)?.paused) return false;
      nudgeCi(e, true);
      return true;
    },
  );
  prCiTodos = new PrCiTodos(
    ({ ptyId, url, number, headSha }) => readRequiredFailing(cwdMap.get(ptyId), url, number, headSha),
    () => notifyPrCiTodos(),
    prStatusEnabled,
    Date.now,
    fixCycles,
  );
  // Done means green: the PRs a task's report names are graded after it, and
  // the "ready for review" line held for them is decided by those reads (the
  // watches this start re-arms for pending grades included). Switching pull
  // request status off sends every held line; a stop sends nothing, the held
  // lines are kept (deck/reviewNudgeHold.ts).
  const todos = prCiTodos;
  stopPrGrading?.();
  const stopGrading = startPrGrading({
    onTransition: (fn) => getTaskLedger().onTransition(fn),
    recordPrGrade: (id, url, grade) => getTaskLedger().recordPrGrade(id, url, grade),
    // The owner/repo come from the URL; gh only needs a folder to run in.
    laneFacts: (key, n) => ghPrReviewService.laneFacts(os.homedir(), key, n),
    enabled: prStatusEnabled,
    red: (pr) => { if (prCiTodos === todos) todos.noteGraded(pr); },
    notRed: (url) => { if (prCiTodos === todos) todos.dismissGraded(url); },
    rows: () => getTaskLedger().list({}),
    botTaskChanged: () => {
      const win = getWindow();
      if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, { type: 'bots-changed' });
    },
    observe: (taskId, url, verdict) => reviewNudgeHolds.observed(taskId, url, verdict),
    log: (message) => console.warn(message),
  });
  const offTurnedOff = onPrStatusTurnedOff(() => reviewNudgeHolds.releaseAll());
  stopPrGrading = () => {
    offTurnedOff();
    stopGrading();
  };
  ipcMain.removeHandler(IPC.PR_CI_TODOS_LIST);
  ipcMain.handle(IPC.PR_CI_TODOS_LIST, wrapHandler(IPC.PR_CI_TODOS_LIST, async (event) => {
    if (!isMainWindowSender(event, getWindow())) return [];
    return prCiTodos?.list() ?? [];
  }));
  // "Resume nudges": the count starts over and the owner is nudged once
  // about the current red head, with the usual line. "Dismiss": the count
  // starts over, no nudge.
  ipcMain.removeHandler(IPC.PR_CI_TODO_RESUME);
  ipcMain.handle(IPC.PR_CI_TODO_RESUME, wrapHandler(IPC.PR_CI_TODO_RESUME, async (event, url: unknown) => {
    if (!isMainWindowSender(event, getWindow()) || typeof url !== 'string') return false;
    const paused = fixCycles.resume(url);
    if (!paused) return false;
    // Only for the head that paused it, while this session saw it red.
    const last = lastCiFailed.get(url);
    if (last && last.headSha === paused.headSha) nudgeCi(last);
    return true;
  }));
  ipcMain.removeHandler(IPC.PR_CI_TODO_DISMISS);
  ipcMain.handle(IPC.PR_CI_TODO_DISMISS, wrapHandler(IPC.PR_CI_TODO_DISMISS, async (event, url: unknown) => {
    if (!isMainWindowSender(event, getWindow()) || typeof url !== 'string') return false;
    const graded = todos.dismissGraded(url);
    return fixCycles.dismiss(url) || graded;
  }));
  // Slice 2: new review comments on a pane's PR → `pr.review`. Rides the
  // GhPrService caches (30 s list TTL + updatedAt-keyed detail), throttled
  // per pane inside the router.
  prReviewRouter = new PrReviewRouter(
    ghPrService,
    resolvePtyWorkspace,
    (e) => {
      eventBus.emit({
        type: 'pr.review',
        workspaceId: e.workspaceId,
        ptyId: e.ptyId,
        prNumber: e.prNumber,
        url: e.url,
        count: e.count,
        author: e.author,
        snippet: e.snippet,
      });
      // Only someone else's words wake the pane: not the PR author's own
      // comments, not bots.
      if (e.fromOthers > 0) toOwner('pr.review_comment', e);
    },
    Date.now,
    // Slice 3: merge-conflict edge, riding the same throttled read.
    (e) => {
      eventBus.emit({
        type: 'pr.conflict',
        workspaceId: e.workspaceId,
        ptyId: e.ptyId,
        prNumber: e.prNumber,
        url: e.url,
      });
      toOwner('pr.merge_conflict', e);
    },
  );

  // Handle metadata request from renderer
  ipcMain.removeHandler(IPC.METADATA_REQUEST);
  ipcMain.handle(IPC.METADATA_REQUEST, wrapHandler(IPC.METADATA_REQUEST, async (_event: Electron.IpcMainInvokeEvent, ptyId: string) => {
    const payload = await buildMetadataPayload(ptyId);
    if (!payload) return {};
    // Also broadcast (codex review, PR #471): the poll dedup never re-sends
    // an unchanged payload, but the renderer applies exclusive context
    // (cwd/git/PR) only from the surface that is ACTIVE at receipt time —
    // so a pane switch pulls via this request and the broadcast feeds the
    // renderer's normal METADATA_UPDATE apply path. Requests are explicitly
    // exempt from the dedup cache.
    const win = getWindow();
    if (win && !win.isDestroyed()) broadcastMetadataUpdate(win, payload);
    const rest = { ...payload };
    delete rest.ptyId;
    return rest;
  }));

  // P2 bootstrap (checklist C): MetadataStore.hydrate emits no events, so the
  // renderer's volatile paneLabel mirror is empty after a restart. The renderer
  // pulls this snapshot once on mount to seed labels for already-labeled panes;
  // live renames then flow via the pane.metadata.changed relay.
  ipcMain.removeHandler(IPC.METADATA_SNAPSHOT);
  ipcMain.handle(IPC.METADATA_SNAPSHOT, wrapHandler(IPC.METADATA_SNAPSHOT, async () => {
    // Seed BOTH the label and the orchestrator-role mirrors on mount. The
    // boot-time push (index.ts) can land before useNotificationListener
    // subscribes, so this pull is the reliable complement — and it must carry
    // role too, or a persisted role stays invisible after restart until the
    // next metadata change (CodeRabbit review). Include a pane if it has EITHER
    // a label or a role; send '' for the absent field. Non-empty gate matches
    // the live relay so a cleared value never resurrects from the snapshot.
    return metadataStore.snapshot().entries
      .map((e) => ({
        paneId: e.paneId,
        label: typeof e.metadata.label === 'string' ? e.metadata.label : '',
        role: readOrchRole(e.metadata.custom) ?? '',
      }))
      .filter((e) => e.label.length > 0 || e.role.length > 0);
  }));

  // P2 GUI pane rename: the renderer is the only non-MCP writer of pane labels.
  // Route through MetadataStore (the sole authority) so the rename persists
  // (metadata.json) and relays to every renderer via pane.metadata.changed.
  ipcMain.removeHandler(IPC.METADATA_SET);
  ipcMain.handle(IPC.METADATA_SET, wrapHandler(IPC.METADATA_SET, async (
    _event: Electron.IpcMainInvokeEvent,
    paneId: string,
    workspaceId: string,
    label: string,
  ): Promise<{ ok: true } | { ok: false; code: PaneLabelRejection; error: string }> => {
    const livePaneIds = typeof label === 'string' && label.trim().length > 0
      ? await fetchLivePaneIds(getWindow)
      : undefined;
    try {
      metadataStore.set(paneId, { label }, { workspaceId, ...(livePaneIds && { livePaneIds }) });
    } catch (err) {
      // A policy rejection is an answer for the rename field, not a failure:
      // return its code so the UI can say why instead of silently reverting.
      if (err instanceof PaneLabelError) return { ok: false, code: err.code, error: err.message };
      throw err;
    }
    return { ok: true };
  }));

  // Fleet dropdown → set a pane's operator-assigned orchestrator role. Writes
  // custom['orchestrator.role'] through the SAME MetadataStore authority as the
  // MCP pane_set_metadata tool (custom deep-merge, so a role write never clobbers
  // the pane's label or other tools' custom keys), so it persists (metadata.json)
  // and relays to every renderer + the orchestrator via pane.metadata.changed.
  // An empty string is the "unassigned" sentinel (additive merge has no
  // delete-one-key op); readOrchRole normalizes '' → undefined on read.
  ipcMain.removeHandler(IPC.METADATA_SET_ROLE);
  ipcMain.handle(IPC.METADATA_SET_ROLE, wrapHandler(IPC.METADATA_SET_ROLE, async (
    _event: Electron.IpcMainInvokeEvent,
    paneId: string,
    workspaceId: string,
    role: string,
  ) => {
    metadataStore.set(paneId, { custom: { [ORCH_ROLE_KEY]: role } }, { workspaceId, mergeMode: 'merge' });
    return { ok: true };
  }));

  // Fresh dedup cache per registration — see resetMetadataPollCache.
  resetMetadataPollCache();

  // Periodic metadata polling (every 5 seconds). Re-entrancy guard
  // (CodeRabbit, PR #471): buildMetadataPayload awaits git/PR work that can
  // outlast the interval under load, and an older tick's final cache swap
  // would overwrite a newer tick's snapshot — a stale cache entry could then
  // suppress a legitimate change. Overlapping ticks are skipped (the next
  // 5 s tick covers), same discipline as snapshotRunner's `running` flag.
  let pollRunning = false;
  const pollingInterval = setInterval(async () => {
    if (pollRunning) return;
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    const visible = shouldPollMetadata(win);
    // Hidden (and loaded): only the PR routers, at their own slow cadence.
    if (!visible && win.webContents.isLoading()) return;
    pollRunning = true;
    try {
      if (visible) {
        hiddenPrSettled.clear();
        await runMetadataPollTick(ptyManager, win, localPtyOwnership);
      }
      else await runHiddenPrTick();
    } finally {
      pollRunning = false;
    }
  }, 5000);

  // cleanup 함수 반환 — 앱 종료 시 호출
  return () => {
    clearInterval(pollingInterval);
    ipcMain.removeHandler(IPC.METADATA_REQUEST);
    ipcMain.removeHandler(IPC.METADATA_SNAPSHOT);
    ipcMain.removeHandler(IPC.METADATA_SET);
    ipcMain.removeHandler(IPC.METADATA_SET_ROLE);
    ipcMain.removeHandler(IPC.PR_CI_TODOS_LIST);
    ipcMain.removeHandler(IPC.PR_CI_TODO_RESUME);
    ipcMain.removeHandler(IPC.PR_CI_TODO_DISMISS);
    prFixCycles?.flush();
    prFixCycles = null;
    stopPrGrading?.();
    stopPrGrading = null;
    prCiTodos = null;
    notifyPrCiTodos = () => undefined;
  };
}

export function updateCwd(ptyId: string, cwd: string): void {
  if (cwdMap.get(ptyId) !== cwd) invalidatePrProof(ptyId);
  cwdMap.set(ptyId, cwd);
  for (const listener of cwdListeners) {
    try { listener(ptyId, cwd); } catch { /* listener errors must not break PTY flow */ }
  }
}

export function removeCwd(ptyId: string): void {
  cwdMap.delete(ptyId);
  prCiRouter?.forget(ptyId);
  prCiTodos?.forget(ptyId);
  invalidatePrProof(ptyId);
}

export function updateBranch(ptyId: string, branch: string): void {
  if (branchMap.get(ptyId) !== branch) invalidatePrProof(ptyId);
  branchMap.set(ptyId, branch);
  branchKnownAbsent.delete(ptyId);
}

/** Forget the pane's branch: the poll asks git again (unknown). */
export function removeBranch(ptyId: string): void {
  if (branchMap.has(ptyId)) invalidatePrProof(ptyId);
  branchMap.delete(ptyId);
  branchKnownAbsent.delete(ptyId);
}

/** The watcher knows the pane has no branch: the poll reports none and
 *  spawns no git for it until a branch or a forget arrives. */
export function markBranchAbsent(ptyId: string): void {
  removeBranch(ptyId);
  branchKnownAbsent.add(ptyId);
}

export function getCwd(ptyId: string): string | undefined {
  return cwdMap.get(ptyId);
}

/** The folders of all panes, known here also while the daemon does not answer. */
export function paneFolders(): string[] {
  return [...cwdMap.values()];
}

export function getBranch(ptyId: string): string | undefined {
  return branchMap.get(ptyId);
}

// ── X1 watcher-fed caches ──

export function updateWorktree(ptyId: string, isWorktree: boolean): void {
  worktreeMap.set(ptyId, isWorktree);
}

export function removeWorktree(ptyId: string): void {
  worktreeMap.delete(ptyId);
}

export function updatePorts(ptyId: string, ports: number[]): void {
  portsMap.set(ptyId, ports);
}

export function removePorts(ptyId: string): void {
  portsMap.delete(ptyId);
}

export function getPorts(ptyId: string): number[] | undefined {
  return portsMap.get(ptyId);
}
