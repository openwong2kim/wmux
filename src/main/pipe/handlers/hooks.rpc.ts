// hooks.signal RPC handler.
//
// Receives an AgentSignal envelope from `integrations/<agent>/bin/wmux-bridge.mjs`
// (or any future bridge), resolves cwd → ptyId via workspace.list, then
// hands off to HookSignalRouter for dedup. On 'emit' decisions, calls
// sendNotification so the renderer fan-out (toast/sound/ring/etc.) fires.
//
// Authentication is handled at the PipeServer layer (see PipeServer.ts —
// every connection must present WMUX_AUTH_TOKEN read from ~/.wmux-auth-token).
// By the time a request reaches this handler, the caller is trusted.
//
// ASCII flow:
//
//   Claude Code Stop event
//      │
//      ▼
//   integrations/claude/bin/wmux-bridge.mjs
//      │ reads ~/.wmux-auth-token, opens main pipe
//      │ sends RPC: hooks.signal { kind, agent, cwd, ts, payload, ... }
//      ▼
//   PipeServer.verifyAuth → ok
//      │
//      ▼
//   RpcRouter.dispatch('hooks.signal') → THIS HANDLER
//      │ 1. isAgentSignal(params) validate
//      │ 2. meter.recordSignal(agent, fireTs) — workspace-match-agnostic
//      │    (Codex P1#2: surface plugin health even for cwds outside any
//      │    wmux workspace)
//      │ 2b. M1: daemon connected → relay to `daemon.hooks.signal` and return
//      │    its response. Steps 3+ are the daemon-unreachable fallback.
//      │ 3. resolve cwd → {workspaceId, ptyId} via workspace.list
//      │ 4. meter.recordWorkspaceMatch(ptyId != null) — separate counter
//      │ 5. if matched: forward token usage, run dedup, emit notification
//      │    if not matched: respond with no-workspace-match
//      ▼
//   Response: { ok: true } or { ok: false, reason: '...' }
//
// Separately, registerHooksRpc subscribes to meter.onStatsChange and
// pushes LatencyStats snapshots to the renderer via
// IPC.SIGNAL_HEALTH_UPDATE (1Hz throttle). The renderer feeds them into
// uiSlice.setHookSignalHealth for the Settings → Claude integration card.

import { isInternalForkPayload } from '../../../shared/hooks/internalFork';
import type { BrowserWindow } from 'electron';
import type { RpcRouter } from '../RpcRouter';
import { sendToRenderer } from './_bridge';
import { dispatchNotification } from '../../notification/dispatchNotification';
import { clearEscapeKey } from '../../notification/idleSuppression';
import { broadcastMetadataUpdate } from '../../ipc/handlers/metadata.handler';
import { DEFAULT_DEDUP_WINDOW_MS, type HookSignalRouter } from '../../hooks/HookSignalRouter';
import { HookFloodMeter, describeHookFlood } from '../../hooks/HookFloodMeter';
import { eventBus } from '../../events/EventBus';
import { starPromptSessions } from '../../notification/starPromptSessions';
import { IPC, dataSuffix } from '../../../shared/constants';
import { summarizeActivity } from '../../../shared/activitySummary';
import { assistantPreview, flattenAgentText } from '../../../shared/assistantPreview';
import type { DaemonClient } from '../../DaemonClient';
import { agentSupportsPermissionFlag, type ResumeBinding, type PermissionMode } from '../../../shared/agentResume';
import { readLastAssistantMessage } from '../../claude/lastAssistantMessage';
import { deliverBrainPtyHookSignal } from '../../deck/brainPtyHookBus';
import { getWorkspaceMirror, type WorkspaceMirror } from '../../workspace/WorkspaceMirror';
import { isStaleInterruptedStop, normalizeHookCue, type CompletionAlarm } from '../../../shared/hooks/CompletionAlarm';
import { interruptedStopSettle } from '../../notification/turnSettle';
import { isHookIdentityCandidate } from '../../../shared/hooks/detectorIdentity';
import type { AgentLastMessage } from '../../../shared/events';
import type { NotificationCategory } from '../../../shared/types';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {
  isAgentSignal,
  type AgentSignal,
  type HookSignalResponse,
} from '../../../../integrations/shared/signal-types';
import { agentSlugToDisplay } from '../../../shared/agentIdentity';

type GetWindow = () => BrowserWindow | null;

/** X6 ③: known permission modes, for validating the bridge's payload field. */
const VALID_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'bypassPermissions',
  'acceptEdits',
  'plan',
  'auto',
  'default',
]);

function readPermissionMode(payload: Record<string, unknown>): PermissionMode | undefined {
  const m = payload?.permissionMode;
  return typeof m === 'string' && VALID_PERMISSION_MODES.has(m) ? (m as PermissionMode) : undefined;
}

/**
 * Pull the pane's closing message off the Stop hook's transcript.
 *
 * Wrapped and swallowing: this runs inside the hook's 2s budget, and a
 * transcript that is missing, mid-rotation, or in an unexpected format must
 * degrade to a contentless wake rather than fail the hook.
 */
function readLastAssistantMessageSafely(
  payload: Record<string, unknown>,
): AgentLastMessage | null {
  const p = payload?.transcript_path;
  if (typeof p !== 'string' || !p) return null;
  try {
    return readLastAssistantMessage(p);
  } catch {
    return null;
  }
}

/**
 * The transcript tail a turn-end signal carries, or null when there is none to
 * read. Claude only: the reader parses Claude Code's transcript JSONL, so
 * another agent's `transcript_path` would be a different format at best and
 * pointless main-thread I/O at worst.
 *
 * Exported because M1 gives this signal TWO arrival paths — the local handler
 * below, and `DaemonNotificationRouter` replaying the daemon's hook event —
 * and both must read the same field with the same guards.
 */
export function readStopMessage(signal: AgentSignal): AgentLastMessage | null {
  return signal.kind === 'agent.stop' && signal.agent === 'claude'
    ? readLastAssistantMessageSafely(signal.payload)
    : null;
}

/** Fleet View activity string for an `agent.activity` (PostToolUse) payload. */
export function activityFromSignalPayload(payload: Record<string, unknown> | undefined): string {
  return summarizeActivity(payload?.tool_name, payload?.tool_input);
}

/**
 * The single metadata broadcast a turn BOUNDARY produces, or null when the kind
 * is not a boundary.
 *
 * Codex review catch: PostToolUse populates surfaceActivity (+ its freshness
 * stamp), but nothing ever cleared it. A turn that ends without the final prompt
 * matching the detector (hook-only agents, or any turn once the hook-authority
 * veto suppresses the detector) left Fleet View showing the pane as
 * "running: <last tool>" for the full HOOK_RUNNING_TTL_MS (120s) after the turn
 * was actually done — a stale status that reads as "still working" right when it
 * finished. Cleared on agent.stop (the turn definitively ended) and
 * agent.session_start (fresh session on this ptyId — a previous session's tool
 * label must not leak in). NOT on agent.subagent_stop: a Task-tool subagent
 * finishing happens WITHIN the parent turn, which may still have more tool calls
 * coming, so clearing there would erase live activity. `activity: ''` is the
 * established clear signal (setSurfaceActivity deletes both the string and its
 * freshness timestamp on a falsy value).
 *
 * The same turn boundary also decides the pane's PENDING QUESTION, so both
 * fields ride ONE broadcast — a stop is a single state transition and must not
 * fan out as two IPC messages. `pendingQuestion` lets a poller (`pane_list`, the
 * sidebar) tell "finished" from "blocked on an answer" without reading the
 * terminal, where an agent's printed question is indistinguishable from text
 * pending in its input box. It is written on EVERY stop: a stop that asks
 * nothing CLEARS a question left by an earlier turn, otherwise a pane reads as
 * blocked forever. session_start clears it for the same reason it clears
 * activity.
 *
 * `agentStatus: 'complete'` is hook-authoritative turn completion. A long-lived
 * agent TUI (OpenCode, etc.) is a foreground command the WHOLE time it is open,
 * so the byte-silence heuristic (ActivityMonitor) never flips it to idle — its
 * periodic repaints keep the idle timer perpetually rescheduled — and no precise
 * idle-prompt detector event ever lands. The pane was therefore stuck reporting
 * 'running' forever between turns, both in the fleet badge (via ws metadata /
 * surfaceAgent) and in `pane_list` (surfaceAgent.status), misleading the
 * orchestrator and hiding the finished pane from the heartbeat level review
 * (which only scans attention statuses). 'complete' is an ATTENTION status that
 * outranks the busy-derived 'running' in selectFleetPanes and flows to
 * surfaceAgent for pane_list. A genuinely new turn re-arms 'running' via
 * ActivityMonitor.onActive / a fresh awaiting_input hook, both of which clear
 * this attention entry (setSurfaceAgentStatus drops any non-attention status).
 * session_start is a turn BEGINNING, not an end, so it must not set it.
 *
 * `lastMessage` is the closing message itself, question or not, cut to the
 * phone list's grapheme budget (`assistantPreview`) so a Fleet row and a phone
 * row show the same tail. Written on every boundary like `pendingQuestion`: a
 * boundary with no readable message (another agent, a failed turn, a fresh
 * session) sends '' and clears the previous turn's text rather than leaving it.
 */
