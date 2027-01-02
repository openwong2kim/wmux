import { isWslShell, mergeWslEnv, resolveWslCwd, type WslTarget, type ResolvedWslCwd } from '../shared/wsl';
import { isContinueSignInName } from '../shared/agentAuthNames';
import { buildWslInjection, WSL_ACCOUNT_INJECTED_VARS, WSL_CLAUDE_TOKEN_MARK } from '../shared/wslIntegration';
import { getWmuxDir } from './config';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { IPty } from 'node-pty';
import { isTerminalCoreMissing, ptyBackend, type TerminalPty } from '../shared/terminalPty';
import { spawnPty, spawnPtySync, type SpawnPtyRequest } from '../shared/spawnPty';
import { applyParentWindow } from '../shared/conptyParentWindow';
import type { PaneJob } from './paneJob';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonSession, DaemonSessionState, DaemonSessionSupervision, DaemonConfig } from './types';
import type { PaneAccountVendor, StoredHandoffFrom } from '../shared/phonePaneAccount';
import { MIN_SAFE_COLS, MIN_SAFE_ROWS } from '../shared/terminalGeometry';
import { RingBuffer } from './RingBuffer';
import { dropLiveScreens } from './liveScreen';
import { DaemonPTYBridge } from './DaemonPTYBridge';
import { PromptEventLog } from './PromptEventLog';
import { buildSpawnInjection, classifyShell, BASH_INIT } from './shell-integration';
import { isWslDistroSpawnArgs } from '../shared/wslDistro';
import { expandTilde } from '../shared/expandTilde';
import { restoreSeam } from '../shared/restoreSeam';
import { labsSettingsAtStartup } from '../shared/labsSettings';
import { buildExecArgs } from './execWrapper';
import { dropMissingAccountDirs, pinAccountEnv } from './phone/paneAccountSpawn';
import { windowsPowerShellPolicyArgs } from '../shared/pwshExecutionPolicy';
import { buildSafeChildEnv, isNestingMarker, mergeCredentialEnv, sanitizeCredentialEnv } from '../shared/envFilter';
import { claudeFileSendEnv } from '../shared/claudeFileSend';
import { sanitizeSecretEnv } from '../shared/botSecret';
import { withoutExeSearchGuard } from '../shared/exeSearch';
import { CLAUDE_SANDBOXED_ENV } from '../shared/agentFirstRun';
import { isMac, parseWindowsBuildNumber } from '../shared/platform';
import {
  CONPTY_BACKEND_ENV,
  type ConptyBackend,
  parseConptyBackendOverride,
  shouldUseBundledConpty,
  type XtermWindowsPty,
  xtermWindowsPty,
} from '../shared/conptyWindows';
import { getWindowsDefaultShell, resolveBareShellName, resolveLaunchableWindowsExe } from '../shared/shellResolution';
import { ENV_KEYS } from '../shared/constants';
import { containsControlChars } from '../shared/cwdShape';
import { createDefaultConfig } from './config';
import { ringBytes } from './ringLimits';
import { getProcessCreatedAtFt, getProcessStartTime, isPhantomExit, isPidAlive } from './phantomExit';
import { kernelStartOf } from '../shared/processStartTime';
import type { TallLook } from './tallLook';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_BUFFER_SIZE = 512 * 1024; // 512 KB
const SESSION_INCARNATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The daemon's own RPC auth-token namespace — must never reach a child shell. */
const RESERVED_AUTH_PREFIX = /^WMUX_AUTH/i;
/** The full reserved wmux namespace (auth token + identity vars). */
const RESERVED_PREFIX = /^WMUX_/i;

/** The Claude sign-in that withSecretEnv flags for a WSL account home's first-run mark. */
const CLAUDE_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

/**
 * Return a fresh copy of a caller-supplied env with the keys no caller can
 * legitimately supply removed. Applied to every supplied env, fresh create and
 * recovery replay alike (substrate invariant):
 *  - WMUX_AUTH*: the daemon's RPC auth token must never reach a child.
 *  - WMUX_SOCKET_PATH: only local (non-daemon) mode sets it; main never forces
 *    it for a daemon pane and the profile overlay skips WMUX_*. Present here it
 *    can only be a parent instance's path (a pre-fix persisted blob), which the
 *    CLI/MCP would try first and fail on with that instance's auth.
 *  - agent-nesting markers (CLAUDE_CODE_CHILD_SESSION, CLAUDECODE, …): a
 *    persisted blob written before main stripped them would otherwise replay
 *    them and turn a claude in the recovered pane into a nested session. The
 *    one exception is CLAUDE_CODE_SANDBOXED, which wmux sets on purpose for
 *    fan-out and automation panes (skips claude's folder-trust dialog).
 * None of these can be an intentional user/profile key, so this cannot strip
 * one; CLAUDE_CONFIG_DIR and other CLAUDE_* config are untouched.
 */
/**
 * The spawn env of a worker that carries secrets: `env` plus the secrets, and
 * for a WSL spawn each secret NAME appended to WSLENV with no path flag, so
 * the distro sees the values verbatim. The user's own WSLENV entries stay.
 * Only names go into WSLENV; values are never written anywhere but the
 * process env. Exported for tests.
 */
export function withSecretEnv(env: Record<string, string>, secretEnv: Record<string, string>, wsl: boolean): Record<string, string> {
  const out = { ...env, ...secretEnv };
  if (!wsl) return out;
  const names = Object.keys(secretEnv);
  // A Claude token: its account's home in the distro marks first-run setup
  // done (WSL_ACCOUNT_SH). The mark is a flag, never the value.
  if (secretEnv[CLAUDE_TOKEN_ENV]) {
    out[WSL_CLAUDE_TOKEN_MARK] = '1';
    names.push(WSL_CLAUDE_TOKEN_MARK);
  }
  out.WSLENV = mergeWslEnv(env.WSLENV, names);
  return out;
}

/** `lastActivity` is stamped on every output pump: kept as a number and formatted once when
 *  read. It stays an enumerable string property, so spreads, JSON and the state file see the
 *  same ISO string as before. Returns the stamp. */
export function trackLastActivity(meta: DaemonSession): () => void {
  let at = 0;
  let iso: string | undefined = meta.lastActivity;
  Object.defineProperty(meta, 'lastActivity', {
    enumerable: true, configurable: true,
    get: () => (iso ??= new Date(at).toISOString()),
    set: (value: string) => { iso = value; },
  });
  return () => { at = Date.now(); iso = undefined; };
}

function stripReservedSuppliedEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (RESERVED_AUTH_PREFIX.test(k)) continue;
    const upper = k.toUpperCase();
    if (upper === ENV_KEYS.SOCKET_PATH) continue;
    if (isNestingMarker(k) && upper !== CLAUDE_SANDBOXED_ENV) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Return a fresh env copy with the ENTIRE reserved WMUX_* namespace removed
 * (auth token + identity). Used only for the process.env fallback — a caller
 * that doesn't pre-resolve has supplied no forced identity, so a daemon that
 * was itself launched from a wmux pane must not leak its inherited
 * WMUX_WORKSPACE_ID/SURFACE_ID/SOCKET_PATH into the session. Mirrors the
 * main-side resolveSpawnEnv baseline strip. NOT applied to a supplied env,
 * which intentionally carries main's already-forced identity.
 */