export function buildTurnBoundaryMetadata(
  kind: AgentSignal['kind'],
  stopMessage: AgentLastMessage | null,
  leftoverWork = 0,
): { activity: string; pendingQuestion: string; lastMessage: string; lastActivity?: ''; agentStatus?: 'complete' | 'error' } | null {
  if (kind !== 'agent.stop' && kind !== 'agent.session_start' && kind !== 'agent.stop_failure') {
    return null;
  }
  return {
    activity: '',
    // Same flatten as lastMessage (agent-authored, rendered on one line), but
    // not the grapheme cut: the whole question is the point of the row.
    pendingQuestion: stopMessage?.endsWithQuestion ? flattenAgentText(stopMessage.text) : '',
    lastMessage: assistantPreview(stopMessage?.text ?? '') ?? '',
    // A fresh session also drops the retained last-activity line, which a
    // Stop keeps so the finished row can say what the turn did.
    ...(kind === 'agent.session_start' ? { lastActivity: '' as const } : {}),
    // #1096 — a lead stop with background agents still running is not a turn
    // end, so it must not stamp the hook-authoritative completion status: the
    // pane sat on Completed for the whole `Waiting for N background agent(s)`
    // hold. Activity clear + pendingQuestion still apply (the tool label IS
    // stale); the real stop after the hold arrives with leftoverWork 0 and
    // stamps 'complete' as before.
    ...(kind === 'agent.stop' && leftoverWork === 0 ? { agentStatus: 'complete' as const } : {}),
    // A turn killed by an API error is a turn END — the activity label and any
    // pending question are as stale as they are after a Stop — but it finished
    // nothing, so it writes the 'error' attention status instead of 'complete'.
    // Without this the pane kept the amber dot its turn START lit, because the
    // hook that would have cleared it (Stop) never fires on this path.
    ...(kind === 'agent.stop_failure' ? { agentStatus: 'error' as const } : {}),
  };
}

/**
 * Per-key leading-edge throttle: the first call for a key passes and stamps,
 * everything inside `windowMs` after it is dropped. No timers and no per-key
 * sweep — the only residue is a `number` per key, cleared wholesale by `clear()`.
 *
 * Shared by the two activity paths (this handler and DaemonNotificationRouter's
 * replay) so a pane's Fleet View activity line is rate-limited the same way
 * whichever one serves it.
 */
export function createLeadingEdgeThrottle(
  windowMs: number,
  now: () => number = Date.now,
): { allow(key: string): boolean; clear(): void } {
  const lastAt = new Map<string, number>();
  return {
    allow(key: string): boolean {
      const at = now();
      if (at - (lastAt.get(key) ?? 0) < windowMs) return false;
      lastAt.set(key, at);
      return true;
    },
    clear(): void {
      lastAt.clear();
    },
  };
}

/**
 * X6 ③ (codex P2): durable spool written by MAIN when the daemon.setResumeBinding
 * relay can't land (daemon down / restarting). The bridge already spools when the
 * MAIN pipe is down; this closes the symmetric hole where main is up and resolved
 * the pane but the daemon isn't reachable. Same record shape + ptyId key + atomic
 * temp→rename + don't-replace-newer rule the daemon's ingest expects. Writes under
 * the suffix-aware ~/.wmux dir the daemon actually reads (main owns WMUX_DATA_SUFFIX,
 * unlike the bridge). Best-effort: never throws into the hook path.
 */
function writeMainResumeSpool(ptyId: string, binding: ResumeBinding): void {
  try {
    const dir = path.join(os.homedir(), `.wmux${dataSuffix()}`, 'resume-spool');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safe = String(ptyId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    if (!safe) return;
    const file = path.join(dir, `${safe}.json`);
    const tmp = path.join(dir, `${safe}.${process.pid}.${Date.now()}.json.tmp`);
    const record = {
      ptyId,
      agent: binding.agent,
      sessionId: binding.sessionId,
      cwd: binding.cwd,
      ts: binding.ts,
      ...(binding.permissionMode ? { permissionMode: binding.permissionMode } : {}),
      ...(binding.transcriptPath ? { transcriptPath: binding.transcriptPath } : {}),
    };
    fs.writeFileSync(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    try {
      if (fs.existsSync(file)) {
        const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (typeof existing?.ts === 'number' && existing.ts > record.ts) {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          return;
        }
      }
    } catch { /* replace a corrupt existing spool */ }
    fs.renameSync(tmp, file);
  } catch (err) {
    console.warn(`[hooks.signal] main resume-spool write failed: ${String(err)}`);
  }
}

interface WorkspaceListEntry {
  id: string;
  name: string;
  metadata?: { cwd?: string | null };
  activePtyId?: string | null;
  ptyIds?: string[];
}

/**
 * M1 relay budget. Must stay under the bridge's HOOK_TIMEOUT_MS (2s) so a slow
 * daemon still lets this handler answer before the bridge gives up on us.
 */
export const DAEMON_RELAY_TIMEOUT_MS = 1_500;

/**
 * Forward a hook envelope to the daemon's `daemon.hooks.signal` (M1).
 *
 * After M1 the daemon is the hook-ingest authority: it runs the detector and
 * owns the dedup ledger, so arbitration must happen in ONE process. A new
 * bridge reaches it directly; an OLD bridge (or one whose daemon token is
 * missing) still lands on the main pipe, and this relay puts that signal into
 * the same ledger instead of a second, divergent one in main.
 *
 * The outcome carries three separate facts, because collapsing them is how both
 * of this relay's bugs happened:
 *
 *   `mayProcessLocally` — true ONLY when the request provably never reached a
 *     server. This is the same rule the bridge applies in `shouldTryNextTarget`
 *     ("STOPS when the request was written but never answered"), and main was
 *     not applying it: a 1.5s timeout rejects AFTER the write, so the daemon
 *     may well have ingested and broadcast the signal already. Replaying it
 *     locally then double-fires the notification AND writes a second entry into
 *     a divergent ledger, which corrupts arbitration for the whole turn — worse
 *     than the dropped notification a rare timeout costs.
 *
 *   `canonical` — true only when the daemon returned a response we could
 *     actually read. An unparseable answer is still normalized to `{ok:true}`
 *     so the caller stops, but it is NOT a verdict, so it must not be scored as
 *     one (the workspace-match counter was counting it as a confirmed match).
 *
 *   `response` — the verdict itself, or null when main owns the signal.
 */
export interface HookRelayOutcome {
  response: HookSignalResponse | null;
  mayProcessLocally: boolean;
  canonical: boolean;
}

/** The daemon was never reached; the pre-M1 local path owns this signal. */
const RELAY_NOT_TAKEN: HookRelayOutcome = {
  response: null,
  mayProcessLocally: true,
  canonical: false,
};

/**
 * The DaemonClient rejections that mean "written, but never answered".
 *
 * Enumerated rather than inferred, and the DEFAULT is the safe one — the same
 * posture `shouldTryNextTarget` takes in the bridge, which advances unless it
 * is explicitly told the request was in flight. Getting the default backwards
 * matters: a pre-M1 daemon replies `Unknown method: daemon.hooks.signal`, which
 * DaemonClient surfaces as a throw, and treating THAT as ambiguous would stop
 * main from processing a signal the daemon definitively refused — hooks would
 * go silent for anyone still running an old daemon through an upgrade.
 *
 * Everything not listed here either never reached the socket ('not connected')
 * or came back as a reply, and both are provably not-ingested.
 */
const AMBIGUOUS_RELAY_ERRORS = [
  // No reply inside DAEMON_RELAY_TIMEOUT_MS — the daemon may have ingested it.
  'RPC timeout:',
  // In flight when a shutdown began, or when the socket died under us.
  'DaemonClient disconnecting',
  'DaemonClient disconnected',
] as const;

function isAmbiguousFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return AMBIGUOUS_RELAY_ERRORS.some((needle) => message.includes(needle));
}

export async function relayHookSignalToDaemon(
  client: Pick<DaemonClient, 'isConnected' | 'rpc'> | null,
  signal: AgentSignal,
): Promise<HookRelayOutcome> {
  if (!client || !client.isConnected) return RELAY_NOT_TAKEN;
  let result: unknown;
  try {
    result = await client.rpc(
      'daemon.hooks.signal',
      signal as unknown as Record<string, unknown>,
      { timeoutMs: DAEMON_RELAY_TIMEOUT_MS },
    );
  } catch (err) {
    if (isAmbiguousFailure(err)) {
      // Written but unanswered. Report the failure rather than re-running the
      // signal against main's own ledger.
      console.warn(`[hooks.signal] daemon relay ambiguous, NOT reprocessing locally: ${String(err)}`);
      return {
        response: { ok: false, reason: 'internal-error' },
        mayProcessLocally: false,
        canonical: false,
      };
    }
    console.warn(`[hooks.signal] daemon relay not taken, processing locally: ${String(err)}`);
    return RELAY_NOT_TAKEN;
  }
  if (result && typeof result === 'object' && typeof (result as HookSignalResponse).ok === 'boolean') {
    return { response: result as HookSignalResponse, mayProcessLocally: false, canonical: true };
  }
  return { response: { ok: true }, mayProcessLocally: false, canonical: false };
}

// RCA (2026-05-29 dogfood, bridge.log): the handler used to do a renderer
// `workspace.list` round-trip on EVERY hook signal. PostToolUse fires per
// tool call, so a tool-heavy turn — especially with the window backgrounded
// (Chromium throttles renderer timers/IPC) or the renderer busy flushing a
// large terminal buffer — made every hook's round-trip (sendToRenderer
// default 5s) exceed the bridge's 2s hard timeout. Result: bridge.log floods
// with `timeout` (~11.6% of signals, 94% PostToolUse) and notifications /
// token-tracking silently drop; in the worst bursts the daemon event loop is
// blocked enough that daemon.ping fails 3× and the main-process supervisor
// force-respawns the daemon. The workspace tree changes far less often than
// hooks fire, so we serve a short-TTL cache and coalesce concurrent fetches
// into a single round-trip, and fall back to the last-known list when a
// refresh times out (renderer throttled) rather than dropping the hook.
export const WORKSPACE_LIST_CACHE_TTL_MS = 2_000;
// Keep the per-fetch cap under the bridge's HOOK_TIMEOUT_MS (2s) so a cache
// miss against a slow renderer still returns (stale) before the bridge bails.
const WORKSPACE_LIST_FETCH_TIMEOUT_MS = 1_500;

// Env-routed fast path (Fix B): the longest a peeked (un-refreshed) workspace
// list may be trusted for routing a hook that carries WMUX_PTY_ID. Beyond it,
// the handler falls back to a blocking fetch rather than routing off an
// arbitrarily stale map (codex P0 #3). Comfortably above the TTL so the fast
// path stays hot under normal load (prime() refreshes at ~TTL); only a renderer
// unresponsive for >STALE_TRUST_MS forces the blocking path.
export const STALE_TRUST_MS = 10_000;

// Observability (HookFloodMeter): a hook is "degraded" when its workspace.list
// resolution took longer than this — i.e. it missed the cache and the renderer
// was slow to answer (the flood precursor). Logged in a rolling summary.
const HOOK_DEGRADED_FETCH_MS = 500;
const HOOK_FLOOD_LOG_INTERVAL_MS = 30_000;

// Fleet View activity line (fleet-activity-line-hook.md): PostToolUse
// (`agent.activity`) fires on EVERY tool call, so a tool-heavy turn = many per
// second per agent. We rate-limit the activity broadcast with the MINIMUM
// machinery: a per-ptyId LEADING-EDGE timestamp throttle. On each activity, if
// `now - (lastSent.get(ptyId) ?? 0) >= ACTIVITY_THROTTLE_MS` we broadcast +
// stamp; else we drop. No timers, no EventBus subscription, no process.exited
// sweep — the only residue is a `number` per dead ptyId (microscopic), cleared
// wholesale on handler teardown. (eng-review + adversarial review decision: a
// trailing throttler-instance map would need timers + a leaky sweep for no
// real gain over `tail`'s plain 750ms renderer poll.)
export const ACTIVITY_THROTTLE_MS = 3_000;

/**
 * How often a VETOED detector turn-end may leave an 'internal' trace on the
 * EventBus, per (ptyId, kind). Shared by both veto sites — PTYBridge's local
 * path and DaemonNotificationRouter's daemon path — so the trace rate cannot
 * depend on which one serves the pane.
 *
 * The veto writes no ledger entry, so nothing else collapses these: Claude's
 * status footer is on screen for the whole turn and the detector re-reads it
 * every active cycle, which over the 30-minute authority TTL is enough to crowd
 * the 1024-event ring on its own. One trace a minute answers the only question
 * the trace exists for — "did anything think this pane's turn ended?" — and
 * bounds a governed pane to ≤30 of them per authority window.
 */
export const VETO_TRACE_THROTTLE_MS = 60_000;

/**
 * Register `hooks.signal` on the router. Must be called once at boot
 * (main/index.ts) after both the PipeServer and HookSignalRouter exist.
 *
 * `getWindow` returns the active BrowserWindow so we can:
 *   a) call workspace.list via sendToRenderer to resolve cwd
 *   b) call sendNotification with the resolved ptyId
 *   c) push SIGNAL_HEALTH_UPDATE snapshots
 *
 * Returns an unsubscribe function that detaches the signal-health
 * listener. The caller (main/index.ts) MUST invoke it on shutdown so
 * HMR / test teardown does not leak subscriptions. Idempotent on
 * repeated invocation.
 */
export function registerHooksRpc(
  router: RpcRouter,
  getWindow: GetWindow,
  hookRouter: HookSignalRouter,
  getDaemonClient?: () => DaemonClient | null,
  // M2: fired once per resolved claude `agent.stop`, carrying the workspace that
  // owns the pane. main resolves it to the bound account and hook-gates a usage
  // probe. Kept as a decoupled callback so this handler stays account-agnostic.
  onClaudeTurnEnd?: (workspaceId: string) => void,
  // Main-side WorkspaceMirror (renderer-pushed snapshot of the workspace tree).
  // Consulted FIRST in resolveWorkspacesForSignal so a hook can resolve without
  // any renderer round-trip. Injected (default the singleton) for testability.
  getMirror: () => Pick<WorkspaceMirror, 'peek'> = getWorkspaceMirror,
  // CompletionAlarm — the same verdict gate the daemon applies, mirrored onto
  // this daemon-UNREACHABLE fallback path. Optional: an absent alarm keeps the
  // pre-gate immediate-emit behavior (tests, or a boot ordering gap).
  alarm?: CompletionAlarm,
  // One accepted local, exact-pane liveness signal. Identity only: the
  // receiving PTYBridge rechecks freshness against the detector's boundary.
  onAcceptedHook?: (ptyId: string, signal: AgentSignal) => void,
): () => void {
  const meter = hookRouter.getLatencyMeter();
  // Short-TTL, coalescing cache so a burst of hooks in one turn collapses to
  // a single workspace.list round-trip (see WORKSPACE_LIST_CACHE_TTL_MS note).
  const workspaceCache = createWorkspaceListCache(() => safeListWorkspaces(getWindow));

  // Main-side workspace snapshot the renderer pushes on structural/status
  // change. Resolved once here (the getter returns a stable singleton) so the
  // hot path reads it directly — no renderer round-trip when it can serve.
  const mirror = getMirror();

  // Fleet activity leading-edge throttle. Scoped to this registration (like
  // workspaceCache/floodMeter) so it lives for the handler's lifetime and is
  // cleared wholesale on the returned cleanup (see ACTIVITY_THROTTLE_MS).
  const activityThrottle = createLeadingEdgeThrottle(ACTIVITY_THROTTLE_MS);
  // When each pane's latest UserPromptSubmit landed (see isStaleInterruptedStop).
  const lastPromptAtByPty = new Map<string, number>();
  // Rate limit for the DEDUPED lifecycle tee, keyed `${ptyId}:${kind}`.
  //
  // A 'dedup' decision does not mean "already announced by the detector" — for
  // `agent.stop_failure` the detector cannot write that kind at all (ledger
  // keys include the kind), so the only thing that can produce it is the SAME
  // hook arriving twice: a bridge retry, a duplicated hook registration, a
  // wrapper that fires Stop hooks more than once. The tee publishes on 'dedup'
  // for observability, which turned every one of those retries into another
  // events_poll event for one turn.
  //
  // One window per (pane, kind), matching the ledger's own: a retry lands
  // inside it and collapses, while a genuinely NEW turn's first signal finds
  // the ledger stale and decides 'emit', which is never gated here at all.
  const dedupTeeThrottle = createLeadingEdgeThrottle(DEFAULT_DEDUP_WINDOW_MS);

  // Observability: surface a hook-RPC flood in the main log (postmortem
  // visible) by tallying slow/failed workspace.list resolutions per window.
  const floodMeter = new HookFloodMeter();
  const floodTimer = setInterval(() => {
    const summary = floodMeter.flush(HOOK_FLOOD_LOG_INTERVAL_MS);
    if (!summary) return;
    const { level, message } = describeHookFlood(summary);
    if (level === 'warn') console.warn(message);
    else console.log(message);
  }, HOOK_FLOOD_LOG_INTERVAL_MS);
  // Never keep the process alive for the flood logger.
  floodTimer.unref?.();

  router.register('hooks.signal', async (params): Promise<HookSignalResponse> => {
    // 1. Envelope validation. Reject anything that doesn't match the
    //    canonical shape — bridges from older wmux versions, malformed
    //    JSON survivors, etc.
    if (!isAgentSignal(params)) {
      return { ok: false, reason: 'invalid-envelope' };
    }
    const signal: AgentSignal = params;
    const receivedAt = Date.now();

    // 1b. Brain-pty lane. The `claude-pty` orchestrator brain runs the
    //     interactive Claude Code TUI in its own daemon session and uses this
    //     same bridge as its ONLY turn protocol. Claim those signals here,
    //     above everything else: they must not reach the daemon ledger, the
    //     notification fan-out, or the `agent.lifecycle` tee — that tee feeds
    //     the deck's wake coalescer, so a brain's own Stop would wake the
    //     brain, forever. See deck/brainPtyHookBus.
    //     A claimed signal may come back with a BLOCK — the Stop gate refusing
    //     to let the orchestrator end its turn. It rides this response because
    //     a second, independent hook would race the one that ends the turn.
    //     A claimed prompt-submit may come back with a context line instead
    //     (the HQ brain's view pointer), carried the same way.
    const brainVerdict = deliverBrainPtyHookSignal(signal);
    if (brainVerdict.consumed) {
      if (brainVerdict.block) return { ok: true, block: { reason: brainVerdict.block } };
      if (brainVerdict.additionalContext) return { ok: true, additionalContext: brainVerdict.additionalContext };
      return { ok: true };
    }
    // An unclaimed prompt-submit used to be dropped RIGHT HERE, on the premise
    // that the brain lane was its only emitter, so an unclaimed one meant a
    // brain pty that already died (teardown raced the hook). #1107 broke that
    // premise: the Codex hooks bridge registers UserPromptSubmit on ordinary
    // panes, and it is that pane's ONLY working cue — the bridge deliberately
    // does not map PreToolUse/PostToolUse, and `agent.session_start` normalizes
    // to a `session` cue that RESETS `seenWorking` rather than arming it. So a
    // drop here made CompletionAlarm's turn gate (`!seenWorking` -> drop)
    // swallow the same turn's `agent.stop`, and the pane never announced
    // completion. The daemon path never had this hole: HookIngest feeds the
    // alarm before it branches on kind.
    //
    // The drop is gone rather than relocated because the fall-through already
    // does exactly what it was protecting: `agent.user_prompt_submit` is not an
    // emit kind, so it returns at the `!isEmitKind` branch below — after the
    // alarm feed, and before the ledger write, the EventBus tee and the toast.
    // `buildTurnBoundaryMetadata` returns null for it and the activity
    // broadcast is gated on `agent.activity`, so nothing user-visible fires on
    // the way there. The "Prompt submitted" notification the old comment feared
    // was never reachable from this path.
    //
    // It also stopped the signal from RELAYING: with a healthy daemon, a
    // prompt-submit that arrived on the main pipe was dropped before
    // `relayHookSignalToDaemon` and so never reached the daemon's alarm either.

    // 2. Latency observability runs BEFORE workspace match so that
    //    plugin signals from cwds outside any wmux workspace still
    //    count toward "plugin is alive" (Codex P1#2). The workspace
    //    match outcome is tracked as a separate counter below.
    meter.recordSignal(signal.agent, signal.ts);

    // 2b. M1 relay. The daemon owns hook ingest now (contract §7): when its
    //     client is connected, forward the envelope and return its verdict
    //     verbatim, so a bridge that still targets the MAIN pipe arbitrates
    //     against the same ledger as one that reaches the daemon directly.
    //     Everything below this line is the daemon-UNREACHABLE fallback — the
    //     pre-M1 local path, unchanged. The latency meter is fed above the
    //     relay on purpose: the Settings hook-health card must keep counting
    //     signals that main merely passes through.
    const relay = await relayHookSignalToDaemon(getDaemonClient?.() ?? null, signal);
    if (!relay.mayProcessLocally) {
      const relayed = relay.response ?? { ok: true };
      // Feed the OTHER half of the split counter too. `recordSignal` runs above
      // the relay so pass-through signals still count as "the plugin is alive",
      // but `recordWorkspaceMatch` only ran in the fallback below — so with a
      // healthy daemon (the normal path) `total` climbed while the match rate
      // froze at whatever it was before, which is exactly the conflation the
      // split was introduced to prevent. The daemon already decided this; its
      // verdict is in the response.
      //
      // Only the two outcomes that ARE a resolution answer, and only from a
      // response we could actually read. 'invalid-envelope' and
      // 'internal-error' say nothing about whether a workspace owned the cwd,
      // and a normalized-unknown `{ok:true}` is a "stop here" marker rather
      // than a verdict — scoring either would bias the rate.
      if (relay.canonical) {
        if (relayed.ok) meter.recordWorkspaceMatch(true);
        else if (relayed.reason === 'no-workspace-match') meter.recordWorkspaceMatch(false);
      }
      return relayed;
    }

    // No folder tier here: main holds neither the panes' resume bindings nor
    // their agent pids, so it cannot tell a pane's own session from one started
    // in another terminal in the same folder (the daemon verifies that; see
    // HookIngest verifyGuessedRoute). This path only runs while the daemon is
    // unreachable, so such a signal is dropped instead of guessed, before it
    // costs a renderer round-trip.
    if (!signal.ptyId && !signal.workspaceId) {
      meter.recordWorkspaceMatch(false);
      return { ok: false, reason: 'no-workspace-match' };
    }

    // 3. Resolve signal → ptyId. Env-first (workspaceId/surfaceId from
    //    WMUX_* env vars that wmux PTYManager injects into the shell).
    //    The workspace list comes from a short-TTL coalescing
    //    cache (NOT a fresh round-trip per hook — that flooded the bridge
    //    with 2s timeouts under load; see the cache note above).
    // Env-routed fast path (Fix B) lives in resolveWorkspacesForSignal: an
    // in-pane hook carrying WMUX_PTY_ID routes from a fresh-enough last-known
    // list without a renderer round-trip (that round-trip is exactly what a
    // large-buffer flush storm starves, timing out the bridge's 2s cap). See
    // that function for the topology-stability + bounded-staleness rules.
    const { workspaces, fetchMs, fastPathed } = await resolveWorkspacesForSignal(signal, workspaceCache, mirror);
    floodMeter.record({ degraded: fetchMs > HOOK_DEGRADED_FETCH_MS || !workspaces, fetchMs, fastPathed });
    if (!workspaces) {
      // Record as a miss because we couldn't determine match either
      // way — better than silently skewing the counter to "matched".
      meter.recordWorkspaceMatch(false);
      return { ok: false, reason: 'internal-error' };
    }

    // Still no folder tier for a workspace id that places nothing (see above).
    const ptyId = resolvePtyIdForSignal(signal, workspaces, { byFolder: false });
    meter.recordWorkspaceMatch(ptyId != null);
    if (!ptyId) {
      // No wmux workspace owns this cwd. Bridge fired but the user's
      // Claude Code session is running OUTSIDE any wmux-managed dir.
      // This is expected when Claude is used standalone; we just drop
      // the per-pane notification. Signal health (above) still records.
      return { ok: false, reason: 'no-workspace-match' };
    }

    // The daemon-unreachable twin of HookIngest's drop: an interrupted-turn
    // Stop that lands after the next prompt has no effect at all.
    // A new turn also forgets the last one's Escape (idleSuppression.clearEscapeKey).
    if (signal.kind === 'agent.user_prompt_submit') {
      lastPromptAtByPty.set(ptyId, Date.now());
      clearEscapeKey(ptyId);
    }
    if (isStaleInterruptedStop(signal, lastPromptAtByPty.get(ptyId))) return { ok: true };

    // Hook authority: EVERY resolved bridge signal (emit-class or not —
    // SessionStart and per-tool agent.activity count) marks this pane as
    // hook-governed for this agent. PTYBridge / DaemonNotificationRouter
    // consult isGovernedFor before fanning out detector-sourced
    // notifications: while the bridge is alive, its Stop/awaiting_input
    // signals are canonical and the detector's footer heuristics (which
    // match Claude's ALWAYS-visible status footer and would both re-alert
    // mid-turn and pre-poison the dedup ledger against the real Stop) are
    // notification-suppressed. Detector metadata/status broadcasts are
    // unaffected. See HOOK_AUTHORITY_TTL_MS for staleness.
    hookRouter.touchAuthority(ptyId, signal.agent, Date.now(), true, signal.kind);

    // This fallback keeps the old rule: a Claude PermissionRequest raises the
    // alert. The permission_prompt Notification the daemon raises on instead
    // (#2390) would be a second alert for the same dialog here.
    if (signal.kind === 'agent.awaiting_input' && signal.payload?.['hook_event_name'] === 'Notification') return { ok: true };

    if (signal.ptyId === ptyId && isHookIdentityCandidate(signal)) {
      try {
        onAcceptedHook?.(ptyId, signal);
      } catch (err) {
        // Identity enrichment cannot fail the canonical hook processing.
        console.warn(`[hooks.signal] detector identity update failed: ${String(err)}`);
      }
    }

    // X6 ③: persist the resume binding for session-LIFECYCLE kinds. This runs
    // BEFORE the isEmitKind gate below, which drops SessionStart for the
    // notification path — but SessionStart is a key live-capture point (the
    // earliest the origin id is known). Fire-and-forget: the daemon does the
    // durable saveImmediate, and the hook's 2s budget must never block on it.
    // agentSessionId is the #12235-safe origin id (transcript basename) the
    // bridge derived; cwd + permissionMode complete the binding (F5/F7).
    //
    // Only for a pane-EXACT route (#1523): this fallback cannot see the pane's
    // current binding, so a workspace/cwd guess could replace another agent's
    // conversation. Skipping it also keeps a guess out of the spool.
    // A turn start of an agent with permission modes binds too, as on the
    // daemon's own ingest (HookIngest): it carries the mode the turn runs in.
    if (
      (signal.kind === 'agent.session_start'
        || (signal.kind === 'agent.user_prompt_submit' && agentSupportsPermissionFlag(signal.agent))
        || signal.kind === 'agent.stop'
        || signal.kind === 'agent.subagent_stop')
      && signal.agentSessionId
      && signal.ptyId === ptyId
    ) {
      const permissionMode = readPermissionMode(signal.payload);
      const transcriptPath = typeof signal.payload?.transcript_path === 'string'
        ? signal.payload.transcript_path
        : undefined;
      const resumeBinding: ResumeBinding = {
        agent: signal.agent,
        sessionId: signal.agentSessionId,
        cwd: signal.cwd,
        ...(permissionMode ? { permissionMode } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
        ts: signal.ts,
      };
      const client = getDaemonClient?.();
      if (client) {
        client
          .rpc('daemon.setResumeBinding', { id: ptyId, resumeBinding }, { timeoutMs: WORKSPACE_LIST_FETCH_TIMEOUT_MS })
          // codex P2: the relay is fire-and-forget, so a daemon down/restarting
          // here would lose the capture entirely (the bridge already saw ok). Spool
          // it from main so the daemon reconciles it on its next boot/connect.
          .catch((err) => {
            console.warn(`[hooks.signal] setResumeBinding failed, spooling: ${String(err)}`);
            writeMainResumeSpool(ptyId, resumeBinding);
          });
      } else {
        // No daemon client (daemon down / not yet connected) — spool directly.
        writeMainResumeSpool(ptyId, resumeBinding);
      }
    }

    // (Per-pane token usage forwarding was removed in B6: the StatusBar token
    // chip it fed was discarded as an unreliable, partly-heuristic display.
    // The bridge may still embed a `usage` block in the payload — it is simply
    // ignored here now. Signal-health recording above is unaffected.)

    // Fleet View activity line (fleet-activity-line-hook.md). PostToolUse maps
    // to `agent.activity` and the bridge already ships the full Claude payload
    // (tool_name/tool_input) — currently discarded at the isEmitKind early-return
    // below. We surface it as a per-pane "what is this agent doing" string via
    // the SAME metadata funnel the renderer already consumes (no new RPC/IPC).
    //
    // This is purely ADDITIVE and sits BEFORE the early-return: it does NOT
    // touch the dedup ledger, does NOT emit to the EventBus, and does NOT call
    // sendNotification. Activity is per-ptyId only (never workspace state).
    // Throttled leading-edge per ptyId (see ACTIVITY_THROTTLE_MS) so a tool-heavy
    // turn doesn't flood IPC. ptyId is already guaranteed non-null here (the
    // !ptyId early-return ran above).
    if (signal.kind === 'agent.activity' && activityThrottle.allow(ptyId)) {
      const win = getWindow();
      if (win) {
        broadcastMetadataUpdate(win, { ptyId, activity: activityFromSignalPayload(signal.payload) });
      }
    }

    // Turn-boundary metadata (activity clear + pendingQuestion + completion
    // status). See buildTurnBoundaryMetadata for the full rationale — it is
    // shared with DaemonNotificationRouter's replay of the same signal.
    //
    // The transcript tail is read ONCE here and reused for the EventBus tee
    // below — it is real file I/O inside the hook's 2s budget.
    const stopMessage = readStopMessage(signal);
    const boundaryCue = normalizeHookCue(signal);
    const boundary = buildTurnBoundaryMetadata(
      signal.kind,
      stopMessage,
      boundaryCue.class === 'stop' && !boundaryCue.child ? boundaryCue.leftoverWork : 0,
    );
    if (boundary) {
      const win = getWindow();
      if (win) {
        // An interrupted turn settles to idle, not a finished one (as the
        // daemon path does in DaemonNotificationRouter).
        const interrupted = boundary.agentStatus === 'complete' ? interruptedStopSettle(ptyId, signal) : null;
        broadcastMetadataUpdate(win, { ptyId, ...boundary, ...(interrupted ?? {}) });
      }
    }

    // 3b. Turn end on an API ERROR (`StopFailure`). A real turn boundary — so
    //     it must not fall into the non-emit drop below — and the operator is
    //     owed the same toast a Stop earns, written to the same dedup ledger so
    //     a detector emission for the same turn still collapses. The pane's
    //     status came from the boundary broadcast above ('error', never
    //     'complete'), so this closure is the notification and nothing else.
    //
    //     Deliberately NOT folded into `isEmitKind`: that constant gates the
    //     fan-out shape below, which a failed turn does not share (no
    //     awaiting-input dot, no usage probe). The `agent.lifecycle` tee it
    //     also gates is reproduced HERE instead, carrying the failure's own
    //     published kind — an orchestrator waiting on this pane learns the turn
    //     died rather than sitting on the stop gate until it times out.
    if (signal.kind === 'agent.stop_failure') {
      // The ledger write and the lifecycle tee happen ON ARRIVAL; ONLY the
      // toast is held behind the verdict gate. They used to live together
      // inside the resume closure, and a window rebutted by a byte burst then
      // lost the event outright — no tee, no toast, not even an 'internal'
      // trace — while a stop_failure NEVER re-fires: Claude Code emits it once
      // per dead turn and emits no Stop behind it. The toast is a re-askable
      // interruption and can afford the 1.5s confirmation; an orchestrator
      // waiting on the pane cannot afford to be told nothing at all.
      //
      // 'dedup' means a same-kind signal already claimed this turn on the
      // ledger, so a failed turn cannot double-toast. NOT "the detector spoke
      // first": the detector has no way to write this kind, so on a
      // stop_failure the only thing that can dedup it is the SAME hook
      // arriving twice. The tee publishes on BOTH decisions (the turn died
      // either way) — the toast is gated on 'emit', and a deduped tee is
      // rate-limited so a retry storm cannot re-announce one dead turn.
      const decision = hookRouter.recordHook(signal, ptyId);
      const failureWorkspaceId = findWorkspaceIdForPty(ptyId, workspaces);
      const emitFailureTee = (teeDecision: 'emit' | 'dedup' | 'internal'): void => {
        if (!failureWorkspaceId) return;
        // `allow` runs FIRST so a published tee always stamps the window —
        // otherwise the retry immediately behind an 'emit' would find the
        // window untouched and publish the same turn a second time. Only a
        // 'dedup' is actually held back by it.
        if (!dedupTeeThrottle.allow(`${ptyId}:${signal.kind}`) && teeDecision === 'dedup') return;
        eventBus.emit({
          type: 'agent.lifecycle',
          workspaceId: failureWorkspaceId,
          ptyId,
          kind: 'agent.stop_failure',
          source: 'hook',
          agent: signal.agent,
          decision: teeDecision,
        });
      };
      const toastFailure = (): void => {
        if (decision === 'dedup') return;
        dispatchNotification(
          getWindow(),
          ptyId,
          {
            type: 'agent',
            title: titleFor(signal),
            body: bodyFor(signal),
            category: categoryFor(signal),
          },
          { ptyId },
        );
      };
      // No verdict gate configured (tests / a boot ordering gap): the same
      // immediate path every other emit kind falls back to.
      if (!alarm) {
        emitFailureTee(decision);
        toastFailure();
        return { ok: true };
      }
      // The cue is `attention` (see normalizeHookCue), so this normally holds a
      // window and the toast fires at confirmation. A gate that DROPS instead
      // means no toast will ever fire for this signal, so the tee says so with
      // the existing 'internal' trace vocabulary rather than claiming a
      // fan-out that never happened.
      const outcome = alarm.observe(ptyId, signal.agent, normalizeHookCue(signal), toastFailure);
      emitFailureTee(outcome === 'hold' ? decision : 'internal');
      return { ok: true };
    }

    // 4. Emit decision. PostToolUse / SessionStart never produce a
    //    toast (would be spam — codex round-2 P1 #5). They also
    //    DO NOT write to the dedup ledger (claude review 2026-05-23
    //    P2 #6) because a no-emit ledger entry would silently block
    //    a same-kind detector emission for 10s with no benefit. Only
    //    emit-class kinds participate in dedup.
    const isEmitKind = signal.kind === 'agent.stop'
      || signal.kind === 'agent.subagent_stop'
      || signal.kind === 'agent.awaiting_input';
    if (!isEmitKind) {
      // Verdict-gate feed for everything that is NOT a turn boundary: working
      // evidence (activity / tool_started / awaiting_permission), the session
      // reset (session_start), and the answered cues that cancel a pending
      // attention window. These kinds return here, so this is their only feed
      // site on the local path.
      // Not a tool of Claude Code's own post-turn fork (its permission gate
      // reaches here): it would rebut the Stop's completion (HookIngest's
      // handlePermissionGate skips it the same way).
      if (!isInternalForkPayload(signal.payload)) alarm?.observe(ptyId, signal.agent, normalizeHookCue(signal));
      // #1680 — fresh-context evidence, the daemon-unreachable twin of
      // DaemonNotificationRouter's session_start replay.
      if (signal.kind === 'agent.session_start') {
        hookRouter.noteSessionStart(ptyId, signal, receivedAt);
        starPromptSessions.note(ptyId, signal);
      }
      // Turn START. The daemon-unreachable twin of HookIngest's metadata-kind
      // broadcast: a prompt submitted means this pane is working RIGHT NOW, so
      // the status dot lights immediately instead of waiting for the byte-rate
      // heuristic to accumulate enough output to guess. Unthrottled — the hook
      // fires once per turn — and confined to the status funnel: still no
      // toast, no ledger write, no lifecycle tee, exactly like every other
      // non-emit kind that returns here.
      if (signal.kind === 'agent.user_prompt_submit') {
        hookRouter.notePromptSubmit(ptyId, signal, receivedAt,
          isUnambiguousPromptTarget(ptyId, signal, workspaces));
        // Deliberately NOT `noteHookTurnStart`, and deliberately not tagged
        // with `hookKind` for the renderer's latch either. The latch mutes the
        // byte heuristic in both directions, and its two release paths are the
        // turn's own end hook and the agent process's death edge — but this is
        // the daemon-UNREACHABLE fallback, and `agent.processExit` comes from
        // the daemon's AgentProcessTracker. Claiming the dot here would seal
        // the heuristic shut with only one way out. So this stays a one-shot
        // cue: the pane lights the instant the prompt is submitted, and the
        // byte heuristic keeps owning the state after that, exactly as it did
        // before hooks reported turn starts at all.
        const win = getWindow();
        if (win) {
          broadcastMetadataUpdate(win, {
            ptyId,
            agentStatus: 'running',
            agentName: agentDisplayName(signal.agent),
            agentSlug: signal.agent,
            // A new prompt supersedes the last turn's question. The '' clear
            // also drops the renderer's record of a dismissed question, which
            // the daemon path drops via its tagged turn start; without it the
            // same question asked at this turn's end would stay hidden.
            pendingQuestion: '',
          });
        }
      }
      return { ok: true };
    }

    // The CONFIRMED fan-out: everything below the verdict gate that must only
    // fire on a real turn end — the ledger write, the lifecycle tee, the usage
    // probe, the toast, and the awaiting-input dot. The alarm calls this from
    // the resume closure at window confirmation; without an alarm it runs
    // inline (the legacy immediate path, byte-for-byte).
    const fanOutConfirmed = (): void => {
      const decision = hookRouter.recordHook(signal, ptyId);

      // 5. Tee to EventBus for external observers (orchestrator clients via
      //    `wmux_events_poll`). Emits BOTH 'emit' and 'dedup' decisions so
      //    a forensic consumer can see the dedup ledger's behavior; the
      //    fan-out notification below is the only side effect gated on
      //    `decision === 'emit'`.
      //
      //    NOTE: This is additive at the EVENT-TEE level but the wider PR
      //    also wires detector emits into the ledger (PTYBridge.onEvent +
      //    DaemonNotificationRouter), which activates `recordHook`'s
      //    detector-dedup branch (HookSignalRouter.ts L109). Before this
      //    PR, `recordDetector` had no production caller and that branch
      //    was effectively dead code. After: when the detector fires
      //    ~50-100ms ahead of the hook (typical), the hook now returns
      //    'dedup' and the `if (decision === 'dedup') return` below
      //    suppresses the SECOND sendNotification for the same turn.
      //    This collapses a latent double-toast that was always possible
      //    when hook+detector both ran, and is the intended consequence
      //    of round-2 cross-model review feedback — not an accident.
      //    SIGNAL_HEALTH_UPDATE is unchanged.
      //
      //    Carries ptyId only (no paneId). The workspaceId attached here is
      //    the one that owns the resolved ptyId — needed so events.poll
      //    workspace filtering works for orchestrator clients scoped to a
      //    single claimed workspace.
      const workspaceId = findWorkspaceIdForPty(ptyId, workspaces);
      // A DEDUPED tee is rate-limited per (pane, kind): the same hook arriving
      // twice for one turn (bridge retry, duplicated registration) would
      // otherwise re-announce that turn to events_poll on every retry. 'emit'
      // is never gated — it is the first word on a fresh turn by definition.
      // `allow` runs FIRST so a published tee always stamps the window — a
      // retry immediately behind an 'emit' would otherwise find it untouched
      // and publish the same turn twice. Only a 'dedup' is held back by it.
      const teeAllowed = dedupTeeThrottle.allow(`${ptyId}:${signal.kind}`) || decision !== 'dedup';
      if (workspaceId) {
        // Attach the pane's closing words to a turn-end wake. Without this the
        // orchestrator receives "pane stopped" and nothing else, so its only way
        // to find out whether the pane finished or is blocked on a question is to
        // read the rendered terminal — where an agent's printed proposal is
        // indistinguishable from text pending in the input box. Carrying the
        // message (and whether it ends in a question) makes the wake actionable
        // the same way pr.review_comment carries the reviewer's snippet.
        //
        // Stop only: awaiting_input is a mid-turn y/N gate whose prompt is
        // already on screen, and subagent_stop is a nested return the human is
        // not waiting on. Best-effort — a null just restores the old behavior.
        const lastMessage = stopMessage;
        if (teeAllowed) {
          eventBus.emit({
            type: 'agent.lifecycle',
            workspaceId,
            ptyId,
            kind: signal.kind,
            source: 'hook',
            agent: signal.agent,
            decision,
            ...(lastMessage ? { lastMessage } : {}),
          });
        }
        // M2: a claude turn just ended in this workspace — the usage number for
        // its bound account may have moved. Hook-gate a per-account probe (main
        // applies the enabled/cooldown/inflight gates). Fires on BOTH emit and
        // dedup: the turn genuinely ended regardless of which signal source won
        // the toast. A REBUTTED stop must never reach it (the turn did not end),
        // which is why it lives inside this closure.
        if (signal.kind === 'agent.stop' && signal.agent === 'claude') {
          onClaudeTurnEnd?.(workspaceId);
        }
      }

      if (decision === 'dedup') {
        // Hook arrived too late — detector already emitted. We measured
        // the latency (above) but don't fan out a second time.
        return;
      }

      // dispatchNotification: renderer alive → IPC only (its policy decides
      // every surface INCLUDING the OS toast — hook completions finally get
      // one); renderer gone → direct-toast fallback so the completion isn't
      // silently lost during a window teardown.
      dispatchNotification(
        getWindow(),
        ptyId,
        {
          type: 'agent',
          title: titleFor(signal),
          body: bodyFor(signal),
          category: categoryFor(signal),
        },
        { ptyId },
      );
      const win = getWindow();
      if (win) {
        // Hook path (unlike the detector path in DaemonNotificationRouter) does
        // not otherwise touch agentStatus. For awaiting_input, set it so the
        // sidebar dot turns yellow — the part users see at a glance.
        if (signal.kind === 'agent.awaiting_input') {
          broadcastMetadataUpdate(win, { ptyId, agentStatus: 'awaiting_input' });
        }
      }
    };

    // No verdict gate configured (tests / a boot ordering gap): the legacy
    // immediate path, unchanged.
    if (!alarm) {
      fanOutConfirmed();
      return { ok: true };
    }

    // A subagent stop is never a lead-turn end. The cue (child stop) is a
    // NO-OP in the alarm — it arms nothing AND cancels nothing, so a window
    // the lead turn's own stop opened survives a child stop that lands inside
    // it (cancelling there dropped the completion with nothing left to
    // re-fire). The trace is 'internal' and no toast fires.
    if (signal.kind === 'agent.subagent_stop') {
      alarm.observe(ptyId, signal.agent, normalizeHookCue(signal));
      const subWorkspaceId = findWorkspaceIdForPty(ptyId, workspaces);
      if (subWorkspaceId) {
        eventBus.emit({
          type: 'agent.lifecycle',
          workspaceId: subWorkspaceId,
          ptyId,
          kind: signal.kind,
          source: 'hook',
          agent: signal.agent,
          decision: 'internal',
        });
      }
      return { ok: true };
    }

    // Stop / awaiting_input: hold a provisional window. The bridge is
    // answered NOW (the 2s budget never waits out the window); the fan-out
    // fires from the resume closure at confirmation, or never if a working
    // cue rebuts the window. A REJECTED candidate (turn-gate miss, already
    // announced, leftover background work) leaves an 'internal' trace only —
    // the status dot was already updated by the boundary broadcast above.
    const outcome = alarm.observe(ptyId, signal.agent, normalizeHookCue(signal), fanOutConfirmed);
    if (outcome === 'hold') {
      return { ok: true };
    }
    const traceWorkspaceId = findWorkspaceIdForPty(ptyId, workspaces);
    if (traceWorkspaceId) {
      eventBus.emit({
        type: 'agent.lifecycle',
        workspaceId: traceWorkspaceId,
        ptyId,
        kind: signal.kind,
        source: 'hook',
        agent: signal.agent,
        decision: 'internal',
        ...(signal.kind === 'agent.stop' && stopMessage ? { lastMessage: stopMessage } : {}),
      });
    }
    return { ok: true };
  });

  // ─── Signal-health push to renderer ─────────────────────────────────────
  //
  // Subscribe once. Every recordSignal / recordWorkspaceMatch fires the
  // listener with a fresh stats snapshot. Wrap in a 1Hz leading+trailing
  // throttle so burst events (a tool-call-heavy turn) don't flood the
  // renderer with redundant IPC traffic; the user-visible card refreshes
  // at most once per second, which is well below the human perception
  // threshold and well above the renderer's measured re-render cost.
  const throttledPush = throttle1Hz((stats) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.SIGNAL_HEALTH_UPDATE, stats);
    }
  });
  const unsubscribe = meter.onStatsChange(throttledPush);

  // Push the current snapshot once so a freshly-reloaded renderer
  // doesn't sit with an empty/stale uiSlice until the next hook fires.
  // Same guard as the throttled handler — getWindow() may not be ready
  // yet at registration time (registerHooksRpc runs before BrowserWindow
  // is fully constructed in main/index.ts), in which case the next real
  // signal will populate it.
  const initialWin = getWindow();
  if (initialWin && !initialWin.isDestroyed()) {
    initialWin.webContents.send(IPC.SIGNAL_HEALTH_UPDATE, meter.getStats());
  }

  return () => {
    unsubscribe();
    throttledPush.cancel();
    clearInterval(floodTimer);
    // Drop the activity throttle state wholesale (no per-ptyId sweep needed).
    activityThrottle.clear();
    dedupTeeThrottle.clear();
  };
}