function stripReservedNamespace(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (RESERVED_PREFIX.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** What prepareSpawn resolved for one create, carried across the spawn. */
interface PreparedSpawn {
  params: Parameters<DaemonSessionManager['prepareSpawn']>[0];
  cfg: DaemonConfig;
  /** Final, after an exec session's fallback-shell swap. */
  cmd: string;
  spawnArgs: string[];
  cwd: string;
  hostCwd: string;
  env: Record<string, string>;
  secretEnv: Record<string, string> | null;
  /** A restored user shell's credentials (#3049): spawn env only, never meta.env. */
  credentialEnv: Record<string, string> | null;
  /** The Claude file send setting at prepare time (shared/claudeFileSend.ts). */
  claudeFileSend: boolean;
  cols: number;
  rows: number;
  wsl: ResolvedWslCwd | undefined;
  /** #2771 — how the pane's process writes OSC 133 marks (DaemonPTYBridge.setupDataForwarding). */
  shellMarks: 'exec' | 'integrated' | 'plain';
}

/**
 * Internal type: session metadata + runtime resources.
 */
export interface ManagedSession {
  meta: DaemonSession;
  ptyProcess: IPty;
  ringBuffer: RingBuffer;
  bridge: DaemonPTYBridge;
  /** Structured prompt/command boundaries emitted by OSC 133 shell integration. */
  promptLog: PromptEventLog;
  /**
   * True when the session was created in deferred-output mode (recovery)
   * and is still waiting for a viewer to activate it — the desk's first
   * `resizeSession`, or a web client opening its stream or typing into it
   * (`activateDeferred`). Once activated, output capture starts and this
   * flips to `false` for the rest of the session's lifetime.
   */
  deferred: boolean;
  /**
   * True from recovery until something shows an agent is running in the pane
   * again: its banner is detected, one of its hooks reports, or the process
   * watch finds it (`confirmAgent`). Separate from `deferred` on purpose:
   * showing output says nothing about what runs there — a recovered pane is a
   * fresh shell whatever `lastDetectedAgent` still says.
   */
  recoveredAgentUnconfirmed: boolean;
  /**
   * True from recovery until the first `resizeSession`. A web viewer can
   * activate the pane before the desk's renderer reports its size; that first
   * resize then still gets the ConPTY repaint the unmute path requests.
   */
  firstGeometryPending: boolean;
  /**
   * #1464: the PTY was resized to a new geometry while its output was still
   * muted (recovery). Decides, when the unmute fires, whether the held output
   * may be replayed — on Windows a size change inside the drain window means
   * ConPTY's stale-geometry flush may be among it.
   */
  resizedWhileMuted?: boolean;
  /**
   * #1965: the ConPTY backend this PTY actually started on, as resolved by
   * `spawnWithConptyPolicy` (bundled, or in-box including a bundled spawn
   * that was demoted). Runtime only, never persisted: a recovered session
   * resolves it again when it respawns. 'inbox' off Windows.
   *
   * The bundled OpenConsole differs from the in-box ConPTY in two ways the
   * daemon has to know about: it emits nothing at all on resize (in-box
   * answers every resize with a full repaint), and it holds the shell's
   * output for about 3 s at startup until its DA1 query is answered.
   */
  conptyBackend: ConptyBackend;
  /**
   * xterm's `windowsPty` option for this session's PTY (ConPTY on Windows),
   * the same value the renderer gives its viewer. The restore snapshot
   * replays resizes under it. Undefined off Windows.
   */
  windowsPty?: XtermWindowsPty;
  /**
   * #766 — whether a desk renderer is actually SHOWING this pane (workspace +
   * tab active and the window itself visible), as last reported by the
   * renderer. Orthogonal to `meta.state`: an attached pane in a background
   * workspace stays 'attached' but is not visible. Consumed only by the phone
   * resize route — `attached && viewerVisible` keeps the desk's ownership of
   * the PTY geometry; attached-but-hidden lets the phone reshape the pane.
   *
   * Defaults to true and is reset to true on detach (not attach — the
   * renderer's mount-time report can land before its attach RPC): a renderer
   * that never reports (older build) behaves exactly as before #766, and a
   * renderer that does report sends the real value on mount and every flip.
   */
  viewerVisible: boolean;
  /** Set while the program draws on a taller screen for a moment (tallLook.ts): its PTY's size is not the pane's. */
  tallLook?: TallLook;
}

/**
 * Time to wait between resizing a deferred PTY and unmuting its data
 * forwarding. ConPTY emits any output queued at the prior geometry
 * synchronously after a resize; the delay lets that flush so we don't
 * capture mismatched-width bytes into the ring buffer.
 */
const DEFERRED_UNMUTE_DELAY_MS = 100;

// #1305: minimum gap between two restarts of a pending entry's retention
// clock. The clock is measured in days, so a finer restamp buys nothing, and
// each one costs a synchronous whole-file sessions.json write at the daemon.
const TOUCH_MIN_INTERVAL_MS = 60_000;

/**
 * Narrowest PTY geometry the daemon will ever apply, on create or resize.
 *
 * Root cause (2026-07-04, deterministic repro): resizing an interactive zsh
 * (macOS zsh 5.9) to cols <= 6 crashes it with SIGBUS inside `zle.so`
 * `resetvideo`/`zrefresh` (EXC_BAD_ACCESS / KERN_PROTECTION_FAILURE, raised
 * from the SIGWINCH handler) — 6/6 in a node-pty harness at cols 2-6, 0/6 at
 * cols >= 7, rows irrelevant (80x1 survives). Split/layout transitions
 * transiently compute 2-5-col geometries (the renderer floors at 2), and that
 * is exactly when panes were dying "randomly". 10 leaves margin over the
 * observed 6/7 boundary, which may shift with prompt width or locale. The
 * renderer's xterm view can briefly be narrower than the PTY during a layout
 * transition — harmless compared to a dead shell, and the next settled resize
 * reconciles them. (#1255: the renderer now skips sub-floor fits entirely —
 * shared constant, see shared/terminalGeometry.ts.)
 */
const clampCols = (cols: number): number => Math.max(MIN_SAFE_COLS, cols);
const clampRows = (rows: number): number => Math.max(MIN_SAFE_ROWS, rows);

/**
 * The listener limit for one event on the daemon's session manager. Node has
 * no per-event limit, so this applies to every event. Every subscriber is a
 * daemon subsystem that subscribes once at boot and stays for the daemon's
 * life; none subscribes per session or per reconnect. The busiest events:
 *  - 'session:died': promote bookkeeping, Codex thread-owner cleanup,
 *    usage-limit holds, the folder-trust refusal log, watched prompts, the
 *    awaiting verifier, the lifecycle broadcast/save, git and port context
 *    watchers, the detection agreement log, headless remote starts, the pane
 *    supervisor and the channel wake worker (src/daemon/index.ts and
 *    src/daemon/web/codexThreadOwner.ts);
 *  - 'session:destroyed': the same subsystems' cleanups, plus the
 *    tool-refusal tracker and the destroy broadcast.
 * With Node's default of 10 every daemon start warned
 * (MaxListenersExceededWarning) without any leak. The counts are pinned in
 * DaemonSessionManager.listeners.test.ts; the headroom is for new boot-time
 * subscribers, not for per-session listeners, which would be a leak.
 */
export const SESSION_MANAGER_MAX_LISTENERS = 24;

/**
 * Manages ConPTY session lifecycles within the daemon process.
 * No Electron dependencies — uses EventEmitter for all notifications.
 *
 * Events:
 *  - 'session:created'      → { session: DaemonSession }
 *  - 'session:destroying'   → { id: string } (just before; the session is still held)
 *  - 'session:destroyed'    → { id: string }
 *  - 'session:died'         → { id: string, exitCode: number | null }
 *  - 'session:interrupted'  → { id, exitCode, signal, cmd, lastActivityMsAgo }
 *      A PTY exit classified as involuntary (OS shutdown killing children —
 *      see shutdownKill.ts). The session is SUSPENDED, not dead: daemon/index
 *      dumps the buffer + persists so post-reboot recovery replays the same id.
 *  - 'session:phantomExit'  → { id, pid, pidCreatedAtFt, pidStartTime, pidStartKernel, exitCode,
 *                               signal, cmd, lastActivityMsAgo, raw }
 *      A PTY exit that reported no exit code and no signal while the shell pid
 *      is STILL ALIVE (node-pty's ConPTY socket-close path — see
 *      phantomExit.ts / issue #646). Mechanism only: no state is set and no
 *      death is announced here. daemon/index.ts owns the policy — it reaps the
 *      orphaned process tree and then runs the normal death flow, matching how
 *      the session:interrupted policy lives there too. `raw` is the verbatim
 *      node-pty payload, forwarded so the daemon log records the exact shape
 *      the native layer produced (this class cannot reach that logger).
 *  - 'session:stateChanged' → { id: string, state: DaemonSessionState }
 */
export class DaemonSessionManager extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(SESSION_MANAGER_MAX_LISTENERS);
  }

  private sessions = new Map<string, ManagedSession>();
  private config: DaemonConfig | null = null;

  /**
   * Injected by daemon/index.ts (keeps this class free of platform/shutdown
   * knowledge). Returns true when a PTY exit is an involuntary teardown
   * (system shutdown) → suspend for recovery instead of marking dead.
   * Default: never — behavior identical to pre-fix unless wired.
   */
  private involuntaryExitClassifier: (exitCode: number | null, signal?: number) => boolean =
    () => false;

  setInvoluntaryExitClassifier(fn: (exitCode: number | null, signal?: number) => boolean): void {
    this.involuntaryExitClassifier = fn;
  }

  /**
   * #1965: whether a desk renderer is receiving this session's PTY output
   * live right now (its session pipe has a client past the initial flush).
   * Injected by daemon/index.ts, which owns the pipes. Default: never, which
   * is also the truth for a manager no pipe server is wired to.
   *
   * Only desk renderers count. Web and phone viewers never answer terminal
   * queries (userInputGate), so the bytes reaching them change nothing.
   */
  private liveRendererProbe: (id: string) => boolean = () => false;

  setLiveRendererProbe(fn: (id: string) => boolean): void {
    this.liveRendererProbe = fn;
  }

  /** Whether a viewer attached to the session and its replay is not out yet (SessionPipe.awaitingReplay). */
  private replayPendingProbe: (id: string) => boolean = () => false;

  setReplayPendingProbe(fn: (id: string) => boolean): void {
    this.replayPendingProbe = fn;
  }

  /**
   * #2388: why a pane may not start in its folder (a task folder whose
   * removal did not finish), or null. Injected by daemon/index.ts, which
   * knows where that record lives. Checked for every spawn (a create, a
   * recovery, a restart, a promote) once its directory is final, before
   * anything is spawned. A folder locked while a pid is still pending is not
   * refused here: that session registers, and the removal's last look before
   * it deletes finds it and keeps the folder. Default: nothing is refused.
   */
  private spawnCwdRefusal: (cwd: string, session: { wslTarget?: WslTarget }) => string | null = () => null;

  setSpawnCwdRefusal(fn: (cwd: string, session: { wslTarget?: WslTarget }) => string | null): void {
    this.spawnCwdRefusal = fn;
  }

  /**
   * #2398: the job every pane shell spawned through node-pty joins, so it ends
   * with the daemon (paneJob.ts). Unset: shells are not tied to the daemon.
   */
  private paneJob: PaneJob | null = null;

  setPaneJob(job: PaneJob): void {
    this.paneJob = job;
  }

  /**
   * True for a session whose process tree is paused (health/paneTreePauses.ts):
   * every write to its terminal is then dropped here, at the one place every
   * writer goes through, so nothing queues in a terminal no process reads and
   * no Ctrl+C is turned into a signal that fires at resume. Writers that tell
   * their sender why check the pause themselves first.
   */
  private writeHeld: ((id: string) => boolean) | null = null;
  /** Writes dropped by writeHeld since start (doctor counter). */
  writesDroppedWhilePaused = 0;

  setWriteHeld(held: (id: string) => boolean): void {
    this.writeHeld = held;
  }

  /**
   * Whether the Claude file send setting is on (shared/claudeFileSend.ts).
   * Injected by daemon/index.ts, which reads main's file; asked for every
   * spawn, recovery included. Default: off.
   */
  private claudeFileSend: () => boolean = () => false;

  setClaudeFileSend(fn: () => boolean): void {
    this.claudeFileSend = fn;
  }

  private spawnCwdRefusalOf(prepared: PreparedSpawn): string | null {
    return this.spawnCwdRefusal(prepared.cwd, prepared.params.wslTarget ? { wslTarget: prepared.params.wslTarget } : {});
  }

  /** #2388: waits before each new read of a spawned shell's start time
   *  after a failed one (recordSpawnStartTime). Each read may take up to
   *  3 s itself (`ps` timeout). Overridable for tests. */
  spawnStartRetryDelaysMs: readonly number[] = [250, 1000, 2000];

  /** Optionally set config so that session.bufferSizeMb is respected. */
  setConfig(config: DaemonConfig): void {
    this.config = config;
  }

  /** Whether new rings compress: config.json's flag when it is set, else the
   *  Labs switch (on unless turned off), both as read at startup. */
  ringCompressionEnabled(): boolean {
    return this.config?.session.ringCompression ?? labsSettingsAtStartup().ringCompression;
  }

  private pendingRecovery = new Map<string, DaemonSession>();
  /**
   * #3049 — the pending recoveries held for main to start (a user shell on
   * main's hold list). In memory only and never on the record: every record
   * in pendingRecovery is persisted by buildState, and a held start must not
   * outlive this daemon.
   */
  private startPending = new Set<string>();
  private pendingCreates = new Map<string, symbol>();
  /**
   * Creates whose PTY is spawned but whose pid is still pending (#2398), by
   * their pendingCreates token: a cancelled attempt and its replacement under
   * the same id hold separate reservations. They count against maxSessions,
   * so overlapping creates cannot all pass the cap before any registers.
   */
  private spawningCreates = new Set<symbol>();

  /**
   * The desktop window that owns every pane's console window (Windows; see
   * shared/conptyParentWindow.ts), as main last reported it. Every spawn reads
   * it; null until main reports one, and again once main has gone.
   */
  private hostWindow: Buffer | null = null;

  cancelPendingCreates(): void { this.pendingCreates.clear(); }

  /**
   * Make `handle` the owner of every live pane's console window, and of each
   * one spawned from now on. Null only stops handing a window to new panes:
   * live ones are never sent a NULL owner. A destroyed window stops being
   * their owner by itself (Windows drops it), and one main merely lost touch
   * with is still a fine owner. Returns how many live sessions the request
   * reached.
   */
  setHostWindow(handle: Buffer | null): number {
    // Each reconnect and each adopted window reports again; the same window
    // changes nothing, so it costs no call per pane.
    if (handle === this.hostWindow || (handle && this.hostWindow?.equals(handle))) return 0;
    this.hostWindow = handle;
    if (!handle) return 0;
    let reached = 0;
    let declined = 0;
    for (const managed of this.sessions.values()) {
      if (managed.meta.state === 'dead' || managed.meta.state === 'suspended') continue;
      if (applyParentWindow(managed.ptyProcess, handle)) reached++;
      else declined++;
    }
    if (declined > 0) {
      console.log(`[DaemonSessionManager] host window: ${declined} session(s) cannot take a console owner (only a pty on the bundled ConPTY can)`);
    }
    return reached;
  }

  /** Preserve retry state; unattempted placeholders retain normal suspended expiry. */
  keepPendingRecovery(session: DaemonSession, error?: string): void {
    const pending: DaemonSession = { ...session, state: 'suspended' };
    // Older snapshots used this status text as an error even without a probe.
    // Clear that exact marker so existing placeholders can age out as well.
    if (error !== undefined && error !== 'WSL session is waiting to reconnect.') {
      pending.recoveryError = error;
      // #1305: start the retention clock the first time this entry becomes
      // pending, and NEVER restart it here. Both the per-boot re-seed in
      // recoverSessions and a failed retry land in this method, so restamping
      // here would renew every entry on every boot — exactly the immortality
      // the pending-recovery TTL exists to end.
      pending.recoveryPendingSince ??= new Date(Date.now()).toISOString();
    } else {
      delete pending.recoveryError;
      // No longer pending: drop the clock so a later failure starts a fresh
      // retention window instead of inheriting a stale one.
      delete pending.recoveryPendingSince;
    }
    this.pendingRecovery.set(session.id, pending);
  }

  /**
   * Hold `session` as a pending recovery because the terminal core did not
   * load (DaemonSession.holdReason). Unlike keepPendingRecovery it touches
   * neither recoveryError nor recoveryPendingSince: a hold starts no retention
   * clock, and a WSL entry's own clock, if it had one, stays as it was.
   */
  holdPendingRecovery(session: DaemonSession): void {
    this.pendingRecovery.set(session.id, { ...session, state: 'suspended', holdReason: 'terminal-core-missing' });
  }

  getPendingRecovery(id: string): DaemonSession | undefined {
    return this.pendingRecovery.get(id);
  }

  /**
   * #3049 — keep `session` as a pending recovery that main starts (with the
   * user shell's credentials) instead of anything starting it on its own.
   */
  holdForStart(session: DaemonSession): void {
    this.keepPendingRecovery(session);
    this.startPending.add(session.id);
  }

  /** Whether `id` is a pending recovery held for main to start (holdForStart). */
  isStartPending(id: string): boolean {
    return this.startPending.has(id);
  }

  /** The ids held for main to start, oldest hold first. */
  startPendingIds(): string[] {
    return [...this.startPending];
  }

  /**
   * #3049 — drop a pending recovery and its start hold without a
   * `session:destroyed` (which reads as the user closing the pane): a held
   * start that failed is kept again as an ordinary pending recovery
   * (keepPendingRecovery). Returns the record dropped.
   */
  dropPendingRecovery(id: string): DaemonSession | undefined {
    const pending = this.pendingRecovery.get(id);
    this.pendingRecovery.delete(id);
    this.startPending.delete(id);
    return pending;
  }

  /**
   * #1305: restart a pending-recovery entry's retention clock
   * (`recoveryPendingSince`), the timestamp StateWriter's pending-recovery TTL
   * reads.
   *
   * Call this ONLY for client-initiated interest in the pane (the Retry
   * button, an attach/reconnect). The boot background retry must not, or every
   * boot would renew the entry and it could never age out.
   *
   * @returns true when the clock actually moved, so the caller knows whether
   *   it has anything to persist. False for an id that is not pending, and for
   *   a repeat inside TOUCH_MIN_INTERVAL_MS — a held-down Retry button would
   *   otherwise force one synchronous whole-file state write per click for no
   *   change in meaning.
   */
  touchPendingRecovery(id: string): boolean {
    const pending = this.pendingRecovery.get(id);
    // An unattempted placeholder (no recoveryError) is governed by the ordinary
    // suspended TTL, so it has no clock to restart.
    if (!pending?.recoveryError) return false;
    // Date.now() rather than new Date() so the TTL's clock and this restamp
    // are the same clock under test.
    const now = Date.now();
    const since = Date.parse(pending.recoveryPendingSince ?? '');
    if (!Number.isNaN(since) && now - since < TOUCH_MIN_INTERVAL_MS) return false;
    pending.recoveryPendingSince = new Date(now).toISOString();
    return true;
  }

  /**
   * Synchronous native-shell API, for test doubles whose PTY has a pid on
   * return. A real Windows ConPTY does not (#2398), so this refuses it;
   * production callers use createSessionAsync.
   */
  createSession(params: Parameters<DaemonSessionManager['prepareSpawn']>[0]): DaemonSession {
    const cmd = this.resolveShellPath(params.cmd) || this.getDefaultShell();
    if (isWslShell(cmd)) throw new Error('WSL creation requires createSessionAsync');
    if (this.pendingCreates.has(params.id)) throw new Error(`Session '${params.id}' creation is already pending`);
    const prepared = this.prepareSpawn({ ...params, cmd });
    const cwdRefusal = this.spawnCwdRefusalOf(prepared);
    if (cwdRefusal) throw new Error(cwdRefusal);
    let conptyBackend: ConptyBackend = 'inbox';
    let ptyProcess: IPty;
    const spawnMark = this.paneJob?.spawnMark() ?? null;
    try {
      ptyProcess = spawnPtySync(this.spawnRequest(prepared, (backend) => { conptyBackend = backend; }));
    } catch (err) {
      throw this.spawnFailure(prepared, err);
    }
    return this.registerSpawned(prepared, ptyProcess, conptyBackend, spawnMark);
  }

  /**
   * Registers a pane whose shell runs already, left by the daemon before this
   * one (paneHandover.ts). `open` goes on with it at the size given. The ring
   * is filled as in a recovery, but nothing separates old output from new: the
   * same program goes on writing.
   */
  adoptSession(
    params: Parameters<DaemonSessionManager['prepareSpawn']>[0],
    open: (at: { command: string; cols: number; rows: number }) => IPty,
  ): DaemonSession {
    const cmd = this.resolveShellPath(params.cmd) || this.getDefaultShell();
    const wsl = params.wslTarget ? { cwd: params.cwd ?? '', target: params.wslTarget } : undefined;
    const prepared = this.prepareSpawn({ ...params, cmd, adopted: true }, wsl);
    const ptyProcess = open({ command: prepared.cmd, cols: prepared.cols, rows: prepared.rows });
    return this.registerSpawned(prepared, ptyProcess, 'bundled', null);
  }

  async createSessionAsync(params: Parameters<DaemonSessionManager['prepareSpawn']>[0]): Promise<DaemonSession> {
    const cmd = this.resolveShellPath(params.cmd) || this.getDefaultShell();
    if (this.pendingCreates.has(params.id)) throw new Error(`Session '${params.id}' creation is already pending`);
    // Every create now has an await (a WSL cwd probe, and on Windows the
    // ConPTY pid), so every create can be cancelled by destroySession while
    // it is pending.
    const token = Symbol(params.id);
    this.pendingCreates.set(params.id, token);
    try {
      const wsl = isWslShell(cmd)
        ? await resolveWslCwd(cmd, params.cwd, params.wslTarget, undefined, params.args)
        : undefined;
      if (this.pendingCreates.get(params.id) !== token) throw new Error('Session creation cancelled');
      const prepared = this.prepareSpawn({ ...params, cmd }, wsl);
      const cwdRefusal = this.spawnCwdRefusalOf(prepared);
      if (cwdRefusal) throw new Error(cwdRefusal);
      const cancelled = (): boolean => this.pendingCreates.get(params.id) !== token || this.sessions.has(params.id);
      let conptyBackend: ConptyBackend = 'inbox';
      let ptyProcess: IPty;
      const spawnMark = this.paneJob?.spawnMark() ?? null;
      this.spawningCreates.add(token);
      try {
        ptyProcess = await spawnPty(this.spawnRequest(prepared, (backend) => { conptyBackend = backend; }));
      } catch (err) {
        // A create cancelled while its pid was pending reports the cancel, not
        // the spawn error: a supervised restart restores the old tombstone on
        // any other error, which would bring a closed pane back.
        if (cancelled()) throw new Error('Session creation cancelled');
        throw this.spawnFailure(prepared, err);
      } finally {
        this.spawningCreates.delete(token);
      }
      // Re-checked after the await: the create may have been cancelled, or the
      // id taken, while the pid was pending. Never keep a half-made session.
      if (cancelled()) {
        try { ptyProcess.kill(); } catch { /* already gone */ }
        throw new Error('Session creation cancelled');
      }
      const created = this.registerSpawned(prepared, ptyProcess, conptyBackend, spawnMark);
      // Any placeholder this id had (WSL, or a held user shell) is the live
      // session now: one entry per id in listSessions.
      this.pendingRecovery.delete(params.id);
      this.startPending.delete(params.id);
      return created;
    } finally {
      if (this.pendingCreates.get(params.id) === token) this.pendingCreates.delete(params.id);
    }
  }

  private prepareSpawn(params: {
    wslAccountLoginEnvKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
    id: string;
    /**
     * The command to run as the pane's root process. OPTIONAL: absent means
     * "the daemon's configured default shell", which is resolved here so that
     * the platform tables / Store aliases / $SHELL decision lives in exactly
     * one place. Callers that want a default must OMIT this rather than pass
     * `''` — see resolveShellPath.
     */
    cmd?: string;
    /**
     * #1103 — validated WSL distro selection (`['-d', '<name>']`), only ever
     * for a wsl.exe cmd. Prepended IN FRONT of any integration args so
     * wsl.exe parses it as its own flag. The RPC boundary has already
     * enforced the exact shape; this is the spawn site.
     */
    args?: string[];
    /** Absent means the home directory. */
    cwd?: string;
    /**
     * The ORIGINAL spawn directory, replayed by recovery/restart.
     *
     * Only those paths pass it. A brand-new session omits it and `spawnCwd`
     * is initialised from the resolved `cwd`, which at that moment is the
     * directory we are actually spawning in. Recovery is different: it passes
     * the LIVE `meta.cwd` as `cwd` (so the pane comes back where the human
     * left it), and that value has been tracking OSC 7 — i.e. whatever the
     * pane's own process claimed. Re-deriving `spawnCwd` from it would let a
     * `cd`, or a forged OSC 7, become the immutable diff root across a daemon
     * restart. Replaying the persisted value keeps the one property the diff
     * route depends on: the pane's process cannot choose it.
     */
    spawnCwd?: string;
    wslTarget?: WslTarget;
    /**
     * The child environment. When provided it is treated as AUTHORITATIVE and
     * replayed verbatim — the caller (main process) has already run
     * buildSafeChildEnv + any workspace-profile overlay + forced identity, so
     * the daemon must NOT re-filter it (re-filtering would strip an intentional
     * *_KEY/*_TOKEN). Only the `?? process.env` fallback is filtered, for
     * direct/legacy callers that don't pre-resolve. This keeps the daemon
     * profile-agnostic and makes recovery (which replays the persisted
     * meta.env) reproduce the exact create-time environment.
     */
    env?: Record<string, string>;
    /**
     * A bot worker's named secrets: added to the spawned process's
     * environment ONLY — never to `meta.env`, so they are not persisted by
     * buildState, not returned by a session read and not replayed by a
     * recovery or a supervised restart (which never pass this). Validated
     * again here (sanitizeSecretEnv). For a WSL shell each NAME is added to
     * that spawn's WSLENV (no path flag, so values cross verbatim), again in
     * the spawn env only.
     */
    secretEnv?: Record<string, string>;
    /**
     * #3049 — a restored user shell's credential values, passed by main when
     * it starts the shell's placeholder. Like `secretEnv`, added to the
     * spawned process's environment ONLY, never to `meta.env`; unlike it, no
     * name is added to WSLENV, so a WSL pane gets what a new one does.
     * Cleaned again here (sanitizeCredentialEnv), never overrides a key `env`
     * carries, and refused for an exec unit or a supervised session.
     */
    credentialEnv?: Record<string, string>;
    cols?: number;
    rows?: number;
    agent?: { role: string; teamId: string; displayName: string };
    /** Recovery/restart replay only. Fresh sessions omit this and get a UUID. */
    incarnationId?: string;
    createdAt?: string;
    /**
     * Recovery passes the session's persisted lastActivity so the TTL reaper
     * can age out stale orphan shells (#557). Without this, createSession
     * stamps `now` on every boot, immortalising resurrected detached sessions.
     * Omitted for brand-new sessions, which correctly start at `now`.
     */
    lastActivity?: string;
    /**
     * Recovery passes the session's persisted per-session dead-TTL so a
     * recovered session keeps its create-time retention instead of being
     * restamped from the current config (codex P2). Omitted for brand-new
     * sessions, which take the config default.
     */
    deadTtlHours?: number;
    scrollbackData?: Buffer;
    /**
     * v2.8.1 hotfix: when true, the bridge starts muted so PTY output
     * is dropped until `resizeSession` fires. Recovery uses this so the
     * 80x24-vs-renderer-cols/rows mismatch window can't garble the
     * terminal display. The pre-filled `scrollbackData` (historical
     * buffer dump) is unaffected — it lives in the ring buffer
     * directly, not on the muted PTY data path.
     */
    deferOutput?: boolean;
    /** Set by adoptSession only: the shell runs already. */
    adopted?: true;
    /** With `adopted`: sets the terminal modes in force where `scrollbackData` begins. */
    modesBefore?: string;
    /** With `adopted`: its shell is in the middle of a command. */
    commandRuns?: boolean;
    /** With `adopted`: as the record has it. The credentials it is read from are not kept. */
    signInEnv?: boolean;
    /**
     * X8 exec-style unit: run `command` as the pane's root process via a
     * non-interactive wrapper shell (params.cmd, when classifiable, else a
     * known-good platform shell). Persisted on meta so recovery and the
     * supervisor replay the command itself, not an empty shell. OSC 133
     * shell integration is skipped (no prompt to mark).
     */
    exec?: { command: string };
    /**
     * X6 resume: a NON-persisted launch command used ONLY to spawn this
     * replay. When set (replay paths whose agent should resume — see
     * agentResume.toResumeCommand), buildExecArgs runs THIS command (e.g.
     * `claude --continue`) while `meta.exec.command` still stores the ORIGINAL
     * (`claude`). So first launch stays fresh, the badge/`wmux list` show the
     * launch command, and a restart/reboot revives the conversation. Ignored
     * unless `exec` is also set. Defaults to `exec.command`.
     */
    execLaunchCommand?: string;
    /** Phone handoff lineage, on the meta from creation (before the first hook can land). */
    handoffFrom?: StoredHandoffFrom;
    /** Vendor of the account chosen for this phone pane (its directory is in `env`). */
    paneAccount?: { vendor: PaneAccountVendor };
    /** Created through the web API: the longer detached retention applies. */
    remoteDurable?: true;
    /**
     * X8 supervision policy + sticky status. Fresh creates pass
     * status:'armed'; recovery replays the persisted value so a
     * runaway-guard 'stopped' survives reboots.
     */
    supervision?: DaemonSessionSupervision;
  }, wsl?: ResolvedWslCwd): PreparedSpawn {
    // Validate session ID to prevent path traversal, injection, or oversized keys
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(params.id)) {
      throw new Error(`Invalid session ID: must be 1-64 chars of [a-zA-Z0-9_-]`);
    }

    // Resolve effective config once. The daemon main calls setConfig()
    // before any createSession(); the createDefaultConfig() fallback only
    // covers tests / early-boot paths and keeps the default SSOT in
    // config.ts (createDefaultConfig) rather than re-hardcoding 200 / 24 here.
    const cfg = this.config ?? createDefaultConfig();

    // Guard against resource exhaustion from unbounded session creation.
    // Substrate 3.0 Tier-2 floor: refuse the new session (RESOURCE_EXHAUSTED)
    // — never evict an existing one to make room. The error message is
    // user-facing, so phrase it as an action the user can actually take.
    // The ceiling is configurable via session.maxSessions (default 200);
    // startup recovery derives its own soft cap as min(maxSessions, 40).
    //
    // Count only LIVE PTYs (attached/detached). DEAD tombstones linger in the
    // map until the TTL/memory reaper runs but hold no live PTY — counting
    // them would wrongly reject a new session under a low maxSessions the
    // moment a PTY dies (codex P2). `suspended` never sits in this runtime
    // map (it is a disk-only state the shutdown path demotes live sessions to
    // before persisting, and recovery re-creates them as `detached`).
    const maxSessions = cfg.session.maxSessions;
    let liveCount = this.spawningCreates.size;
    for (const m of this.sessions.values()) {
      if (m.meta.state === 'attached' || m.meta.state === 'detached') liveCount++;
    }
    if (liveCount >= maxSessions) {
      throw new Error(
        `Cannot create new terminal: ${maxSessions} active sessions already running. ` +
          `Close some panes (or restart wmux) and try again.`,
      );
    }

    if (this.sessions.has(params.id)) {
      throw new Error(`Session '${params.id}' already exists`);
    }

    // Clamped for the same reason as resizeSession: spawning zsh directly INTO
    // a <=6-col PTY hits the same zle.so SIGBUS as resizing into one.
    const cols = clampCols(params.cols ?? DEFAULT_COLS);
    const rows = clampRows(params.rows ?? DEFAULT_ROWS);
    // Expand a leading `~`: this cwd can arrive straight off an RPC/CLI/MCP
    // argument that no shell ever touched, so `~/projects/foo` would otherwise
    // stay literal and silently fall back to $HOME (or throw as an unreadable
    // cwd). Single choke point — every caller-supplied cwd converges here.
    let cmd = this.resolveShellPath(params.cmd) || this.getDefaultShell();
    const cwd = wsl?.cwd ?? (params.cwd ? expandTilde(params.cwd) : os.homedir());
    const hostCwd = wsl ? os.homedir() : cwd;
    // A bot worker's secrets: validated again here. A WSL spawn also names
    // them in WSLENV (below), since the Windows env reaches the distro only
    // through it.
    let secretEnv: Record<string, string> | null = null;
    if (params.secretEnv !== undefined) {
      secretEnv = sanitizeSecretEnv(params.secretEnv);
      if (!secretEnv) throw new Error('Invalid session secretEnv');
    }
    let credentialEnv: Record<string, string> | null = null;
    if (params.credentialEnv !== undefined) {
      credentialEnv = sanitizeCredentialEnv(params.credentialEnv);
      if (!credentialEnv || params.exec || params.supervision) throw new Error('Invalid session credentialEnv');
    }

    // Resolve the child environment. A caller-supplied env is AUTHORITATIVE —
    // main already ran buildSafeChildEnv + the workspace-profile overlay +
    // forced identity, and recovery replays the persisted (already-resolved)
    // meta.env. Re-filtering here would strip an intentional *_KEY/*_TOKEN, so
    // we trust a supplied env verbatim and only filter the process.env fallback
    // (direct/legacy callers that don't pre-resolve). The daemon stays
    // profile-agnostic — it never needs to know what a "profile" is.
    //
    // SUBSTRATE INVARIANT (not profile policy): regardless of caller, the
    // daemon's own RPC auth token must never reach a child shell. We always
    // drop the WMUX_AUTH* namespace even from a supplied env — it is reserved
    // (a profile can never set it) so this can't strip a user/profile key. This
    // bounds the trusted-env contract: a misbehaving/legacy caller that passes
    // a raw env can at worst leak ITS inherited vars, never wmux's auth token.
    // The same pass drops WMUX_SOCKET_PATH and agent-nesting markers, which no
    // caller supplies on purpose either (see stripReservedSuppliedEnv), so new
    // and recovered panes alike come up without them.
    //
    // The fallback (no supplied env) carries NO caller-forced identity, so it
    // also drops the whole WMUX_* namespace — otherwise a daemon launched from
    // a wmux pane would leak its own inherited WMUX_WORKSPACE_ID/SURFACE_ID/
    // SOCKET_PATH into a session that should have none. Mirrors resolveSpawnEnv.
    // KNOWN LIMITATION: WMUX_WORKSPACE_ID / WMUX_SURFACE_ID /
    // WMUX_WORKSPACE_NAME are replayed as persisted. They are spawn-time stamps:
    // a sessions.json written before the main-side identity-strip fix can carry
    // a parent pane's ids, and a pane later adopted into another workspace or
    // onto a new surface keeps its old ids (MEMBER_ID / PTY_ID are the session
    // id, which recovery keeps, so they stay correct). Re-deriving them on
    // replay would need session→workspace/surface plumbing the daemon
    // deliberately does not have.
    const env = params.env
      ? stripReservedSuppliedEnv(params.env)
      : stripReservedNamespace(buildSafeChildEnv(globalThis.process.env));

    // X6 ③: stamp the pane's own daemon session id into its env so the Claude
    // hook bridge can attribute its resume-binding capture to the EXACT pane
    // (per-pane routing). The daemon is the only layer that knows this id at
    // spawn time — the renderer cannot supply a surfaceId at pty.create because
    // a surface is minted only AFTER the pty exists, so WMUX_SURFACE_ID never
    // reaches the shell. Set AFTER the reserved-namespace strip so it survives;
    // recovery replays meta.env (and re-stamps the same id), keeping it stable
    // across reboot. This is the join key the spool ingest matches on.
    env[ENV_KEYS.PTY_ID] = params.id;

    // Instance-isolation suffix: force the child onto THIS daemon's instance (its
    // own inherited WMUX_DATA_SUFFIX), overriding whatever a replayed session.env
    // blob carried. The recovery path above runs stripReservedSuppliedEnv, which
    // keeps the rest of WMUX_* — so a persisted (or hand-edited) WMUX_DATA_SUFFIX would
    // otherwise survive verbatim and could point a recovered pane at a DIFFERENT
    // instance's control pipe. Sourced ONLY from the daemon's own process.env (the
    // authoritative instance key, inherited from main at spawn), never a child-
    // supplied value. The delete branch is the security-critical half: a
    // production daemon (no suffix) recovering a '-dev'-tainted blob must SCRUB the
    // key, not leave the child on the dev pipe.
    // Scrub ANY case-variant first (a replayed / hand-edited blob may carry
    // `wmux_data_suffix` or mixed case; Windows process env is case-insensitive,
    // so a stray variant would otherwise reach the child even after we set the
    // canonical key). Then apply the daemon's own value, or leave it absent.
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === ENV_KEYS.DATA_SUFFIX) delete env[k];
    }
    if (globalThis.process.env[ENV_KEYS.DATA_SUFFIX]) {
      env[ENV_KEYS.DATA_SUFFIX] = globalThis.process.env[ENV_KEYS.DATA_SUFFIX] as string;
    }

    // The daemon (and main, which built a supplied env from its own) runs with
    // NoDefaultCurrentDirectoryInExePath set so its helper spawns never pick an
    // executable out of a working directory. A pane is the user's own shell:
    // drop the variable when wmux added it, so cmd.exe there keeps finding
    // `.\tool.exe` by bare name exactly as it does outside wmux. Applied here,
    // after every source (supplied, replayed, fallback) has been merged.
    withoutExeSearchGuard(env);

    // Phone workspace panes: a gone account directory is dropped with a warning
    // (recovery), never handed to the CLI to recreate as an empty config.
    dropMissingAccountDirs(params.id, env, (message) => console.warn(message));

    let spawnArgs: string[] = isWslDistroSpawnArgs(cmd, params.args) ? [...params.args] : [];
    // An exec unit runs a program with no shell prompt; a shell given wmux's
    // integration marks every prompt.
    let shellMarks: PreparedSpawn['shellMarks'] = params.exec ? 'exec' : 'plain';
    if (wsl) {
      const injection = buildWslInjection({ target: wsl.target, cwd, env,
        integrationDir: getWmuxDir(), bashInit: BASH_INIT,
        wslAccountLoginEnvKey: params.wslAccountLoginEnvKey,
        execCommand: params.exec ? (params.execLaunchCommand ?? params.exec.command) : undefined,
      });
      spawnArgs = injection.args;
      // A replayed env's account variables that this spawn no longer sends
      // (the account folder is gone, or the mark dropped) must not survive the merge.
      for (const name of WSL_ACCOUNT_INJECTED_VARS) if (!(name in injection.env)) delete env[name];
      Object.assign(env, injection.env);
      if (!params.exec) shellMarks = 'integrated';
    } else if (params.exec) {
      // X8 exec unit: the command IS the pane process — no interactive
      // shell session, so OSC 133 injection is skipped (no prompt to mark,
      // and injection args would collide with the wrapper argv). When the
      // resolved shell's family is unknown we swap to a known-good platform
      // shell rather than guess argv for it.
      //
      // X6: spawn the (possibly resume-rewritten) launch command, but persist
      // the ORIGINAL below (meta.exec.command). Replay-only callers set
      // execLaunchCommand; brand-new sessions omit it → spawn === persisted.
      const launchCommand = params.execLaunchCommand ?? params.exec.command;
      // #1620: on a factory-default Windows client, powershell.exe resolves an
      // npm agent (`codex`) to its .ps1 shim, which Restricted blocks.
      // A phone workspace pane re-exports its account keys after the login
      // profile, so the agent runs on the account the pane was created on.
      let execArgs = buildExecArgs(cmd, pinAccountEnv(params.id, cmd, launchCommand, env), windowsPowerShellPolicyArgs(cmd));
      if (!execArgs) {
        cmd = this.resolveExecFallbackShell();
        execArgs = buildExecArgs(cmd, pinAccountEnv(params.id, cmd, launchCommand, env), windowsPowerShellPolicyArgs(cmd));
      }
      if (!execArgs) {
        throw new Error(`No usable wrapper shell for exec session (resolved: ${cmd})`);
      }
      spawnArgs = execArgs;
    } else {
      // Shell integration: dot-source our OSC 133 init script when the shell
      // is a supported family (pwsh/bash). Unknown shells (cmd.exe, zsh, etc.)
      // get a plain spawn with no args and silently skip integration.
      try {
        const injection = buildSpawnInjection(cmd);
        if (injection) {
          // zsh ZDOTDIR 가로채기: injection이 ZDOTDIR을 wmux 디렉토리로 덮어쓰기
          // 전에, 사용자의 원래 ZDOTDIR(없으면 HOME)을 WMUX_USER_ZDOTDIR로 보존한다.
          // stub .zshenv/.zshrc가 이 값으로 사용자 설정을 복원하므로, 보존을
          // 빠뜨리면 사용자 .zshrc(PATH/alias 등)가 통째로 날아간다.
          if (classifyShell(cmd) === 'zsh' && !env['WMUX_USER_ZDOTDIR']) {
            env['WMUX_USER_ZDOTDIR'] = env['ZDOTDIR'] || env['HOME'] || os.homedir();
          }
          spawnArgs = injection.args;
          for (const [k, v] of Object.entries(injection.env)) {
            env[k] = v;
          }
          shellMarks = 'integrated';
        }
      } catch (err) {
        // Integration install failure must not break session creation.
        // eslint-disable-next-line no-console
        console.warn('[DaemonSessionManager] shell integration unavailable:', err);
      }
    }

    // The integration scripts bail on WMUX_SHELL_INTEGRATION=0 (a WSL pane
    // forwards the pane's own value), and then the shell writes no marks.
    if (shellMarks === 'integrated' && env.WMUX_SHELL_INTEGRATION === '0') shellMarks = 'plain';

    return { params, cfg, cmd, spawnArgs, cwd, hostCwd, env, secretEnv, credentialEnv, claudeFileSend: this.claudeFileSend(), cols, rows, wsl, shellMarks };
  }

  /**
   * The spawn request for a prepared session.
   *
   * node-pty throws on a missing/invalid shell binary or an unreadable cwd,
   * and since 1.2.0-beta reports a Windows CreateProcess failure as an exit
   * before the pid is known, which spawnPty turns back into the same throw
   * (#2398). spawnFailure gives either an actionable message. (useConpty is a
   * Windows-only hint; node-pty ignores it elsewhere.)
   *
   * #910/#1932: Windows spawns against node-pty's bundled conpty.dll (the
   * in-box ConPTY drops mouse DECSETs on Windows 10 and swallows sixel on
   * Windows 11; see shouldUseBundledConpty). If the bundled DLL itself is
   * missing/corrupt (a packaging failure), fall back to in-box exactly once —
   * any other failure keeps failing, because PaneSupervisor's restart backoff
   * exists to absorb transient ConPTY errors (87) and a broad fallback would
   * silently demote the pane to mouse-less forever.
   */
  private spawnRequest(prepared: PreparedSpawn, onBackend: (backend: ConptyBackend) => void): SpawnPtyRequest {
    const { params, cmd, spawnArgs, hostCwd, env, secretEnv, credentialEnv, claudeFileSend, cols, rows, wsl } = prepared;
    // The file send variable goes to the process only, like a worker's
    // secrets: kept out of meta.env, a recovered pane follows the setting as
    // it is then, not as it was when the pane was first created.
    const processOnly = { ...claudeFileSendEnv(claudeFileSend), ...(secretEnv ?? {}) };
    // #3049 — a restored user shell's credentials reach the process only too,
    // and name nothing in WSLENV (withSecretEnv would).
    const spawnEnv = credentialEnv ? mergeCredentialEnv(env, credentialEnv) : env;
    return {
      command: cmd,
      args: spawnArgs,
      options: {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: hostCwd,
        // A worker's secrets reach the process only; meta.env below is
        // `env` itself, without them (and without their WSLENV names).
        env: Object.keys(processOnly).length > 0 ? withSecretEnv(spawnEnv, processOnly, !!wsl || isWslShell(cmd)) : spawnEnv,
      },
      useBundledConpty: shouldUseBundledConpty(
        process.platform,
        parseWindowsBuildNumber(os.release()),
        parseConptyBackendOverride(process.env[CONPTY_BACKEND_ENV]),
      ),
      // #910 dogfood: the notices below are what makes a "shipped, still
      // broken" report diagnosable — they say which backend actually started,
      // on every spawn, and name any demotion.
      onNotice: (level, message) => {
        const line = `[DaemonSessionManager] session ${params.id}: ${message}`;
        if (level === 'warn') console.error(line);
        else console.log(line);
      },
      onBackend,
      parentWindow: () => this.hostWindow,
    };
  }

  private spawnFailure(prepared: PreparedSpawn, err: unknown): Error {
    // Kept as is: its code is what holds a restored session (promote) and tags
    // the pipe answer, and its message already says what failed and what to do.
    if (isTerminalCoreMissing(err) && err instanceof Error) return err;
    const detail = err instanceof Error ? err.message : String(err);
    return new Error(`Failed to start shell "${prepared.cmd}" in "${prepared.cwd}": ${detail}`);
  }

  /**
   * registerSession for a shell this create just spawned. A throw there would
   * otherwise leave the shell running with no session to reach it: it is
   * killed, and any part of the session already registered is dropped.
   */
  private registerSpawned(
    prepared: PreparedSpawn,
    ptyProcess: IPty,
    conptyBackend: ConptyBackend,
    spawnMark: bigint | null,
  ): DaemonSession {
    try {
      return this.registerSession(prepared, ptyProcess, conptyBackend, spawnMark);
    } catch (err) {
      const half = this.sessions.get(prepared.params.id);
      if (half?.ptyProcess === ptyProcess) {
        half.bridge.cleanup();
        this.sessions.delete(prepared.params.id);
      }
      try { ptyProcess.kill(); } catch { /* already gone */ }
      throw err;
    }
  }

  /** Builds and registers the session around a PTY whose pid is known. */
  private registerSession(
    prepared: PreparedSpawn,
    ptyProcess: IPty,
    conptyBackend: ConptyBackend,
    spawnMark: bigint | null,
  ): DaemonSession {
    const { params, cfg, cmd, cwd, env, secretEnv, credentialEnv, cols, rows, wsl, shellMarks } = prepared;
    // The Rust core puts each pane in its own kill-on-close job already.
    if (ptyBackend(ptyProcess) === 'node') this.paneJob?.contain(ptyProcess.pid, spawnMark);
    const now = new Date().toISOString();
    const meta: DaemonSession = {
      id: params.id,
      state: 'detached',
      incarnationId: params.incarnationId &&
        SESSION_INCARNATION_ID_PATTERN.test(params.incarnationId)
        ? params.incarnationId
        : randomUUID(),
      createdAt: params.createdAt ?? now,
      // #557: recovery passes the persisted timestamp; a brand-new session
      // takes `now`. Resetting to `now` unconditionally (the old behaviour)
      // immortalised orphan shells — a TTL could never fire post-restart.
      lastActivity: params.lastActivity ?? now,
      pid: ptyProcess.pid,
      cmd,
      cwd,
      ...(wsl ? { wslTarget: wsl.target } : {}),
      // Same value as `cwd` for a brand-new session, and deliberately a second
      // field: `cwd` is about to start tracking OSC 7 (see the bridge's 'cwd'
      // handler) and will diverge the first time anything in the pane changes
      // directory. Anything that ACTS on a pane's directory must read this one,
      // which the pane's own process has no way to influence — hence recovery
      // replays the persisted value rather than letting the (by then
      // OSC-7-tracked) `cwd` re-seed it. See `params.spawnCwd`.
      spawnCwd: params.spawnCwd ?? cwd,
      env,
      cols,
      rows,
      // Per-session dead-TTL. codex #5: captured at create time and the
      // reaper reads the per-session value, so a later config change applies
      // only to NEW sessions. Recovery passes the persisted value
      // (params.deadTtlHours) so a recovered session keeps its create-time
      // retention; a brand-new session takes the current config default
      // (codex P2 — recovery must not silently restamp existing retention).
      deadTtlHours: params.deadTtlHours ?? cfg.session.deadSessionTtlHours,
      signInEnv: params.adopted ? params.signInEnv : [env, secretEnv, credentialEnv].some((e) => !!e && Object.keys(e).some(isContinueSignInName)),
    };
    if (params.agent) {
      meta.agent = params.agent;
    }
    // #1103 — persist the distro selection so replays (recovery, supervised
    // restart, promote) re-spawn the same distro. Re-validated here even
    // though the RPC boundary already checked: createSession has direct
    // callers too, and this field becomes spawn argv.
    if (wsl || isWslDistroSpawnArgs(cmd, params.args)) {
      meta.args = wsl ? ['-d', wsl.target.distribution] : [...params.args!];
    }
    if (params.exec) {
      meta.exec = { command: params.exec.command };
    }
    if (params.handoffFrom) meta.handoffFrom = { ...params.handoffFrom };
    if (params.paneAccount) meta.paneAccount = { vendor: params.paneAccount.vendor };
    if (params.remoteDurable) meta.remoteDurable = true;
    if (params.supervision) {
      // Own copy — meta is persisted via buildState and must not alias
      // caller-held objects (recovery replays the persisted blob verbatim).
      meta.supervision = {
        restart: params.supervision.restart,
        limit: { ...params.supervision.limit },
        status: params.supervision.status,
        // U-PERM: carry the consent-gated restore bit into the persisted meta so
        // recovery/restart replay can honor it. Omitted from the own-copy above
        // would silently disable the whole feature (tsc-invisible: optional field).
        ...(params.supervision.restorePermissionMode === true ? { restorePermissionMode: true } : {}),
      };
    }

    // Ring buffer for scrollback — use config's bufferSizeMb if available
    const bufferSize = this.config
      ? ringBytes(this.config.session.bufferSizeMb, DEFAULT_BUFFER_SIZE)
      : DEFAULT_BUFFER_SIZE;
    const ringBuffer = new RingBuffer(bufferSize, ptyBackend(ptyProcess), {
      compress: this.ringCompressionEnabled(),
      label: params.id,
    });
    // Replays parse each stretch of the ring at the size it was written at.
    // Recovered scrollback below is assumed to be at the spawn size.
    ringBuffer.noteGeometry(cols, rows);

    // Pre-fill ring buffer with saved scrollback (session recovery).
    //
    // MUST stay ahead of the `bridge.setupDataForwarding` call below: that is
    // where the OutputModeTracker is built, and it primes itself by reading
    // whatever the ring already holds. Filling the ring afterwards would leave
    // the tracker blind to the restored bytes, and a session recovered mid-vim
    // would replay its alt-screen frames onto a client still on the normal
    // buffer — the exact garbling util/outputModeTracker.ts exists to prevent.
    if (params.scrollbackData && params.scrollbackData.length > 0) {
      // A smaller buffer than the last daemon's drops the start of the text, and
      // a mode switched on there is still on in the program that runs.
      const dropped = params.adopted ? params.scrollbackData.length - bufferSize : 0;
      if (dropped > 0) params.modesBefore = (params.modesBefore ?? '') + params.scrollbackData.toString('utf8', 0, dropped);
      ringBuffer.write(params.scrollbackData);
      // The ring holds its own copy. The listeners below capture `params`, so
      // without this the whole dump would stay alive as long as the session.
      params.scrollbackData = undefined;
      // #952: the dump repainted the DEAD process's screen, but the fresh
      // process spawned above starts from an empty ConPTY whose absolute
      // coordinates begin at row 1 — any restored rows left in the viewport
      // get overdrawn by its first absolute repaint (PSReadLine, TUIs). The
      // seam scrolls the restored screen fully into scrollback and homes the
      // cursor, so the new prompt lands on the empty viewport both sides
      // agree on. Written into the ring (not the PTY): it is display state
      // for clients, and it must sit between the dump and the first live
      // bytes on every future replay of this ring.
      if (!params.adopted) ringBuffer.write(Buffer.from(restoreSeam(rows), 'utf8'));
    }

    // Bridge: PTY data → RingBuffer + events
    const bridge = new DaemonPTYBridge();
    const promptLog = new PromptEventLog();

    const deferred = params.deferOutput === true;
    const write = ptyProcess.write.bind(ptyProcess);
    ptyProcess.write = (data: string | Buffer): void => {
      if (this.writeHeld?.(params.id)) {
        this.writesDroppedWhilePaused++;
        return;
      }
      write(data);
    };
    const markActivity = trackLastActivity(meta);
    const managed: ManagedSession = {
      meta,
      ptyProcess,
      ringBuffer,
      bridge,
      promptLog,
      deferred,
      recoveredAgentUnconfirmed: deferred,
      firstGeometryPending: deferred,
      conptyBackend,
      windowsPty: xtermWindowsPty(process.platform, parseWindowsBuildNumber(os.release())),
      viewerVisible: true,
    };
    this.sessions.set(params.id, managed);

    // Forward bridge events to manager-level events
    bridge.on('idle', (payload) => {
      markActivity();
      this.emit('session:idle', payload);
    });

    // 'active' (start of an output burst), 'agent' (AgentDetector status
    // event), 'critical' (sensitive action approval request): forward to
    // session manager so daemon/index.ts can broadcast them to the main
    // process. Without this re-emission, daemon mode loses all notification
    // signal even though DaemonPTYBridge detects it correctly.
    bridge.on('active', (payload) => {
      this.emit('session:active', payload);
    });

    bridge.on('agent', (payload) => {
      this.emit('session:agent', payload);
    });

    bridge.on('critical', (payload) => {
      this.emit('session:critical', payload);
    });

    bridge.on('usageLimit', (payload) => {
      this.emit('session:usageLimit', payload);
    });

    bridge.on('providerWait', (payload) => {
      this.emit('session:providerWait', payload);
    });

    bridge.on('turnInterrupted', (payload) => {
      this.emit('session:turnInterrupted', payload);
    });

    bridge.on('inputSubmitted', (payload) => {
      this.emit('session:inputSubmitted', payload);
    });

    // A human answered the dialog this pane was blocked on (see noteInput).
    bridge.on('answered', (payload) => {
      this.emit('session:answered', payload);
    });

    // Stdin or output on a pane blocked on a human: the awaiting-state screen
    // verifier in daemon/index.ts schedules its check off this.
    bridge.on('awaitingActivity', (payload) => {
      this.emit('session:awaitingActivity', payload);
    });

    // A key or click reached the pane: a pending remote terminal-prompt answer
    // is refreshed off this (daemon/index.ts → ApprovalRegistry.noteFenceInput).
    bridge.on('fenceInput', (payload) => {
      this.emit('session:fenceInput', payload);
    });
    bridge.on('typedInput', (payload) => {
      this.emit('session:typedInput', payload);
    });

    // OSC 133 shell integration markers — daemon-side parsing populates
    // PromptEventLog (canonical, byte-offset indexed); this re-emit teases
    // out the same parsed PromptEvent so main-process notification routing
    // can tee the D (command_end) marker to the EventBus as a
    // `source:'osc133'` agent.lifecycle event. Without it, daemon-backed
    // panes (the default production path) miss osc133 lifecycle entirely
    // even though the daemon detects every marker correctly.
    bridge.on('prompt', (payload) => {
      this.emit('session:prompt', payload);
    });

    // Desktop-notification sequences (OSC 9/777/99) parsed in the bridge.
    // Re-emitted so daemon/index.ts can broadcast them to main, which tees
    // them onto the EventBus as `notification.received` — same projection
    // pattern as session:prompt above.
    bridge.on('notification', (payload) => {
      this.emit('session:notification', payload);
    });

    bridge.on('cwd', (payload: { sessionId: string; cwd: string }) => {
      // Change-guard: OSC 7 / prompt scrape can re-report the SAME cwd on every
      // prompt. Only act on a real change so the daemon/index.ts persistence
      // write (and the renderer broadcast) fire on cd, not on every prompt —
      // keeps the immediate cwd persistence cheap (no write amplification).
      if (meta.cwd === payload.cwd) return;
      // #1729 — OSC 7 percent-decoding or a wrapped prompt can carry a control
      // character; such a value names no directory and would break recovery.
      if (containsControlChars(payload.cwd)) return;
      // Only `cwd`. `meta.spawnCwd` stays at the spawn value on purpose — this
      // payload originates in terminal output, which any process in the pane
      // can write, so it may not move a directory anything acts on.
      meta.cwd = payload.cwd;
      // Forward across the daemon→main boundary so the renderer can live-update
      // the per-surface cwd (tab tooltip + "Working directories" menu). Without
      // this, daemon mode (the default path) only kept cwd in daemon-local
      // meta and the UI never saw a change. Mirrors the session:prompt tee.
      this.emit('session:cwd', payload);
    });

    bridge.on('title', (payload: { sessionId: string; title: string }) => {
      // Forward across the daemon→main boundary so the renderer can set the
      // per-surface tab title (e.g. Claude Code `/rename`). Mirrors session:cwd.
      this.emit('session:title', payload);
    });

    bridge.on('outputActivity', markActivity);

    // The agent's mid-turn state, kept on meta so it is persisted: a daemon
    // that dies mid-turn leaves it set, and the next daemon's recovery reads
    // it to continue that turn. daemon/index.ts persists on the event.
    bridge.on('agentTurn', (payload: { sessionId: string; runningSince: number | null }) => {
      if (payload.runningSince === null) delete meta.turnRunningSince;
      else meta.turnRunningSince = payload.runningSince;
      this.emit('session:agentTurn', payload);
    });

    bridge.on('exit', (payload: { sessionId: string; exitCode: number | null; signal?: number }) => {
      // Shutdown-kill classification (reboot-reattach RCA 2026-07-02): an OS
      // shutdown kills PTY children before the daemon. Persisting those exits
      // as 'dead' purged exactly the in-use sessions from recovery. Classified
      // exits suspend instead — recovery replays them under the same id.
      const involuntary = this.involuntaryExitClassifier(payload.exitCode, payload.signal);
      // #646: a code-less, signal-less exit whose pid is still alive is not a
      // death at all — it is node-pty's conout-socket-close path firing while
      // powershell.exe keeps running. Believing it tombstoned the session and
      // orphaned the live shell + agent. Checked BEFORE the dead/suspended
      // classification because both of those record an exit that didn't happen.
      const phantom =
        !involuntary && isPhantomExit(payload.exitCode, payload.signal, meta.pid, isPidAlive);
      const lastActivityMsAgo = Date.now() - new Date(meta.lastActivity).getTime();
      if (phantom) {
        // The bridge's PTY object is unusable either way (its outSocket is
        // already destroyed), so release its timers/listeners here. State and
        // the death announcement are the policy layer's call.
        managed.bridge.cleanup();
        this.emit('session:phantomExit', {
          id: params.id,
          pid: meta.pid,
          exitCode: payload.exitCode,
          signal: payload.signal,
          cmd: meta.cmd,
          lastActivityMsAgo,
          // Identity of the pid we are about to ask the policy layer to kill.
          pidCreatedAtFt: meta.pidCreatedAtFt,
          pidStartTime: meta.pidStartTime,
          pidStartKernel: meta.pidStartKernel,
          // Carried, not logged here: this class has no access to the daemon's
          // file logger, and a console.log would never reach the daemon log
          // the native-layer investigation actually reads. index.ts prints it
          // on the [lifecycle] line.
          raw: JSON.stringify(payload),
        });
        return;
      }
      meta.state = involuntary ? 'suspended' : 'dead';
      meta.exitCode = payload.exitCode;
      // Kept beside the code: a killed shell reports exit code 0, and a client
      // that reads the tombstone instead of the live event needs the signal to
      // tell it from `exit`.
      meta.exitSignal = typeof payload.signal === 'number' ? payload.signal : null;
      // Clean up bridge timers/listeners to prevent leaks when sessions die naturally
      managed.bridge.cleanup();
      // Its live screens (native terminals) go now, not after their idle drop.
      dropLiveScreens(managed);
      // Enrich the death event with forensics so the daemon can log WHY a PTY
      // exited: code/signal, the shell, and how long it had been idle before
      // dying. Silent PTY deaths (no log, no recorded exitCode) made the
      // "powershell exits -1 under claude" report undiagnosable.
      const forensics = {
        id: params.id,
        exitCode: payload.exitCode,
        signal: payload.signal,
        cmd: meta.cmd,
        lastActivityMsAgo,
      };
      if (involuntary) {
        this.emit('session:interrupted', forensics);
        this.emit('session:stateChanged', { id: params.id, state: 'suspended' as DaemonSessionState });
        return;
      }
      this.emit('session:died', forensics);
      this.emit('session:stateChanged', { id: params.id, state: 'dead' as DaemonSessionState });
    });

    // Set up data forwarding (PTY → RingBuffer + events), hooking the
    // prompt/command log so OSC 133 markers populate a structured journal.
    // For deferred (recovery) sessions we mute the data path before any
    // PTY output can land — `activateDeferred` unmutes once a viewer
    // attaches (the renderer's first resize, or a web stream or input).
    if (deferred) {
      bridge.setMuted(true);
    }
    // #1965: the bundled OpenConsole holds the shell's output until its
    // startup DA1 is answered (about 3 s otherwise). Answer it here when no
    // renderer will: the backend is bundled, and the chunk is not reaching a
    // renderer live — muted (recovery) or no flushed session pipe yet. The
    // backend is read when the query arrives, not here, so tests can set it.
    if (!params.adopted) bridge.armStartupDa1Reply(
      () => managed.conptyBackend === 'bundled'
        && (bridge.isMuted || !this.liveRendererProbe(params.id)),
      () => console.log(`[DaemonSessionManager] session ${params.id}: answered the bundled ConPTY startup DA1`),
    );
    if (isWslShell(cmd) || isWslDistroSpawnArgs(cmd, params.args)) bridge.markWslDistro();
    bridge.setupDataForwarding(ptyProcess, ringBuffer, params.id, promptLog, shellMarks, params.modesBefore, params.commandRuns);

    // #646: stamp the pid's OS creation time so later reaping paths can tell
    // OUR shell from whatever process inherits the pid after recycling. If the
    // read fails the field stays absent and the reaping paths fall back to
    // their weaker check.
    // #2398: on Windows a native read (null elsewhere), so it is taken here,
    // before the session is announced or persisted. It used to be a
    // PowerShell probe per create, and in a recovery burst those timed out
    // and left the field empty.
    const createdAtFt = getProcessCreatedAtFt(meta.pid);
    if (createdAtFt !== null) meta.pidCreatedAtFt = createdAtFt.toString();
    // POSIX: the kernel start is an in-process read, taken now while the pid
    // is surely this spawn's. Without it a pause of the pane's tree is refused.
    if (process.platform !== 'win32') {
      const kernel = kernelStartOf(meta.pid);
      if (kernel !== null) meta.pidStartKernel = kernel;
    }
    if (process.platform !== 'win32' || createdAtFt === null) {
      // Not awaited — createSession is synchronous and `ps` is a subprocess.
      // The value lands on the live meta well before any tombstone could be
      // written, and every sessions.json write reads meta at write time, so
      // persistence picks it up.
      void this.recordSpawnStartTime(params.id, managed);
    }

    this.emit('session:created', { session: { ...meta } });
    return { ...meta };
  }

  /**
   * #2388: read the shell's start time right after its spawn, retrying a
   * failed read (`ps` timed out, Windows' native read failed) a few times.
   * Nothing reads it later, and a tree kill of the pane is refused for as
   * long as it is unknown. Read only in this window: the pid was just handed
   * out to this spawn, and every attempt and its result are dropped once the
   * PTY child exited or the session is no longer this one. Windows records
   * the FILETIME (`pidCreatedAtFt`), POSIX the `lstart`.
   */
  private async recordSpawnStartTime(id: string, managed: ManagedSession): Promise<void> {
    const { meta } = managed;
    const pid = meta.pid;
    let exited = false;
    const exitSub = managed.ptyProcess.onExit(() => { exited = true; });
    const live = (): boolean => !exited && this.sessions.get(id) === managed && meta.pid === pid
      && (meta.state === 'attached' || meta.state === 'detached');
    try {
      for (let attempt = 0; attempt <= this.spawnStartRetryDelaysMs.length; attempt++) {
        if (attempt > 0) {
          await new Promise<void>((r) => setTimeout(r, this.spawnStartRetryDelaysMs[attempt - 1]).unref?.());
        }
        if (!live()) return;
        const kernelBefore = process.platform === 'win32' ? null : kernelStartOf(pid);
        const start = await getProcessStartTime(pid);
        if (!live()) return;
        if (start) {
          if (process.platform === 'win32') meta.pidCreatedAtFt = start;
          else {
            meta.pidStartTime = start;
            // Kept only when it reads the same around the text read: both name one process.
            if (kernelBefore !== null && kernelBefore === kernelStartOf(pid)) meta.pidStartKernel = kernelBefore;
          }
          return;
        }
      }
      console.warn(`[DaemonSessionManager] session ${id}: could not read the start time of pid ${pid}; a tree kill of this pane will be refused`);
    } finally {
      exitSub.dispose();
    }
  }

  destroySession(id: string): void {
    this.pendingCreates.delete(id);
    const pending = this.pendingRecovery.delete(id);
    this.startPending.delete(id);
    if (pending) this.emit('session:destroyed', { id });
    const managed = this.sessions.get(id);
    if (!managed) return;
    // Still held here: a listener can read the session it is about to lose.
    // A listener that throws must not stop the teardown below.
    try {
      this.emit('session:destroying', { id });
    } catch (err) {
      console.warn(`[DaemonSessionManager] session:destroying listener threw for ${id}: ${String(err)}`);
    }

    managed.bridge.cleanup();
    try {
      managed.ptyProcess.kill();
    } catch {
      /* already dead */
    }
    (managed.ptyProcess as TerminalPty).dispose?.();
    managed.ringBuffer.dispose();
    dropLiveScreens(managed);
    this.sessions.delete(id);
    this.emit('session:destroyed', { id });
  }

  /**
   * X8 supervised restart: drop a DEAD tombstone from the map with no
   * destroy side effects, so the supervisor can re-create the SAME session
   * id (createSession throws on a duplicate id). The died handler already
   * ran bridge.cleanup() and the PTY is gone — kill would be redundant, and
   * emitting 'session:destroyed' here would be wrong twice over: the
   * supervisor reads destroyed as "user closed the pane → disarm", and the
   * daemon broadcasts it to main as pane teardown. A restart must look like
   * died → (silence) → restarted, never like a destroy.
   *
   * Unlinking is undoable, so the ring (the dead pane's last screen) is kept:
   * the caller hands the record back with reinsertSession when the restart
   * fails, or frees it with releaseTombstone once it is gone for good.
   */
  removeTombstone(id: string): boolean {
    const managed = this.sessions.get(id);
    if (!managed) return false;
    if (managed.meta.state !== 'dead') {
      throw new Error(`removeTombstone('${id}'): session is '${managed.meta.state}', not 'dead'`);
    }
    this.sessions.delete(id);
    return true;
  }

  /**
   * X8: free the ring of a tombstone that removeTombstone unlinked and that
   * will not come back — its replacement exists, or the restart was cancelled
   * or cut short by shutdown. Refuses a record still in the map, so a live
   * session's ring is never disposed under it.
   */
  releaseTombstone(managed: ManagedSession): void {
    if (this.sessions.get(managed.meta.id) === managed) {
      throw new Error(`releaseTombstone('${managed.meta.id}'): record is still in the session map`);
    }
    managed.ringBuffer.dispose();
  }

  /**
   * X8: undo removeTombstone when the restart's createSession failed (live
   * cap, transient ConPTY error). Without re-insertion the session would
   * vanish from the map — and therefore from sessions.json, the badge, and
   * the rearm target — on a spawn hiccup. The managed record is the exact
   * object removeTombstone unlinked: PTY already dead, bridge already
   * cleaned, ring still intact, so the pane's last screen comes back with it.
   */
  reinsertSession(managed: ManagedSession): void {
    if (managed.meta.state !== 'dead') {
      throw new Error(`reinsertSession('${managed.meta.id}'): session is '${managed.meta.state}', not 'dead'`);
    }
    if (this.sessions.has(managed.meta.id)) {
      throw new Error(`reinsertSession('${managed.meta.id}'): id already present`);
    }
    this.sessions.set(managed.meta.id, managed);
  }

  attachSession(id: string): void {
    const managed = this.sessions.get(id);
    if (!managed) throw new Error(`Session '${id}' not found`);
    // 'suspended' holds no live ptyProcess (shutdown-kill classification —
    // see shutdownKill.ts): the RPC handler would wire a fresh SessionPipe
    // straight into a destroyed process. Reject like 'dead' so the caller's
    // existing retry/backoff path handles it instead of crashing the daemon.
    if (managed.meta.state === 'dead') throw new Error(`Session '${id}' is dead`);
    if (managed.meta.state === 'suspended') throw new Error(`Session '${id}' is suspended`);

    managed.meta.state = 'attached';
    this.emit('session:stateChanged', { id, state: 'attached' as DaemonSessionState });
  }

  /**
   * #766 — record whether the desk renderer is actually showing this pane.
   * Fire-and-forget from the renderer's point of view, so unknown ids are
   * ignored rather than thrown: the report can race a dispose, and there is
   * nothing the caller would do with the error. No state event — visibility
   * is not part of the attach/detach lifecycle, and the only consumer
   * (the phone resize route) reads it at request time.
   */
  setSessionViewerVisibility(id: string, visible: boolean): void {
    const managed = this.sessions.get(id);
    if (!managed) return;
    managed.viewerVisible = visible;
  }

  detachSession(id: string): void {
    const managed = this.sessions.get(id);
    if (!managed) throw new Error(`Session '${id}' not found`);
    if (managed.meta.state === 'dead') throw new Error(`Session '${id}' is dead`);

    managed.meta.state = 'detached';
    // #766 — conservative reset on DETACH, deliberately not on attach: the
    // renderer's mount-time visibility report can land before its attach RPC,
    // and an attach-time reset would overwrite a fresh "hidden" with the
    // default. Resetting here instead means the next attacher starts at the
    // safe default (desk owns the size) — an older renderer that never
    // reports keeps pre-#766 behavior, a current one re-reports on mount and
    // on every flip.
    managed.viewerVisible = true;
    this.emit('session:stateChanged', { id, state: 'detached' as DaemonSessionState });
  }

  resizeSession(id: string, cols: number, rows: number): void {
    const managed = this.sessions.get(id);
    if (!managed) throw new Error(`Session '${id}' not found`);
    if (managed.meta.state === 'dead') throw new Error(`Session '${id}' is dead`);
    // Same rationale as attachSession — no live ptyProcess to resize.
    if (managed.meta.state === 'suspended') throw new Error(`Session '${id}' is suspended`);

    // Floor the geometry (MIN_SAFE_COLS — the zle.so SIGBUS guard) and skip
    // the SIGWINCH entirely when the effective geometry is unchanged: split/
    // layout transitions re-send the same or transiently-degenerate sizes on
    // every frame, and each avoided TIOCSWINSZ is one less signal delivered
    // into the shell.
    const safeCols = clampCols(cols);
    const safeRows = clampRows(rows);
    const geometryChanged = safeCols !== managed.meta.cols || safeRows !== managed.meta.rows;
    const firstGeometry = managed.firstGeometryPending;
    managed.firstGeometryPending = false;
    // #1965: the bundled OpenConsole emits nothing at all on resize, so there
    // is no repaint at the new size to wait for — see activateDeferred.
    const bundledConpty = managed.conptyBackend === 'bundled';
    if (geometryChanged) {
      // #1464: output held by a still-muted (recovering) session so far was
      // produced at the old size. Drop it BEFORE the resize — node-pty data
      // arrives asynchronously, so the shell's repaint at the new size lands
      // after this and stays held for the unmute to release.
      //
      // Not on the bundled ConPTY: nothing would replace what is dropped, and
      // the held output is the only copy of the shell's first prompt.
      if (!bundledConpty) managed.bridge.discardHeld();
      if (managed.bridge.isMuted) managed.resizedWhileMuted = true;
      managed.ptyProcess.resize(safeCols, safeRows);
      // It ends a look at the tall screen: this size stays.
      if (managed.tallLook) managed.tallLook.resized = true;
      managed.meta.cols = safeCols;
      managed.meta.rows = safeRows;
      // Provisional while an attached viewer's replay is not out: no terminal
      // shows this size yet, so the next size replaces it (and the replay's
      // end keeps it). Otherwise every terminal holding the content resized.
      managed.ringBuffer.noteGeometry(safeCols, safeRows, !this.replayPendingProbe(id));
      // Resize-redraw guard: stamp the bridge so the TUI's repaint burst
      // (arriving within RESIZE_REDRAW_GUARD_MS) does not reset the
      // AgentDetector emission dedup and re-fire stale prompt matches.
      managed.bridge.noteResize();
    }

    // A web viewer activated this recovered pane before the desk's first
    // resize, so capture is already live and the #1464 held-output handling
    // below no longer applies. On Windows, request the same full ConPTY repaint
    // at the new size once the drain delay has passed, so the pane's latest
    // frame is drawn at the desk's geometry. The bundled ConPTY answers that
    // request with nothing (#1965), so it is not made there.
    if (firstGeometry && geometryChanged && !managed.bridge.isMuted && process.platform === 'win32' && !bundledConpty) {
      setTimeout(() => this.repaintAtCurrentSize(id, managed), DEFERRED_UNMUTE_DELAY_MS).unref?.();
    }

    this.activateDeferred(id);
  }

  /**
   * Mark a recovered pane's agent as running again. Called on any signal that
   * names a live agent in the pane; see `recoveredAgentUnconfirmed`.
   */
  confirmAgent(id: string): void {
    const managed = this.sessions.get(id);
    if (managed) managed.recoveredAgentUnconfirmed = false;
  }

  /**
   * Move a pane's live cwd to the directory its agent reported in a hook.
   * The shell only reports a `cd` it runs itself, so an agent that changes
   * directory on its own (Claude's EnterWorktree, for one) left `meta.cwd` at
   * the launch folder and recovery restarted the pane there, where the agent's
   * session cannot be resumed. Only `cwd`, never `spawnCwd`, as on the shell
   * path. Returns true when the cwd changed.
   */
  adoptAgentCwd(id: string, cwd: string): boolean {
    const managed = this.sessions.get(id);
    if (!managed || !cwd || managed.meta.cwd === cwd) return false;
    if (containsControlChars(cwd)) return false;
    managed.meta.cwd = cwd;
    // The shell reports its own directory again once the agent exits; that
    // report must not be swallowed as a repeat.
    managed.bridge.forgetEmittedCwd();
    this.emit('session:cwd', { sessionId: id, cwd });
    return true;
  }

  /** Ask ConPTY for a full repaint by resizing to the size it already has. */
  private repaintAtCurrentSize(id: string, managed: ManagedSession): void {
    if (this.sessions.get(id) !== managed) return;
    if (managed.meta.state === 'dead' || managed.meta.state === 'suspended') return;
    // Same geometry, so no noteResize(): viewers keep their grid.
    try {
      managed.ptyProcess.resize(managed.meta.cols, managed.meta.rows);
    } catch {
      // The PTY exited in between: nothing to show.
    }
  }

  /**
   * Start output capture on a deferred (recovery) session WITHOUT changing
   * its size. No-op for a session that is unknown or already active.
   *
   * Called by the desk's first `resizeSession`, and by a web client opening
   * the pane's stream or typing into it — without that second path a session
   * no desktop renderer mounts (headless daemon, phone-only panes) stayed
   * muted forever. Only a viewer activates: there is deliberately no timer
   * that unmutes on its own.
   *
   * The unmute waits 100ms so any output ConPTY queued at the saved/default
   * geometry drains first.
   *
   * #1464: the output still held at unmute was produced at the size the
   * viewer shows (`resizeSession` discards anything older), so replay it
   * rather than drop it. Dropping it left a recovered pane blank until a key
   * was pressed: the shell prints its prompt once, before the renderer
   * attaches, and repaints only on a SIGWINCH — which an unchanged geometry
   * never sends, and a changed one sends while still muted.
   *
   * Windows, when the geometry changed at ANY resize inside the window (not
   * just the first — the renderer's first fit is often transient, and the
   * Resume row shrinks the pane): the held bytes may mix ConPTY frames from
   * more than one size, so none are replayed. Instead the PTY is resized to
   * its current geometry once the unmute is in place. ConPTY owns the screen
   * and answers every resize call, same size included, with a complete
   * repaint at that geometry (CSI H, every row, the cursor), measured 1–15 ms
   * after the call. That frame goes out live, so the prompt reaches the pane
   * whatever the timing of the renderer's resizes. Discarding without it left
   * the pane blank whenever the last repaint landed before this timer fired
   * (4 of 6 panes in the Windows dogfood of #1469).
   *
   * #1965, the bundled ConPTY (OpenConsole, the default on every Windows
   * build since #1932): everything above about the repaint is in-box
   * behaviour. OpenConsole emits 0 bytes for every resize call — same size,
   * ±1 row or column, back-and-forth — so discarding and asking for a repaint
   * left a recovered pane blank until a key was pressed. Here the held output
   * is always replayed (`resizeSession` keeps it too) and no repaint is
   * requested. Its first frame was drawn at the spawn geometry, so after a
   * size change the worst case is a prompt wrapped at the old width, not a
   * blank pane; the ring also stamps those replayed bytes with the new size,
   * so a later snapshot parses them at that size, with the same worst case.
   */
  activateDeferred(id: string): void {
    const managed = this.sessions.get(id);
    if (!managed?.deferred) return;
    if (managed.meta.state === 'dead' || managed.meta.state === 'suspended') return;
    managed.deferred = false;
    setTimeout(() => {
      // A session destroyed and re-created under the same id is not this one.
      if (this.sessions.get(id) !== managed) return;
      const conptyRepaint = managed.resizedWhileMuted === true
        && process.platform === 'win32'
        && managed.conptyBackend !== 'bundled';
      managed.resizedWhileMuted = false;
      // setMuted(false) stamps the redraw guard the repaint below relies on.
      managed.bridge.setMuted(false, { replayHeld: !conptyRepaint });
      if (conptyRepaint) this.repaintAtCurrentSize(id, managed);
    }, DEFERRED_UNMUTE_DELAY_MS).unref?.();
  }

  listSessions(): DaemonSession[] {
    return [...Array.from(this.sessions.values()).map((m) => ({ ...m.meta })), ...Array.from(this.pendingRecovery.values()).map((s) => ({ ...s }))];
  }

  /**
   * Return only sessions that hold a usable PTY child — `attached` or
   * `detached`. Excludes `dead` (PTY exited, scrollback retained until
   * the reap TTL fires up to 24h later) and `suspended` (recovery
   * cap-skipped, no live PTY behind the metadata).
   *
   * Watchdog idle-shutdown uses this so a daemon whose only remaining
   * sessions are tombstones can self-terminate instead of waiting for
   * the dead-TTL reaper. Other lifecycle introspection (e.g. health
   * endpoints, MCP `is anyone using the daemon?` probes) should call
   * this rather than re-implementing the filter at each site.
   */
  listLiveSessions(): DaemonSession[] {
    return Array.from(this.sessions.values())
      .filter((m) => m.meta.state === 'attached' || m.meta.state === 'detached')
      .map((m) => ({ ...m.meta }));
  }

  getSession(id: string): ManagedSession | undefined {
    return this.sessions.get(id);
  }

  /** Return all managed sessions (for shutdown buffer dump). */
  listManagedSessions(): ManagedSession[] {
    return Array.from(this.sessions.values());
  }

  disposeAll(): void {
    this.pendingCreates.clear();
    for (const id of Array.from(this.sessions.keys())) {
      this.destroySession(id);
    }
  }

  /** Resolve a bare shell name (e.g. 'powershell.exe') to an absolute path. */
  private resolveShellPath(cmd: string | undefined): string | null {
    if (!cmd) return null;
    // Already absolute?
    if (path.isAbsolute(cmd)) {
      // On Windows the path may be a Store App Execution Alias that
      // existsSync misses and node-pty cannot spawn — resolve it (#179/#183).
      if (process.platform === 'win32') return resolveLaunchableWindowsExe(cmd);
      try { if (fs.existsSync(cmd)) return cmd; } catch { /* fall through */ }
      return null;
    }
    // Bare name — shared well-known location tables (win/mac/linux), single
    // source with the main process (#185).
    const resolved = resolveBareShellName(cmd);
    if (resolved) return resolved;
    return cmd; // fallback to original (let pty.spawn try PATH)
  }

  /**
   * Wrapper shell for an exec unit whose resolved shell has no known argv
   * shape (e.g. nushell). Windows always resolves to a PowerShell family
   * via getDefaultShell; POSIX prefers bash (login-shell PATH semantics)
   * and falls back to the always-present /bin/sh.
   */
  private resolveExecFallbackShell(): string {
    if (process.platform === 'win32') return this.getDefaultShell();
    try {
      if (fs.existsSync('/bin/bash')) return '/bin/bash';
    } catch {
      /* fall through */
    }
    return '/bin/sh';
  }

  private getDefaultShell(): string {
    if (process.platform === 'win32') {
      // Shared resolution (#183): PowerShell 7 first (traditional install OR
      // Store App Execution Alias, resolved to its spawnable package target),
      // then Windows PowerShell 5.1 — the exact same priority and candidate
      // table as the main process's ShellDetector (#176/#179).
      return getWindowsDefaultShell();
    }
    if (isMac) return process.env.SHELL || '/bin/zsh';
    return process.env.SHELL || '/bin/bash';
  }
}