/**
 * 1Hz leading + trailing throttle. Inline so this handler stays
 * dependency-free (no lodash pull-in for one tiny helper).
 *
 * Behavior:
 *  - Leading: first call fires immediately.
 *  - Trailing: if more calls arrive within the 1s window, the LAST one
 *    fires once the window closes. Intermediate values are dropped —
 *    safe because each LatencyStats snapshot is a full state replacement,
 *    not a delta.
 *  - cancel() clears any pending trailing fire (used at unsubscribe).
 */
function throttle1Hz<T>(fn: (arg: T) => void): ((arg: T) => void) & { cancel: () => void } {
  const WINDOW_MS = 1000;
  let lastFiredAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingArg: T | null = null;

  const wrapped = ((arg: T): void => {
    const now = Date.now();
    const elapsed = now - lastFiredAt;
    if (elapsed >= WINDOW_MS) {
      // Leading edge.
      lastFiredAt = now;
      pendingArg = null;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      fn(arg);
    } else {
      // Schedule trailing fire, replacing any previously-pending arg.
      pendingArg = arg;
      if (!pendingTimer) {
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          if (pendingArg !== null) {
            lastFiredAt = Date.now();
            const finalArg = pendingArg;
            pendingArg = null;
            fn(finalArg);
          }
        }, WINDOW_MS - elapsed);
      }
    }
  }) as ((arg: T) => void) & { cancel: () => void };

  wrapped.cancel = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pendingArg = null;
  };

  return wrapped;
}

/**
 * Pull the workspace list from the renderer. Errors surface as null so
 * the caller can return a single 'internal-error' code without leaking
 * BrowserWindow / IPC implementation details to the bridge.
 */
async function safeListWorkspaces(getWindow: GetWindow): Promise<WorkspaceListEntry[] | null> {
  try {
    const result = (await sendToRenderer(getWindow, 'workspace.list', {}, {
      timeoutMs: WORKSPACE_LIST_FETCH_TIMEOUT_MS,
    })) as unknown;
    if (!Array.isArray(result)) return null;
    return result as WorkspaceListEntry[];
  } catch (err) {
    console.warn('[hooks.rpc] workspace.list failed:', err);
    return null;
  }
}

interface WorkspaceListCache {
  /**
   * Resolve the workspace list, serving a cached snapshot when it is younger
   * than WORKSPACE_LIST_CACHE_TTL_MS and coalescing concurrent misses into a
   * single round-trip. Returns the last-known list if a refresh fails/times
   * out (renderer throttled), or null if nothing has ever been fetched.
   */
  get(): Promise<WorkspaceListEntry[] | null>;
  /**
   * Env-routed fast path (Fix B): the last-known list plus its age in ms,
   * WITHOUT triggering a fetch. null when nothing has ever been cached (cold
   * start — the caller must `get()` once). Never blocks on the renderer.
   */
  peek(): { list: WorkspaceListEntry[]; ageMs: number } | null;
  /**
   * Force one renderer round-trip, ignoring the TTL (coalesces with an
   * in-flight fetch). Returns the last-known list when the fetch fails.
   */
  refresh(): Promise<WorkspaceListEntry[] | null>;
  /**
   * Fire-and-forget refresh to keep the cache warm for `peek()` consumers.
   * No-op when already fresh or a refresh is in flight; coalesces with `get()`.
   * Never throws into the caller and never blocks it.
   */
  prime(): void;
}

/**
 * Build a workspace.list cache. Created once in registerHooksRpc so its
 * closure state (cached value, timestamp, in-flight promise) lives for the
 * handler's lifetime. See WORKSPACE_LIST_CACHE_TTL_MS for the why.
 *
 * `fetchList` and `now` are injected so the TTL + coalescing behavior is
 * unit-testable without an electron BrowserWindow / IPC mock.
 */
export function createWorkspaceListCache(
  fetchList: () => Promise<WorkspaceListEntry[] | null>,
  now: () => number = Date.now,
): WorkspaceListCache {
  let cached: WorkspaceListEntry[] | null = null;
  let cachedAt = 0;
  let inFlight: Promise<WorkspaceListEntry[] | null> | null = null;

  const isFresh = (): boolean =>
    cached !== null && now() - cachedAt < WORKSPACE_LIST_CACHE_TTL_MS;

  // Single coalesced renderer round-trip. `inFlight` is cleared in `finally`
  // so an unexpected rejection can never permanently wedge coalescing (codex
  // #3) — a wedged inFlight would freeze the cache at boot state forever.
  const refresh = (): Promise<WorkspaceListEntry[] | null> => {
    if (inFlight) return inFlight; // coalesce a burst into one round-trip
    inFlight = (async () => {
      try {
        const fresh = await fetchList();
        if (fresh) {
          cached = fresh;
          cachedAt = now();
        }
        // On a failed/timed-out refresh, serve the last-known list rather than
        // dropping the hook — a stale workspace map routes correctly in the
        // overwhelmingly common case (tree rarely changes).
        return fresh ?? cached;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  return {
    async get(): Promise<WorkspaceListEntry[] | null> {
      if (isFresh()) return cached; // fresh hit — no renderer round-trip
      return refresh();
    },
    refresh,
    peek(): { list: WorkspaceListEntry[]; ageMs: number } | null {
      if (cached === null) return null;
      return { list: cached, ageMs: now() - cachedAt };
    },
    prime(): void {
      // Keep the cache warm for the env-routed fast path without blocking the
      // caller. No-op when already fresh or a refresh is already in flight.
      // The catch keeps a rejected background refresh from surfacing as an
      // unhandled rejection (codex #3); refresh() already swallows fetch
      // failures, so this is belt-and-suspenders.
      if (isFresh() || inFlight) return;
      void refresh().catch(() => { /* background refresh failure is non-fatal */ });
    },
  };
}

/**
 * Decide how this signal resolves its workspace list, cheapest source first.
 * Three tiers, each removing more of the renderer dependency than the last:
 *
 *   (1) MIRROR — the main-side WorkspaceMirror, a full workspace tree the
 *       renderer PUSHES to main on every structural/status change. When it is
 *       populated, fresh (younger than STALE_TRUST_MS), AND the pure resolver
 *       actually resolves a pane against its entries, we route off it with ZERO
 *       renderer involvement — the strongest cure for the hook jank, because it
 *       serves BOTH ptyId- and workspaceId-only signals (the renderer already
 *       pushed the current active-surface mapping, so activePtyId is as fresh as
 *       a push allows). An empty/never-populated mirror, a stale one, or a signal
 *       the resolver can't place falls through to (2)/(3).
 *   (2) ENV FAST PATH (Fix B) — peek the pull-cache's last-known list without a
 *       fetch, under the strict same-ptyId guard below.
 *   (3) BLOCKING PULL — the authoritative `workspace.list` round-trip.
 *
 * The round-trip (`workspace.list` → renderer) is what a large-buffer flush
 * storm starves: while the renderer is pegged parsing a multi-MB terminal
 * flush, it can't answer, the fetch times out, and the bridge's 2s hard cap
 * trips (~24% of hooks in the v3.24.0 dogfood). Tiers (1) and (2) remove that
 * dependency for the common case.
 *
 * The env fast path (2) is taken ONLY when ALL hold:
 *   - the signal carries WMUX_PTY_ID. A pane's daemon session id is
 *     topology-STABLE: it does not change when the active surface switches, so
 *     resolving it against a slightly stale list is safe. A `workspaceId`-only
 *     hook resolves to the workspace's `activePtyId`, which IS focus-sensitive —
 *     a stale value would misroute hook authority / dedup / lifecycle, not just
 *     a toast — so those keep the authoritative fetch.
 *   - the last-known list is younger than STALE_TRUST_MS. Beyond that we stop
 *     trusting an arbitrarily old map and block on a fresh fetch (a renderer
 *     dead >10s is exactly when we SHOULD wait for it).
 *   - the cached list contains the pane's OWN id — checked via
 *     `resolvePtyIdForSignal(...) === signal.ptyId`. This is the load-bearing
 *     guard (codex + GLM P1/P2): it must NOT be a bare truthiness check on the
 *     resolver, because the resolver's workspaceId/cwd FALLBACK would resolve a
 *     newly-created pane (whose ptyId isn't cached yet) to some OTHER pane's id.
 *     Fast-pathing on that would route the new pane's authority / resume-binding
 *     / dedup to the wrong pane until the next refresh — the exact cross-pane
 *     resume-binding clobber the X6③ exact-ptyId routing was added to prevent.
 *     The resolver returns EXACTLY `signal.ptyId` only when its exact-ptyId
 *     branch fires (id present in the list + workspace cross-check), which is
 *     the topology-stable case; otherwise it now returns null (#1523).
 *
 * On the env fast path (2) we `prime()` the cache (fire-and-forget) so it stays
 * warm for the next hook without blocking this one. A mirror hit (1) needs no
 * prime — the renderer refreshes the mirror on its own push cadence. In both
 * cases `fetchMs` is 0 (no round-trip) and `fastPathed` is true so the flood
 * meter can report how many hooks were absorbed without a fetch — a green
 * "0 degraded" during a real flush storm would otherwise hide the saturation
 * (GLM P2). A mirror hit counts as fastPathed, never degraded.
 */
export async function resolveWorkspacesForSignal(
  signal: AgentSignal,
  cache: Pick<WorkspaceListCache, 'get' | 'peek' | 'prime'> & Partial<Pick<WorkspaceListCache, 'refresh'>>,
  mirror?: Pick<WorkspaceMirror, 'peek'>,
): Promise<{ workspaces: WorkspaceListEntry[] | null; fetchMs: number; fastPathed: boolean }> {
  // (1) Mirror first. Populated + fresh + the pure resolver places a pane → no
  // renderer round-trip at all. The mirror is the renderer's own pushed tree,
  // updated on its push cadence — but that push is a cross-process IPC that can
  // LAG a just-created pane by a few frames. So when the hook carries a ptyId we
  // apply the SAME exact-id guard as the env fast path (2): accept the mirror
  // only when the resolver returns EXACTLY `signal.ptyId` (the pane is really in
  // the mirror). If the pane's push hasn't landed yet the resolver returns null
  // (#1523), so the signal must not be refused off a lagging mirror — the pull
  // path fetches a list that already contains the new pane. On guard
  // failure we fall through to (2)/(3) unchanged. A workspaceId/cwd-only signal
  // (no ptyId) has no exact target to protect, so non-null acceptance holds and
  // it resolves against the mirror's up-to-date active-surface mapping.
  const mirrored = mirror?.peek();
  if (mirrored && mirrored.ageMs < STALE_TRUST_MS) {
    const resolved = resolvePtyIdForSignal(signal, mirrored.entries);
    const accept = signal.ptyId ? resolved === signal.ptyId : resolved !== null;
    if (accept) {
      return { workspaces: mirrored.entries, fetchMs: 0, fastPathed: true };
    }
  }

  // (2) Env-routed fast path (Fix B): peek the pull-cache under the strict guard.
  const peeked = signal.ptyId ? cache.peek() : null;
  if (
    peeked &&
    peeked.ageMs < STALE_TRUST_MS &&
    resolvePtyIdForSignal(signal, peeked.list) === signal.ptyId
  ) {
    cache.prime(); // keep the cache warm without blocking this hook
    return { workspaces: peeked.list, fetchMs: 0, fastPathed: true };
  }
  const fetchStart = Date.now();
  let workspaces = await cache.get();
  // #1523: a claimed ptyId missing from the list is refused, and `get()` may
  // have served a list up to its TTL old (or the last-known one after a failed
  // fetch) — so a just-opened pane's first hook would be dropped. Force one
  // fresh fetch before that verdict; if it fails, the old list stands.
  if (
    signal.ptyId
    && workspaces
    && cache.refresh
    && resolvePtyIdForSignal(signal, workspaces) !== signal.ptyId
  ) {
    workspaces = (await cache.refresh()) ?? workspaces;
  }
  return { workspaces, fetchMs: Date.now() - fetchStart, fastPathed: false };
}

/**
 * Resolve an AgentSignal to a ptyId using env-first routing.
 *
 * Priority:
 *   1. `signal.workspaceId` matches a workspace.id → use that workspace's
 *      activePtyId (refined by `signal.surfaceId` when the workspace.list
 *      response carries surface metadata — currently it doesn't; surfaceId
 *      is forensic-only until workspace.list is extended).
 *   2. cwd-based matching (resolvePtyIdForCwd) — exact then longest-prefix.
 *      Used when the bridge ran outside a wmux pane (no env vars) OR
 *      when the env workspaceId is stale (workspace closed but the
 *      bridge subprocess still has the inherited env).
 *   3. null — caller emits 'no-workspace-match'.
 *
 * `byFolder: false` skips step 2, for a caller that cannot verify the guess.
 *
 * Codex P1 #7 + user dogfood 2026-05-24 (workspace 4 turn-end was
 * landing in workspace 2's toast because both workspaces had the same
 * cwd) — cwd alone is ambiguous when two panes share a path. Env-first
 * makes the routing deterministic for the in-pane case.
 */
export function resolvePtyIdForSignal(
  signal: AgentSignal,
  workspaces: WorkspaceListEntry[],
  { byFolder = true }: { byFolder?: boolean } = {},
): string | null {
  // X6 ③: EXACT per-pane routing. The daemon stamps WMUX_PTY_ID (its own session
  // id) into every pane's env, so a hook carries the precise ptyId it fired from.
  // Trust it ONLY when it still maps to a live workspace pane — that bounds a
  // stale/spoofed id to a currently-open pane (the auth-gated hooks path is
  // lower-trust than the MCP terminal-IO resolver, so an unverified id must never
  // target a session). This resolves the split-workspace / shared-cwd collapse
  // where every pane's hook would otherwise land on the workspace's ACTIVE
  // surface — the dominant cross-pane resume-binding clobber.
  if (signal.ptyId) {
    const ptyWorkspaceId = findWorkspaceIdForPty(signal.ptyId, workspaces);
    // Trust the exact ptyId only when it maps to a LIVE pane AND — when the hook
    // also carries a workspaceId — that pane belongs to the CLAIMED workspace.
    // WMUX_PTY_ID is pane-env-controlled, so without the workspace cross-check an
    // authenticated hook could target another live pane by id (codex P2). A hook
    // with no workspaceId (older bridge / standalone) still trusts a live ptyId.
    // #1523: a claimed ptyId that fails either check is refused — never re-routed
    // to the workspace's active pane or a cwd match, which would hand a pane that
    // is not the sender another agent's turn and resume binding.
    // The renderer owns pane placement, so a pane adopted into another workspace
    // keeps its original WMUX_WORKSPACE_ID. When that claimed workspace no longer
    // exists, the env value is just stale (the daemon, comparing env to env,
    // routes it too) — only a claim naming a DIFFERENT live workspace is refused.
    if (!ptyWorkspaceId) return null;
    if (!signal.workspaceId || ptyWorkspaceId === signal.workspaceId) return signal.ptyId;
    return workspaces.some((w) => w.id === signal.workspaceId) ? null : signal.ptyId;
  }
  if (signal.workspaceId) {
    const match = workspaces.find((w) => w.id === signal.workspaceId);
    if (match) {
      // surfaceId-aware routing requires workspace.list to expose a
      // surface→ptyId mapping. Until that extension lands, surfaceId is
      // forensic only and we fall through to activePtyId. (See plan
      // follow-up #5: workspace.list surfaces extension.)
      const ptyId = match.activePtyId ?? match.ptyIds?.[0] ?? null;
      if (ptyId) return ptyId;
      // workspaceId matched a known workspace but the workspace has no
      // ptyId. Fall through to cwd matching as a defensive recovery —
      // a freshly-created workspace with the env set but no surfaces
      // yet would land here. With `byFolder: false` it resolves nothing.
    }
  }
  return byFolder ? resolvePtyIdForCwd(signal.cwd, workspaces) : null;
}

/** Receipt-only attribution: lifecycle routing may choose an active pane,
 * but a submit receipt cannot guess between matching workspace surfaces. */
export function isUnambiguousPromptTarget(
  ptyId: string,
  signal: AgentSignal,
  workspaces: WorkspaceListEntry[],
): boolean {
  if (resolvePtyIdForSignal(signal, workspaces) !== ptyId) return false;
  if (signal.ptyId === ptyId) return true;
  let matches = signal.workspaceId ? workspaces.filter((w) => w.id === signal.workspaceId) : [];
  if (matches.length === 0) {
    const target = normalizeCwd(signal.cwd);
    let longest = -1;
    for (const workspace of workspaces) {
      if (!workspace.metadata?.cwd) continue;
      const cwd = normalizeCwd(workspace.metadata.cwd);
      if (target !== cwd && !target.startsWith(cwd.endsWith('/') ? cwd : `${cwd}/`)) continue;
      if (cwd.length > longest) {
        longest = cwd.length;
        matches = [workspace];
      } else if (cwd.length === longest) matches.push(workspace);
    }
  }
  // Missing membership data cannot prove that the active pane is the only one.
  if (matches.some((w) => !w.ptyIds)) return false;
  const candidates = new Set(matches.flatMap((w) => [
    ...(w.ptyIds ?? []), ...(w.activePtyId ? [w.activePtyId] : []),
  ]));
  return candidates.size === 1 && candidates.has(ptyId);
}

/**
 * cwd matching strategy:
 *   1. EXACT match against workspace.metadata.cwd → returns activePtyId
 *   2. PREFIX match (signal cwd is a subdirectory of a workspace cwd) →
 *      returns activePtyId of the longest matching prefix
 *   3. No match → null (bridge fired in a non-wmux cwd)
 *
 * Strategy #2 is the practical answer to "user `cd`s into a subdir
 * mid-session" without requiring an env-based resolver. Used as the
 * fallback by `resolvePtyIdForSignal` when env vars are absent.
 */
export function resolvePtyIdForCwd(
  signalCwd: string,
  workspaces: WorkspaceListEntry[],
): string | null {
  const normalizedSignal = normalizeCwd(signalCwd);

  let bestPtyId: string | null = null;
  let bestPrefixLen = -1;

  for (const w of workspaces) {
    const wsCwd = w.metadata?.cwd;
    if (!wsCwd) continue;
    const normalizedWs = normalizeCwd(wsCwd);
    // Exact match short-circuit.
    if (normalizedSignal === normalizedWs) {
      // Prefer the active surface, fall back to first ptyId, else null.
      return w.activePtyId ?? w.ptyIds?.[0] ?? null;
    }
    // Prefix match. We require the wsCwd to be a proper directory prefix
    // (so a workspace at `/foo/bar` matches `/foo/bar/baz` but NOT
    // `/foo/barber`). Standard trick: append the separator.
    const wsCwdWithSep = normalizedWs.endsWith('/') ? normalizedWs : normalizedWs + '/';
    if (normalizedSignal.startsWith(wsCwdWithSep) && normalizedWs.length > bestPrefixLen) {
      bestPrefixLen = normalizedWs.length;
      bestPtyId = w.activePtyId ?? w.ptyIds?.[0] ?? null;
    }
  }

  return bestPtyId;
}

/**
 * Reverse lookup: given a ptyId we already resolved via
 * `resolvePtyIdForSignal`, find the workspaceId that owns it. Used by the
 * `agent.lifecycle` event tee to attach workspace scope so external
 * orchestrators can filter `events.poll` to their claimed workspace.
 *
 * Returns null when the ptyId is no longer in any workspace (race: pane
 * closed between resolve and emit). Caller skips the emit in that case —
 * an event with a stale workspaceId would route to the wrong subscriber.
 */
export function findWorkspaceIdForPty(
  ptyId: string,
  workspaces: WorkspaceListEntry[],
): string | null {
  for (const w of workspaces) {
    if (w.activePtyId === ptyId) return w.id;
    if (w.ptyIds && w.ptyIds.includes(ptyId)) return w.id;
  }
  return null;
}

/**
 * Normalize Windows-style paths to forward slashes, lowercase the
 * drive letter, AND collapse `.` / `..` segments (codex round-2 P1 #8).
 *
 * Without segment collapse, a malicious authenticated signal can
 * route past prefix checks via `/repo/../other`. We do not trust the
 * bridge's cwd as already-canonical because the bridge runs in
 * Claude Code's process and the payload can be anything.
 *
 * Implementation uses Node's path.posix.normalize after backslash
 * substitution. `path.posix` is used unconditionally so the same
 * normalized output is produced regardless of which OS the daemon
 * is running on.
 */
function normalizeCwd(p: string): string {
  // Replace backslashes with forward slashes.
  let out = p.replace(/\\/g, '/');
  // Lowercase Windows drive letter (e.g., D:/... → d:/...). No effect
  // on POSIX paths.
  if (/^[A-Z]:\//.test(out)) {
    out = out[0].toLowerCase() + out.slice(1);
  }
  // Canonicalize: collapse `./`, `../`, and duplicate separators.
  // Lazy require to keep this module testable without a Node mock.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const posix = require('path').posix as { normalize(s: string): string };
  out = posix.normalize(out);
  // Strip trailing slash to make prefix logic uniform.
  if (out.endsWith('/') && out.length > 1) out = out.slice(0, -1);
  return out;
}

function titleFor(signal: AgentSignal): string {
  const display = agentDisplayName(signal.agent);
  switch (signal.kind) {
    case 'agent.stop':
      return `${display}: Task finished`;
    case 'agent.subagent_stop':
      return `${display}: Subagent finished`;
    case 'agent.activity':
      return `${display}: Activity`;
    case 'agent.session_start':
      return `${display}: Session started`;
    case 'agent.session_end':
      return `${display}: Session ended`;
    case 'agent.awaiting_input':
      return `${display}: Awaiting input`;
    case 'agent.input_answered':
      return `${display}: Input received`;
    // Brain-pty only: claimed by the deck lane long before dispatch. Mapped so
    // the switch stays exhaustive.
    case 'agent.user_prompt_submit':
      return `${display}: Prompt submitted`;
    case 'agent.awaiting_permission':
      return `${display}: Permission needed`;
    case 'agent.permission_answered':
      return `${display}: Permission answered`;
    case 'agent.tool_started':
      return `${display}: Running a tool`;
    // A turn end, but never a completion — the wording has to say so, because
    // "Task finished" on a turn the API killed is the exact lie this kind
    // exists to stop telling.
    case 'agent.stop_failure':
      return `${display}: Turn failed (API error)`;
  }
}

/**
 * Map the hook signal kind onto the notification category the renderer mutes
 * on (#516). The hook path is the only emitter that can tell a subagent turn
 * from a main-agent turn with certainty — the local detector only sees text.
 * The non-emit kinds (activity / session_start) never reach dispatch, but are
 * mapped anyway so the switch stays exhaustive.
 */
function categoryFor(signal: AgentSignal): NotificationCategory {
  switch (signal.kind) {
    case 'agent.subagent_stop':
      return 'subagent';
    case 'agent.awaiting_input':
    // A gated tool call blocks the agent exactly like a question does, so it
    // rides the same mute category as an approval.
    // falls through
    case 'agent.awaiting_permission':
      return 'approval';
    // `agent.stop_failure` below is a turn END, not a blocked tool call: it
    // rides the turn category the operator already mutes Stop with.
    case 'agent.stop':
    case 'agent.stop_failure':
    case 'agent.activity':
    case 'agent.session_start':
    case 'agent.session_end':
    case 'agent.input_answered':
    case 'agent.user_prompt_submit':
    case 'agent.permission_answered':
    case 'agent.tool_started':
      return 'agent-turn';
  }
}

function bodyFor(signal: AgentSignal): string {
  // Future: pull richer body text from signal.payload (tool name, file
  // count, etc.). For Phase 1, keep it simple and let the title carry
  // the meaningful signal.
  switch (signal.kind) {
    case 'agent.stop':
      return 'Ready for next input';
    case 'agent.subagent_stop':
      return 'Subagent turn complete';
    case 'agent.activity':
      return 'Tool call completed';
    case 'agent.session_start':
      return 'Session initialized';
    case 'agent.session_end':
      return 'Session ended';
    case 'agent.awaiting_input':
      return 'Approval requested';
    case 'agent.input_answered':
      return 'Answer received locally';
    case 'agent.user_prompt_submit':
      return 'Prompt submitted';
    case 'agent.awaiting_permission':
      return 'A tool call is waiting for your answer';
    case 'agent.permission_answered':
      return 'Tool permission resolved';
    case 'agent.tool_started':
      return 'Tool call started';
    case 'agent.stop_failure':
      return 'The turn ended on an API error';
  }
}

function agentDisplayName(slug: AgentSignal['agent']): string {
  return agentSlugToDisplay(slug);
}
