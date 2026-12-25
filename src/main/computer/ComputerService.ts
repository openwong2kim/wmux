// Main-process policy layer for computer use. Everything OS-specific sits
// behind the helper; this class is where wmux decides whether a request may
// reach it at all.
//
// Order of checks for anything that touches an app:
//   1. opt-in switch (~/.wmux/computer-use.json) — read per call, not cached
//   2. blocklist, on the helper-resolved app identity (exe path / bundle id)
//   3. per (agent, app) consent from the person, remembered for this run —
//      only while `askPerApp` is on (opt-in, read per call); otherwise every
//      app that passed 2 counts as consented (owner decision 2026-10-08)
// and, for input, additionally:
//   4. abort cooldown, rate cap, and the input lanes (inputLanes.ts): real
//      (foreground) input takes the foreground lease, one agent at a time;
//      input a helper with `input.deferForeground` can post in the background
//      takes only its target pid's slot, so agents on different apps run at
//      once. Without that flag every input takes the lease, as before.
//
// Control actions must name a snapshot this class recorded, so the target app
// of every click is one that already passed 2 and 3; a helper cannot be talked
// into acting on an app main never vetted. openApp has no snapshot: it checks
// the selector before the launch and the launched app after it.

import { AWAY_MS, AWAY_WORDS, type BringToFront } from '../../shared/computer/config';
import { ComputerError, inputActionError } from '../../shared/computer/errors';
import {
  BLOCK_REASON_TEXT,
  blockReasonFor,
  osChordRefusal,
  selectorBlockReasonFor,
  type BlockContext,
} from '../../shared/computer/blocklist';
import {
  COMPUTER_CONTROL_ACTIONS,
  DESKTOP_LIST_APPS_TIMEOUT_MS,
  MODIFIERS,
  OBSERVATION_MODES,
  SNAPSHOT_TTL_MS,
  TREE_MAX_DEPTH,
  TREE_MAX_NODES,
  KEY_VOCABULARY_TEXT,
  normalizeKey,
  parseHotkey,
  type ActionResult,
  type AppInfo,
  type AppState,
  type ComputerControlAction,
  type HelperCapabilities,
  type HelperHello,
  type HelperMethod,
  type HelperMethods,
  type Key,
  type Modifier,
  type MouseButton,
  type ObservationMode,
  type ScreenshotStatus,
  type ScrollDirection,
  type WindowInfo,
} from '../../shared/computer/protocol';
import { screenshotPointToWindow } from '../../shared/computer/scale';
import type { AgentMarkerWaitParams } from '../../shared/computer/agentMarker';
import type { AgentMarkers } from './agentMarkers';
import { appBundleSelector } from './appBundleId';
import { thinTreeReason } from './axFirst';
import { ForegroundLease, INPUT_LOCK_IDLE_MS, PidLanes, foregroundCertain, type LeaseTicket } from './inputLanes';
import { WindowOwners, inFront, type WindowUse } from './windowOwners';
import { createHash } from 'node:crypto';
import {
  desktopSchema,
  listAppsArgv,
  namedPids,
  parseDesktopReply,
  planDesktopAction,
  planDesktopCommand,
  refmapEntries,
  refmapKey,
  refmapPids,
  samePinned,
  type DesktopRef,
  type DesktopReply,
  type DesktopSurface,
  type PinnedEntry,
} from './desktopCommands';
import type { RunnerResult } from './RunnerProcess';

export { INPUT_LOCK_IDLE_MS };

/** What main needs from a helper; HelperProcess implements it. */
export interface HelperLike {
  /**
   * `beforeSend` runs when the request's turn in the queue has come, right
   * before it is written; what it throws ends the request, `not_delivered`.
   */
  request<M extends HelperMethod>(method: M, params: HelperMethods[M]['params'], beforeSend?: () => void): Promise<HelperMethods[M]['result']>;
  abort(reason?: string): void;
  dispose(): void;
  /** Whether the running helper's hello listed `method`; undefined while none runs. */
  supports?(method: HelperMethod): boolean | undefined;
  /** Pushes Settings to a running helper that lists `configure`; never starts one. */
  reconfigure?(): Promise<void>;
  /** Ends the running helper (a stale permission verdict); the next call starts a fresh one. */
  reset?(): void;
  /**
   * Whether the helper's hello has `input.deferForeground: true` (protocol
   * ForegroundMode). Starts the helper when none runs (the action needs it
   * anyway) and reads its hello; sends no request. A start that fails
   * rejects with that error, which ends the action (not_delivered); it is
   * not retried by the request. A helper without this method never gets
   * input lanes.
   */
  defersForeground?(): Promise<boolean>;
  /** The running helper's hello, if one is up. */
  readonly hello?: HelperHello | null;
}

/**
 * What getAppState tells an agent: the helper's state, the mode it was taken
 * in, and, when the agent named no mode and main added a screenshot to a thin
 * tree, why.
 */
export type ObservedAppState = AppState & { mode: ObservationMode; screenshotAdded?: string; usedBy?: string };

/** What `capabilities` tells an agent: the helper's answer minus what cannot work. */
export type AgentCapabilities = HelperCapabilities & { missingPermissions?: Array<'accessibility' | 'screenRecording'> };

/**
 * How a consent prompt ended. Only `approved` and `denied` are the person's
 * answer, and only those are remembered. `expired` (nobody answered in time),
 * `withdrawn` (the stop key took the prompt down) and `unavailable` (no
 * approval queue yet, or it threw) refuse this one call and nothing more: the
 * next call asks again.
 */
export type ConsentAnswer = 'approved' | 'denied' | 'expired' | 'withdrawn' | 'unavailable';

/**
 * Who is calling, as main resolved it (computer.rpc.ts). Consent grants,
 * snapshot ownership, the input lock and the rate cap are keyed on `key`, which
 * names one agent session (its pane, commander workspace or MCP server
 * process), never the bare client name every Claude Code pane shares. `label`
 * is what the person and other agents are shown: the client name and the
 * workspace by its name, with no ids in it.
 */
export interface ComputerAgent {
  key: string;
  label: string;
  /**
   * What the agent's on-screen marker is named by (agentMarkers.ts), set by
   * computer.rpc.ts: the caller's pane when the agent is keyed on one (its
   * colour then marks that pane in wmux too), the MCP client name, and the
   * workspace's name as the person gave it.
   */
  ptyId?: string;
  client?: string;
  workspaceName?: string;
}

export type ConsentRequester = (request: {
  agent: ComputerAgent;
  app: AppInfo;
  window: WindowInfo;
  /** Bumped by every stop; part of the prompt's dedupe key. */
  epoch: number;
  /** Aborted by the stop key: withdraw the prompt and answer `withdrawn`. */
  signal: AbortSignal;
}) => Promise<ConsentAnswer>;

export interface ComputerServiceDeps {
  isEnabled: () => boolean;
  /** Settings › Computer use › Ask before each app. Read per call; off by default. */
  askPerApp: () => boolean;
  /** Settings › Computer use › Bring windows to the front. Read per real input; `always` without it. */
  bringToFront?: () => BringToFront;
  /** Null when this OS has no helper (unsupported_platform). */
  createHelper: (() => HelperLike) | null;
  requestConsent: ConsentRequester;
  /**
   * The global stop key (stopKey.ts). Held while computer use is on: armed on
   * every call, released when a call finds the switch off. `arm()` returning
   * false refuses input (fail closed); observation still works.
   */
  stopKey: { arm(): boolean; release(): void };
  blockContext: () => BlockContext;
  now?: () => number;
  /** Picks the OS-wide chord rules (blocklist.ts); defaults to this process's OS. */
  platform?: string;
  /**
   * CFBundleIdentifier of a .app on disk (appBundleId.ts), or null when it
   * cannot be read. openApp reads it for an absolute .app path before the
   * launch, because the path's file name says nothing about the bundle.
   */
  readBundleId?: (appPath: string) => Promise<string | null>;
  /** Fires on every accepted control action (drives the agent-cursor overlay). */
  onControl?: (event: { agent: ComputerAgent; action: ComputerControlAction; window: WindowInfo }) => void;
  /** Each agent's colour and name on screen; without it input carries no marker. */
  markers?: AgentMarkers;
  /**
   * The nested agent-desktop binary, through the helper's runner mode
   * (RunnerProcess.ts). Absent where there is none (every OS but macOS).
   */
  desktop?: DesktopDeps;
}

export interface DesktopDeps {
  /** `onStarted` fires once the runner has started agent-desktop for this run. */
  run(argv: string[], timeoutMs: number, onStarted?: () => void): Promise<RunnerResult>;
  /** A snapshot's refmap.json in agent-desktop's state directory; '' when it has none. */
  readRefmap(snapshotId: string): Promise<string>;
  /** Kills every run in flight (the stop key). */
  abort(): void;
  /** Ends the runner and removes the snapshots agent-desktop saved (quit, or computer use turned off). */
  dispose(): void;
}

interface DesktopSnapshotRecord {
  agentKey: string;
  app: AppInfo;
  window: WindowInfo;
  /** SHA-256 of the snapshot's refmap.json as it stood after the last run this agent made. */
  refmapHash: string;
  /** Each ref's element, process and states as the snapshot recorded them; a later run may not change them. */
  pinned: Map<string, PinnedEntry>;
  /**
   * The surface the snapshot was taken of; null when the command that made it
   * names none (a wait). Actions take refs from a window snapshot only.
   */
  surface: DesktopSurface | null;
  /**
   * Whether agent-desktop said it read the whole tree, for this run and every
   * run this snapshot was drilled from (a textfield's states are trusted only then).
   */
  complete: boolean;
  expiresAt: number;
}

/** agent-desktop runs in flight across all agents; past this a call is refused with input_busy. */
export const DESKTOP_MAX_RUNS = 8;
/** One agent's desktop calls running or waiting their turn; past this a call is refused with input_busy. */
export const DESKTOP_QUEUE_PER_AGENT = 4;
/** Desktop snapshots remembered at once; the oldest goes first. */
const DESKTOP_SNAPSHOT_LIMIT = 256;
/** A snapshot id as agent-desktop prints it; it names a directory, so nothing else is read. */
const DESKTOP_SNAPSHOT_ID = /^[a-z0-9]{1,64}$/;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

interface SnapshotRecord {
  agentKey: string;
  app: AppInfo;
  window: WindowInfo;
  image?: { width: number; height: number; scale: number };
  expiresAt: number;
}

export const ABORT_COOLDOWN_MS = 5_000;
const STOP_KEY_UNAVAILABLE =
  'the computer-use stop key could not be registered (another app probably uses the same shortcut), so wmux does not let agents drive other apps';
export const CONTROL_RATE_PER_MINUTE = 120;
const SNAPSHOT_RECORD_LIMIT = 64;
/** Helper methods only main sends (overlay setup and markers); agents are not shown them. */
const MAIN_ONLY_METHODS: ReadonlySet<string> = new Set<HelperMethod>(['configure', 'markerWait', 'markerClear']);

export interface ControlParams {
  action: ComputerControlAction;
  snapshotId?: string;
  index?: number;
  x?: number;
  y?: number;
  button?: MouseButton;
  clickCount?: number;
  modifiers?: Modifier[];
  value?: string;
  text?: string;
  key?: string;
  repeat?: number;
  keys?: string[];
  direction?: ScrollDirection;
  amount?: number;
  /** Leave the target in front after the action (protocol `keepFront`). */
  keepFront?: boolean;
  /** The agent knows the person has this window in front, and was asked to work in it. */
  personWindow?: boolean;
  /** Windows: send in the background to a kind of window wmux does not know (protocol `tryBackground`). */
  tryBackground?: boolean;
}

/** How far an input action got, and the window it claimed. */
interface InputProgress {
  requested: boolean;
  done: boolean;
  use?: WindowUse;
  /** WindowOwners.paneEnds when the call began. */
  paneEnds: number;
}

let shutDown = false;

/**
 * True once any ComputerService was disposed (app quit). Settings IPC reads it
 * so opening Settings during quit does not take the stop key back.
 */
export function computerUseShutDown(): boolean {
  return shutDown;
}

/**
 * App quit. Set even when no service was ever built, so a call or a Settings
 * read that lands during quit cannot build one and take the stop key back.
 */
export function markComputerUseShutDown(): void {
  shutDown = true;
}

function fail(code: ConstructorParameters<typeof ComputerError>[0], message: string): never {
  throw new ComputerError(code, message);
}

export class ComputerService {
  private readonly deps: ComputerServiceDeps;
  private helper: HelperLike | null = null;
  private readonly snapshots = new Map<string, SnapshotRecord>();
  private readonly desktopSnapshots = new Map<string, DesktopSnapshotRecord>();
  /** Each agent's desktop calls, one after another: a run may rewrite a snapshot's refmap the next call checks. */
  private readonly desktopQueues = new Map<string, Promise<unknown>>();
  private readonly desktopQueued = new Map<string, number>();
  private desktopRuns = 0;
  private readonly grants = new Map<string, boolean>();
  private readonly consentInflight = new Map<string, Promise<ConsentAnswer>>();
  /** Aborted (and replaced) by every stop: withdraws the open consent prompts. */
  private consentAbort = new AbortController();
  /** Real input: one agent at a time (inputLanes.ts). */
  private readonly lease = new ForegroundLease();
  private readonly owners = new WindowOwners();
  /** Background input: one action at a time per target pid. */
  private readonly lanes = new PidLanes();
  private abortedUntil = 0;
  /**
   * Bumped by abort(). A call captures it on entry and re-checks after every
   * await, so a call that was parked on a consent prompt (or a helper reply)
   * when the person pressed stop cannot carry on afterwards.
   */
  private generation = 0;
  private readonly controlLog = new Map<string, number[]>();
  /** Set by dispose() (app quit): no new helper, no stop-key re-take, ever. */
  private disposed = false;

  constructor(deps: ComputerServiceDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private ensureReady(): HelperLike {
    // Checked before anything else: a call that lands during quit must not
    // take the stop key back or spawn a helper nothing will ever dispose.
    if (this.disposed) fail('shutting_down', 'wmux is shutting down');
    if (!this.deps.isEnabled()) {
      // Turned off, possibly by editing the file by hand: give the chord back.
      this.deps.stopKey.release();
      this.endDesktop();
      fail('turned_off', 'computer use is turned off. The user turns it on in Settings › Computer use');
    }
    if (!this.deps.createHelper) {
      fail('unsupported_platform', `computer use is not available on ${process.platform}`);
    }
    // Hold the stop key for as long as computer use is on (idempotent).
    this.deps.stopKey.arm();
    if (!this.helper) this.helper = this.deps.createHelper();
    return this.helper;
  }

  async capabilities(): Promise<AgentCapabilities> {
    return capabilitiesForAgent(await this.ensureReady().request('capabilities', {}));
  }

  /** Settings changed (the overlay): tell a running helper. Never starts one. */
  async reconfigure(): Promise<void> {
    if (this.disposed) return;
    await this.helper?.reconfigure?.();
  }

  /**
   * Ends the running helper so the next call starts one with a fresh TCC
   * verdict (after Reset access or Request access). Stops its work first.
   */
  resetHelper(): void {
    if (this.disposed || !this.helper) return;
    this.abort();
    this.helper.reset?.();
  }

  async listApps(): Promise<{ apps: Array<AppInfo & { blocked?: string }> }> {
    const { apps } = await this.ensureReady().request('listApps', {});
    const ctx = this.deps.blockContext();
    // Blocked apps stay listed, marked, so an agent learns why instead of
    // hunting for a way around a missing entry.
    return {
      apps: apps.map((app) => {
        const reason = blockReasonFor(app, ctx);
        return reason ? { ...app, blocked: BLOCK_REASON_TEXT[reason] } : app;
      }),
    };
  }

  /**
   * Window titles leak content (a vault entry, a mail subject). With
   * `askPerApp` off every unblocked app counts as consented and its titles are
   * sent. With it on, this call asks for no consent, so a title is sent only
   * for apps this agent already has the person's consent for; every other
   * window keeps its id and bounds with a blank title, and an agent with an
   * empty key (caller not identified) gets no title at all.
   */
  async listWindows(agent: ComputerAgent, app?: string): Promise<{ windows: Array<WindowInfo & { blocked?: string; usedBy?: string }> }> {
    const helper = this.ensureReady();
    const [{ windows }, { apps }] = await Promise.all([
      helper.request('listWindows', app ? { app } : {}),
      helper.request('listApps', {}),
    ]);
    // Blocked apps are marked so an agent learns why it cannot ask for them;
    // their titles are blank like any app without consent.
    const ctx = this.deps.blockContext();
    const askPerApp = this.deps.askPerApp();
    const blockedByPid = new Map<number, string>();
    for (const a of apps) {
      const reason = blockReasonFor(a, ctx);
      if (reason) blockedByPid.set(a.pid, BLOCK_REASON_TEXT[reason]);
    }
    const now = this.now();
    return {
      windows: windows.map((listed) => {
        const usedBy = this.owners.other(agent, listed, now);
        const w = usedBy ? { ...listed, usedBy } : listed;
        const blocked = blockedByPid.get(w.pid) ?? (ctx.selfPids?.has(w.pid) ? BLOCK_REASON_TEXT.wmux : undefined);
        if (!blocked && (!askPerApp || (agent.key && this.grants.get(grantKey(agent, w.appId)) === true))) return w;
        // A folder location says as much as a title, so it needs the same consent.
        const hidden: WindowInfo & { blocked?: string; usedBy?: string } = { ...w, title: '', ...(blocked && { blocked }) };
        delete hidden.shellLocation;
        return hidden;
      }),
    };
  }

  async getAppState(agent: ComputerAgent, params: { app: string; window?: string; mode?: ObservationMode }): Promise<ObservedAppState> {
    const helper = this.ensureReady();
    if (!params.app) fail('invalid_argument', 'app is required');
    if (params.mode !== undefined && !OBSERVATION_MODES.includes(params.mode)) {
      fail('invalid_argument', `mode must be one of ${OBSERVATION_MODES.join(', ')}`);
    }

    const generation = this.generation;
    const target = await helper.request('resolveTarget', { app: params.app, ...(params.window && { window: params.window }) });
    this.assertCurrent(generation);
    await this.vet(agent, target.app, target.window, generation);

    assertConsistent(target.app, target.window);
    // No mode named: the tree alone, plus a screenshot only when the tree is
    // too thin to act on (axFirst.ts). An explicit mode is taken as given.
    let mode = params.mode ?? 'ax';
    let state = await this.observe(agent, helper, target, mode, generation);
    let screenshotAdded: string | undefined;
    if (params.mode === undefined) {
      const thin = thinTreeReason(state, { skipWindowButtons: (this.deps.platform ?? process.platform) === 'darwin' });
      if (thin) {
        const caps = await helper.request('capabilities', {});
        this.assertCurrent(generation);
        if (!caps.permissions.screenRecording) {
          // Walking again would only return the same tree without an image.
          state = { ...state, screenshotStatus: screenshotNotAdded(thin, 'permission_missing', 'Screen Recording permission is missing') };
        } else {
          // A fresh walk rather than a vision-only call grafted on: indexes and
          // pixels must come from one snapshot, and a thin tree is quick to walk.
          try {
            state = await this.observe(agent, helper, target, 'both', generation);
            mode = 'both';
            screenshotAdded = thin;
          } catch (err) {
            // A stop by the user ends the call; any other failure keeps the
            // tree the agent already has rather than turning it into an error.
            this.assertCurrent(generation);
            const message = err instanceof Error ? err.message : String(err);
            state = { ...state, screenshotStatus: screenshotNotAdded(thin, 'screenshot_failed', message) };
          }
        }
      }
    }

    this.recordSnapshot(state.snapshotId, {
      agentKey: agent.key,
      app: state.app,
      window: state.window,
      ...(state.screenshot && {
        image: { width: state.screenshot.width, height: state.screenshot.height, scale: state.screenshot.scale },
      }),
      expiresAt: this.now() + SNAPSHOT_TTL_MS,
    });
    this.owners.looked(agent, state.window, this.now());
    const usedBy = this.owners.other(agent, state.window, this.now());
    return { ...state, mode, ...(screenshotAdded && { screenshotAdded }), ...(usedBy && { usedBy }) };
  }

  /**
   * A read-only agent-desktop command (desktopCommands.ts), on the same
   * terms as getAppState: the app is resolved by the helper and vetted
   * (blocklist, consent) before anything runs, and a ref is accepted only
   * from a snapshot this agent took, whose refmap is unchanged since. The
   * reply must be for the vetted process and window, or it is discarded.
   */
  async desktop(
    agent: ComputerAgent,
    params: { command: unknown; args?: unknown; app?: string; window?: string },
  ): Promise<DesktopReply> {
    return this.inDesktopQueue(agent, () => this.desktopNow(agent, params));
  }

  /**
   * A ref action (DESKTOP_ACTION_COMMANDS), an input action in the
   * background: in the same per-agent queue as the agent's observations,
   * then in its app's slot like any input action, under the stop key, the
   * rate cap and the marker, never under the foreground lease.
   */
  async desktopAct(agent: ComputerAgent, params: { command: unknown; args?: unknown; personWindow?: boolean }): Promise<ActionResult> {
    return this.inDesktopQueue(agent, async () => {
      const sent: InputProgress = { requested: false, done: false, paneEnds: this.owners.paneEnds(agent) };
      try {
        const result = await this.dispatchDesktopAction(agent, params, sent);
        this.settleUse(sent.use, result.disposition !== 'not_delivered');
        return { ...result, disposition: result.disposition ?? (result.verification === 'verified' ? 'delivered' : 'delivered_unverified') };
      } catch (err) {
        const error = inputActionError(err, sent.requested, sent.done);
        this.settleUse(sent.use, error.disposition !== 'not_delivered');
        throw error;
      }
    });
  }

  /** One agent's desktop calls, observations and actions alike, run one after another. */
  private inDesktopQueue<T>(agent: ComputerAgent, run: () => Promise<T>): Promise<T> {
    const queued = this.desktopQueued.get(agent.key) ?? 0;
    if (queued >= DESKTOP_QUEUE_PER_AGENT) {
      fail('input_busy', `${DESKTOP_QUEUE_PER_AGENT} desktop commands of this agent are already queued; try again when one finishes`);
    }
    this.desktopQueued.set(agent.key, queued + 1);
    const previous = this.desktopQueues.get(agent.key) ?? Promise.resolve();
    const call = previous.catch(() => undefined).then(run);
    const settled = call.catch(() => undefined).finally(() => {
      const left = (this.desktopQueued.get(agent.key) ?? 1) - 1;
      if (left > 0) this.desktopQueued.set(agent.key, left);
      else this.desktopQueued.delete(agent.key);
      if (this.desktopQueues.get(agent.key) === settled) this.desktopQueues.delete(agent.key);
    });
    this.desktopQueues.set(agent.key, settled);
    return call;
  }

  /** One agent-desktop run, counted against DESKTOP_MAX_RUNS while it is in flight. */
  private async desktopRun(
    desktop: DesktopDeps,
    argv: string[],
    timeoutMs: number,
    generation: number,
    action?: { onStarted: () => void },
  ): Promise<DesktopReply> {
    if (this.desktopRuns >= DESKTOP_MAX_RUNS) {
      fail('input_busy', `${DESKTOP_MAX_RUNS} desktop commands are already running; try again when one finishes`);
    }
    this.desktopRuns += 1;
    let result: RunnerResult;
    try {
      result = await desktop.run(argv, timeoutMs, action?.onStarted);
    } finally {
      this.desktopRuns -= 1;
    }
    this.assertCurrent(generation);
    return parseDesktopReply(result.stdout, { action: action !== undefined });
  }

  /** Whether the vetted process is the only app agent-desktop takes for its display name. */
  private async soleByName(desktop: DesktopDeps, app: AppInfo, generation: number): Promise<boolean> {
    const pids = namedPids(await this.desktopRun(desktop, listAppsArgv(app.name), DESKTOP_LIST_APPS_TIMEOUT_MS, generation), app.name);
    return pids !== null && pids.length === 1 && pids[0] === app.pid;
  }

  private async desktopNow(
    agent: ComputerAgent,
    params: { command: unknown; args?: unknown; app?: string; window?: string },
  ): Promise<DesktopReply> {
    const helper = this.ensureReady();
    const desktop = this.deps.desktop;
    if (!desktop) fail('unsupported_platform', `desktop commands are not available on ${this.deps.platform ?? process.platform}`);
    const plan = planDesktopCommand(params.command, params.args);
    const generation = this.generation;
    const now = this.now();
    if (now < this.abortedUntil) fail('aborted', 'computer use was just stopped by the user');

    let target: { app: AppInfo; window: WindowInfo } | null = null;
    const used = plan.refs.map((r) => ({ id: r.snapshotId, record: this.checkDesktopSnapshot(agent, r.snapshotId, now) }));
    if (used.length > 0) {
      const { app, window } = used[0].record;
      if (used.some((u) => u.record.app.pid !== app.pid || u.record.window.id !== window.id)) {
        fail('invalid_argument', 'the refs of one call must come from snapshots of one window');
      }
      target = { app, window };
      await this.vet(agent, app, window, generation);
      for (const u of used) {
        const refmap = await desktop.readRefmap(u.id);
        this.assertCurrent(generation);
        if (sha256(refmap) !== u.record.refmapHash) {
          this.desktopSnapshots.delete(u.id);
          fail('snapshot_unknown', `snapshot ${u.id} changed since it was taken; take a new one with command "snapshot"`);
        }
      }
    } else if (plan.scope === 'window' || plan.scope === 'app') {
      if (!params.app) fail('invalid_argument', `${plan.command} needs app. ${desktopSchema(plan.command)}`);
      const resolved = await helper.request('resolveTarget', { app: params.app, ...(params.window && { window: params.window }) });
      this.assertCurrent(generation);
      await this.vet(agent, resolved.app, resolved.window, generation);
      assertConsistent(resolved.app, resolved.window);
      target = resolved;
    }
    if (target) this.owners.looked(agent, target.window, now);

    // Without a ref, agent-desktop finds the app by display name. A snapshot
    // is tied to the vetted process by its refmap and window; any other
    // reply by that name naming the vetted process alone, before the run
    // and after it.
    const byName = target && used.length === 0 && plan.command !== 'snapshot' ? target.app : null;
    if (byName && !(await this.soleByName(desktop, byName, generation))) {
      fail('policy_denied', `${byName.name} is not the only app by that name (or it quit), so agent-desktop cannot be pointed at the one wmux checked`);
    }
    const reply = await this.desktopRun(desktop, plan.argv(target && { appName: target.app.name, windowId: target.window.id }), plan.timeoutMs, generation);
    if (!target) return reply;

    const discard = (): never =>
      fail('policy_denied', `agent-desktop answered for something other than ${target.app.name}; its reply was discarded`);
    if (byName && !(await this.soleByName(desktop, byName, generation))) discard();
    // A reply that names its process must name the vetted one, bracket or not.
    if (reply.data.pid !== undefined && reply.data.pid !== target.app.pid) discard();
    const window = reply.data.window as { id?: unknown } | undefined;
    if (plan.checksWindow && window?.id !== `w-${target.window.id}`) discard();
    const snapshotId = reply.data.snapshot_id;

    // agent-desktop may rewrite a snapshot's refmap when it resolves a ref:
    // its refs must still name what the snapshot recorded.
    for (const u of used) {
      if (u.id === snapshotId) continue;
      const record = this.desktopSnapshots.get(u.id);
      if (!record) continue;
      const refmap = await desktop.readRefmap(u.id);
      this.assertCurrent(generation);
      if (!this.keepSnapshotAfterRun(u.id, record, refmap)) discard();
    }

    if (snapshotId !== undefined) {
      if (typeof snapshotId !== 'string' || !DESKTOP_SNAPSHOT_ID.test(snapshotId)) discard();
      const refmap = await desktop.readRefmap(snapshotId as string);
      this.assertCurrent(generation);
      if (refmap) {
        const pids = refmapPids(refmap);
        if (!pids || pids.some((pid) => pid !== target.app.pid)) discard();
      } else {
        // No refmap to prove whose refs these are: only a reply that lists no
        // refs, or a snapshot of the window checked above, is kept.
        const listsRefs = plan.command === 'find'
          ? (Array.isArray(reply.data.matches) && reply.data.matches.length > 0) || reply.data.match !== undefined
          : !plan.checksWindow;
        if (listsRefs) discard();
      }
      for (const [id, record] of this.desktopSnapshots) {
        if (record.expiresAt < now || this.desktopSnapshots.size >= DESKTOP_SNAPSHOT_LIMIT) this.desktopSnapshots.delete(id);
        else break;
      }
      // A --root run rewrites its root's snapshot in place and keeps its other refs.
      const prior = this.desktopSnapshots.get(snapshotId as string);
      this.desktopSnapshots.set(snapshotId as string, {
        agentKey: agent.key,
        app: target.app,
        window: target.window,
        refmapHash: sha256(refmap),
        pinned: (refmap && refmapEntries(refmap)) || new Map(),
        // A --root run is of the surface its root came from.
        surface: used.length > 0 ? used[0].record.surface : plan.surface,
        complete: reply.data.complete === true && used.every((u) => u.record.complete) && (prior?.complete ?? true),
        expiresAt: now + SNAPSHOT_TTL_MS,
      });
    }
    return reply;
  }

  /**
   * A snapshot's refmap after a run: every ref it recorded still names the
   * same element of the same process in the same state, and every entry is
   * the app's. Only then is what the run left what the next call compares
   * with; otherwise the snapshot is dropped.
   */
  private keepSnapshotAfterRun(id: string, record: DesktopSnapshotRecord, refmap: string): boolean {
    const entries = refmapEntries(refmap);
    const intact = entries !== null && [...entries.values()].every((e) => e.pid === record.app.pid)
      && [...record.pinned].every(([key, pin]) => {
        const entry = entries.get(key);
        return entry !== undefined && samePinned(entry, pin);
      });
    if (!intact) {
      this.desktopSnapshots.delete(id);
      return false;
    }
    record.refmapHash = sha256(refmap);
    return true;
  }

  /**
   * The ref an action names, against its snapshot as recorded: an unchanged
   * refmap, the same element of the app's process, and no password field.
   */
  private async checkActionRef(desktop: DesktopDeps, ref: DesktopRef, record: DesktopSnapshotRecord, generation: number): Promise<void> {
    const refmap = await desktop.readRefmap(ref.snapshotId);
    this.assertCurrent(generation);
    if (sha256(refmap) !== record.refmapHash) {
      this.desktopSnapshots.delete(ref.snapshotId);
      fail('snapshot_unknown', `snapshot ${ref.snapshotId} changed since it was taken; take a new one with command "snapshot"`);
    }
    const key = refmapKey(ref);
    const entry = refmapEntries(refmap)?.get(key);
    const pin = record.pinned.get(key);
    if (!entry || !pin || !samePinned(entry, pin) || entry.pid !== record.app.pid) {
      fail('snapshot_unknown', `${ref.ref} is not an element of snapshot ${ref.snapshotId} any more; take a new snapshot`);
    }
    if (entry.states?.includes('secure')) fail('policy_denied', 'that element is a password field; desktop actions do not act on it');
    // A password field reads as an ordinary text field by its role, so its
    // states decide, and only when a snapshot that read the whole tree
    // recorded them readably. A role agent-desktop could not read or map
    // (it writes "unknown") could be a text field too.
    const maybeTextField = entry.role === 'textfield' || entry.role === 'unknown' || entry.role === null;
    if (maybeTextField && (!record.complete || entry.states === null)) {
      const what = entry.role === 'textfield' ? 'that text field' : 'that element (its role could not be read)';
      fail('policy_denied', `wmux cannot tell whether ${what} is a password field (an incomplete snapshot, or unreadable states); take a new snapshot`);
    }
  }

  private async dispatchDesktopAction(
    agent: ComputerAgent,
    params: { command: unknown; args?: unknown; personWindow?: boolean },
    sent: InputProgress,
  ): Promise<ActionResult> {
    this.ensureReady();
    const desktop = this.deps.desktop;
    if (!desktop) fail('unsupported_platform', `desktop commands are not available on ${this.deps.platform ?? process.platform}`);
    // No input without a working emergency stop.
    if (!this.deps.stopKey.arm()) fail('stop_key_unavailable', STOP_KEY_UNAVAILABLE);
    const plan = planDesktopAction(params.command, params.args);
    const generation = this.generation;
    const { ref } = plan;
    const record = this.checkDesktopSnapshot(agent, ref.snapshotId, this.now());
    if (record.surface !== 'window') {
      fail('invalid_argument', `actions take refs from a snapshot or find of a window; ${ref.ref} comes from ${record.surface ? `a ${record.surface} snapshot` : 'a wait'}`);
    }
    this.requireWindow(agent, record.app, record.window, params.personWindow);
    await this.vet(agent, record.app, record.window, generation);
    this.assertCurrent(generation);
    // The app's slot, as every input action on it takes; never the lease:
    // these actions stay in the background.
    const release = await this.lanes.acquire(record.window.pid);
    try {
      // Everything that may have changed while waiting for consent or the slot.
      const now = this.now();
      this.assertCurrent(generation);
      if (!this.deps.stopKey.arm()) fail('stop_key_unavailable', STOP_KEY_UNAVAILABLE);
      const current = this.checkDesktopSnapshot(agent, ref.snapshotId, now);
      if (!this.vetWithoutPrompt(agent, current.app, current.window)) {
        fail('snapshot_unknown', `consent for ${current.app.name} is not given for this agent any more; take a snapshot to ask again`);
      }
      await this.checkActionRef(desktop, ref, current, generation);
      sent.use = this.useWindow(agent, current.app, current.window, params.personWindow, sent.paneEnds);
      // Refused before the rate slot and the marker, which only a run that starts may take.
      if (this.desktopRuns >= DESKTOP_MAX_RUNS) {
        fail('input_busy', `${DESKTOP_MAX_RUNS} desktop commands are already running; try again when one finishes`);
      }
      this.checkRate(agent.key, now);
      this.deps.onControl?.({ agent, action: plan.marker, window: current.window });
      let reply: DesktopReply;
      try {
        reply = await this.desktopRun(desktop, plan.argv, plan.timeoutMs, generation, {
          onStarted: () => {
            sent.requested = true;
          },
        });
      } catch (err) {
        // A stop or a timeout can settle the run before the runner's
        // "started" line is read, while agent-desktop is already running.
        if (err instanceof ComputerError && (err.code === 'aborted' || err.code === 'timeout')) sent.requested = true;
        throw err;
      }
      sent.done = true;
      const delivery = (reply.data.disposition as { delivery?: unknown } | undefined)?.delivery;
      const refmap = await desktop.readRefmap(ref.snapshotId);
      if (refmap === '') {
        // agent-desktop pruned the snapshot (another run saved newer ones): it is gone, not changed.
        this.desktopSnapshots.delete(ref.snapshotId);
      } else if (!this.keepSnapshotAfterRun(ref.snapshotId, current, refmap)) {
        fail('policy_denied', `snapshot ${ref.snapshotId} changed during the action; take a new snapshot`);
      }
      this.assertCurrent(generation);
      // agent-desktop found the element already as asked and sent nothing (check on a checked box).
      if (delivery === 'not_delivered') return { method: 'accessibility', verification: 'verified', delivery: 'background', disposition: 'not_delivered' };
      return { method: 'accessibility', verification: delivery === 'delivered_verified' ? 'verified' : 'unverified', delivery: 'background' };
    } finally {
      release();
    }
  }

  private checkDesktopSnapshot(agent: ComputerAgent, snapshotId: string, now: number): DesktopSnapshotRecord {
    if (now < this.abortedUntil) fail('aborted', 'computer use was just stopped by the user');
    const record = this.desktopSnapshots.get(snapshotId);
    if (!record || record.expiresAt < now) {
      fail('snapshot_unknown', `snapshot ${snapshotId} is unknown or expired; take one with command "snapshot" on that app`);
    }
    if (record.agentKey !== agent.key) fail('snapshot_unknown', 'that snapshot belongs to another agent');
    return record;
  }

  private async observe(
    agent: ComputerAgent,
    helper: HelperLike,
    target: { app: AppInfo; window: WindowInfo },
    mode: ObservationMode,
    generation: number,
  ): Promise<AppState> {
    // By pid, the process resolveTarget picked: an app id names every
    // instance of the app, and a helper resolves it to the active one or the
    // first (a scratch-profile Chrome beside the user's own).
    const state = await helper.request('getAppState', {
      app: `pid:${target.app.pid}`,
      window: target.window.id,
      mode,
      maxNodes: TREE_MAX_NODES,
      maxDepth: TREE_MAX_DEPTH,
    });
    this.assertCurrent(generation);
    // Always re-vet what the helper answered for, not only when the ids
    // changed: the app's path, bundle id or the window's elevation can differ
    // from the resolved pair, and a vetted window must belong to its app. A
    // consented app costs no prompt here.
    assertConsistent(state.app, state.window);
    await this.vet(agent, state.app, state.window, generation);
    return state;
  }

  /**
   * An input action. Its result's disposition follows its verification (a
   * call that returned is no proof of delivery); an error before the request
   * went to the helper is `not_delivered`, and after it the helper's verdict,
   * or `delivered_unverified` when there is none.
   */
  async control(agent: ComputerAgent, params: ControlParams): Promise<ActionResult> {
    const sent: InputProgress = { requested: false, done: false, paneEnds: this.owners.paneEnds(agent) };
    try {
      const result = await this.dispatchControl(agent, params, sent);
      this.settleUse(sent.use, true);
      return { ...result, disposition: result.verification === 'verified' ? 'delivered' : 'delivered_unverified' };
    } catch (err) {
      const error = inputActionError(err, sent.requested, sent.done);
      this.settleUse(sent.use, error.disposition !== 'not_delivered');
      throw error;
    }
  }

  /**
   * One window, one agent (windowOwners.ts): refuses input into a window
   * another agent uses. The window the person had in front is refused too,
   * until the agent says it means that one: wmux cannot know whether the
   * person asked for work exactly there.
   */
  private requireWindow(agent: ComputerAgent, app: AppInfo, window: WindowInfo, personWindow: boolean | undefined): void {
    const now = this.now();
    const other = this.owners.other(agent, window, now);
    if (other) fail('window_in_use', `${other} is working in this window of ${app.name}. Nothing was sent`);
    if (personWindow !== true && inFront(app, window) && !this.owners.owns(agent, window, now)) {
      fail('person_window', `the user has this window of ${app.name} in front. Nothing was sent`);
    }
  }

  /** A call that outlived its pane sends nothing and holds nothing. */
  private requirePane(agent: ComputerAgent, paneEnds: number): void {
    if (this.owners.paneEnds(agent) !== paneEnds) fail('aborted', 'the pane of this agent was closed');
  }

  private useWindow(agent: ComputerAgent, app: AppInfo, window: WindowInfo, personWindow: boolean | undefined, paneEnds: number): WindowUse {
    this.requirePane(agent, paneEnds);
    this.requireWindow(agent, app, window, personWindow);
    return this.owners.claim(agent, this.deps.markers?.markerFor(agent).label ?? agent.label, window, this.now());
  }

  private settleUse(use: WindowUse | undefined, sent: boolean): void {
    if (use) this.owners.settle(use, sent, this.now());
  }

  /** The agent's pane is gone: the windows it used are free. */
  endPane(ptyId: string): void {
    this.owners.endPane(ptyId);
  }

  private async dispatchControl(
    agent: ComputerAgent,
    params: ControlParams,
    sent: InputProgress,
  ): Promise<ActionResult> {
    const ready = this.ensureReady();
    const helper = {
      async request<M extends HelperMethod>(method: M, p: HelperMethods[M]['params'], beforeSend?: () => void): Promise<HelperMethods[M]['result']> {
        sent.requested = true;
        const result = await ready.request(method, p, beforeSend);
        sent.done = true;
        return result;
      },
    };
    // No input without a working emergency stop.
    if (!this.deps.stopKey.arm()) fail('stop_key_unavailable', STOP_KEY_UNAVAILABLE);
    if (params.action === 'openApp') fail('invalid_argument', 'openApp takes an app, not a snapshot');
    const generation = this.generation;
    if (!params.snapshotId) fail('invalid_argument', 'snapshotId is required; call getAppState first');
    const snapshotId = params.snapshotId;
    const snap = this.checkSnapshot(agent, snapshotId, this.now());
    // Keys and modifiers are checked before consent or the lock: a refused
    // chord raises no prompt and takes nothing.
    const keys = this.resolveKeys(params);
    this.requireWindow(agent, snap.app, snap.window, params.personWindow);
    // Consent may have been revoked (abort clears grants) since the snapshot.
    await this.vet(agent, snap.app, snap.window, generation);
    // Whether this helper can be told to stay in the background decides the
    // lane. Read from its hello: it starts the helper if none runs, which
    // the action needs anyway, and sends no request.
    const defer = (await ready.defersForeground?.()) === true;
    // Which actions need real input up front follows that helper's OS; its
    // hello is up now. A helper without one is this machine's.
    const os = ready.hello?.os ?? ((this.deps.platform ?? process.platform) === 'darwin' ? 'darwin' : 'win32');
    // Consent can take minutes; the clock and the stop key may both have
    // moved, so the snapshot and the cooldown are checked again on a fresh
    // clock before the lease, the slot and the rate slot are taken.
    this.assertCurrent(generation);
    let now = this.now();
    this.checkSnapshot(agent, snapshotId, now);

    const point = this.resolvePoint(params, snap);
    // The helper re-checks this window right before each input batch.
    const target = { pid: snap.window.pid, windowId: snap.window.id };
    const call = this.buildControlCall(params, snapshotId, target, point, keys);
    // Given once the action is valid and before the lease, so an agent left
    // waiting for the lease is shown in its own colour too.
    const marker = this.deps.markers?.markerFor(agent);
    const waiting = marker && { marker, ...target };
    const send = (foreground?: 'allow' | 'refuse'): Promise<ActionResult> => {
      const request: Record<string, unknown> = {
        ...call.params,
        ...(marker && { marker }),
        ...(foreground && { foreground }),
        ...(params.keepFront === true && { keepFront: true }),
        ...(params.tryBackground === true && { tryBackground: true }),
      };
      // Runs at the request's turn, right before it is written, so it goes by
      // the setting of that moment.
      return helper.request(call.method, request as never, () => {
        if (foreground !== 'refuse') this.requireFrontAllowed();
        // An app may come forward by itself after background input; under
        // `never` it is not left there.
        // With no front to take, the helper also tries the toolkits that
        // mostly work without it.
        const front = this.frontSetting();
        delete request.awayMs;
        if (front === 'never') {
          delete request.keepFront;
          if (os === 'win32') request.neverFront = true;
        } else if (front === 'away') {
          request.awayMs = AWAY_MS;
        }
      }) as Promise<ActionResult>;
    };

    if (!defer) {
      // A helper that cannot defer real input: the single lease of before,
      // taken at once or refused at once (input_busy, not_delivered).
      sent.use = this.useWindow(agent, snap.app, snap.window, params.personWindow, sent.paneEnds);
      return this.underLease(agent, now, sent, () => {
        this.checkRate(agent.key, now);
        this.deps.onControl?.({ agent, action: params.action, window: snap.window });
        return send();
      }, waiting);
    }

    const foreground = foregroundCertain({
      action: params.action,
      button: params.button,
      clickCount: clampInt(params.clickCount ?? 1, 1, 3),
      modifiers: keys?.modifiers ?? params.modifiers,
      text: params.text,
      direction: params.direction,
      background: params.tryBackground === true || this.frontSetting() !== 'always',
    }, os);
    // Every action on this app takes its slot first, foreground or not, so
    // one app's actions run in arrival order; other apps' agents never wait
    // on it. The wait happens outside the slot; everything that may have
    // changed meanwhile is checked again once it is held. Lock order is
    // always slot, then lease, and the lease never waits.
    const release = await this.lanes.acquire(target.pid);
    try {
      now = this.now();
      this.recheckInLane(agent, snapshotId, target.pid, generation, now);
      sent.use = this.useWindow(agent, snap.app, snap.window, params.personWindow, sent.paneEnds);
      if (foreground) {
        const at = now;
        return await this.underLease(agent, at, sent, () => {
          this.checkRate(agent.key, at);
          this.deps.onControl?.({ agent, action: params.action, window: snap.window });
          return send('allow');
        }, waiting);
      }
      // Charged once the action will really be sent: one that ended while
      // queued (a stop) costs no rate budget.
      this.checkRate(agent.key, now);
      this.deps.onControl?.({ agent, action: params.action, window: snap.window });
      let wayOn: string | undefined;
      try {
        return await send('refuse');
      } catch (err) {
        if (!(err instanceof ComputerError && err.code === 'needs_foreground')) throw err;
        // The Windows helper names the field where it is a way on, and says
        // what works for a row of a list (Core Background.Describe and
        // RowNeedsRealClick).
        wayOn = /\((.*(?:tryBackground: true|only by a real click).*)\)/.exec(err.message)?.[1];
        // Re-sent only when the helper says nothing went out (protocol
        // ForegroundMode rule). Any other verdict ends here: a re-send could
        // deliver it twice.
        if (err.disposition !== 'not_delivered') throw needsForegroundAsInternal(err, sent);
      }
      // Upgrade, still holding the slot, so a later action on this app stays
      // behind it. Checked first, then the lease: a failed check never
      // leaves the lease held.
      sent.requested = false;
      now = this.now();
      this.recheckInLane(agent, snapshotId, target.pid, generation, now);
      if (wayOn) this.requireFrontAllowed(wayOn);
      return await this.underLease(agent, now, sent, () => send('allow'), waiting, wayOn);
    } finally {
      release();
    }
  }

  /**
   * Real input under the foreground lease: takes it (input_busy at once when
   * another agent holds it), runs `send`, and only once that settles
   * (result, error or timeout) starts the lease's idle time. Until then the
   * lease stays busy, however long the request waits in the helper's queue,
   * so it cannot lapse while its own real input is still on the way. A
   * needs_foreground answer never reaches the agent. `waiting`: the marker
   * and window to show as waiting when another agent holds the lease. `wayOn`:
   * as for requireFrontAllowed.
   */
  private async underLease<T>(
    agent: ComputerAgent,
    now: number,
    sent: { requested: boolean },
    send: () => Promise<T>,
    waiting?: Omit<AgentMarkerWaitParams, 'waitingFor'>,
    wayOn?: string,
  ): Promise<T> {
    this.requireFrontAllowed();
    let ticket: LeaseTicket;
    try {
      ticket = this.lease.take(agent, now);
    } catch (err) {
      // Only a busy lease is something to wait for; any other refusal is final.
      if (waiting && err instanceof ComputerError && err.code === 'input_busy') this.showWaiting(waiting, now);
      throw err;
    }
    let sentNothing = false;
    try {
      return await send();
    } catch (err) {
      sentNothing = err instanceof ComputerError && err.disposition === 'not_delivered';
      // Only the helper can tell whether the person is away (protocol `awayMs`).
      if (sentNothing && (err as ComputerError).code === 'front_not_allowed') failFront(this.frontSetting() === 'never' ? 'never' : 'away', wayOn);
      throw needsForegroundAsInternal(err, sent);
    } finally {
      this.lease.touch(ticket, this.now(), sentNothing);
    }
  }

  /**
   * Settings › Computer use › Bring windows to the front. Real input takes the
   * front window, the pointer or the focus, so it is asked before the lease,
   * and again when the request's turn in the helper's queue has come: the
   * person may have changed the setting meanwhile. Never waits. `wayOn`:
   * the helper's reason, where the agent can still ask for background input.
   */
  private requireFrontAllowed(wayOn?: string): void {
    if (this.frontSetting() === 'never') failFront('never', wayOn);
  }

  /** The setting of this moment. A helper that cannot tell whether the person is away never gets the front. */
  private frontSetting(): BringToFront {
    const setting = this.deps.bringToFront?.() ?? 'always';
    const hello = this.helper?.hello;
    // With no helper up nothing is known yet; it is asked again once the request's turn has come.
    return setting === 'away' && hello && hello.capabilities.input?.whenAway !== true ? 'never' : setting;
  }

  /**
   * Another agent holds the lease: a helper that lists `markerWait` shows this
   * agent's marker as waiting on its window. Fire-and-forget, and sent on the
   * helper itself, not through the action's request wrapper, so it never
   * counts as the action's input. Sent only while a helper runs; it queues
   * behind the request in flight, and the helper drops a waiting marker on
   * its own after the lease's idle time, so one this agent never follows up
   * does not stay on screen.
   */
  private showWaiting(waiting: Omit<AgentMarkerWaitParams, 'waitingFor'>, now: number): void {
    const helper = this.helper;
    const holder = this.lease.holderKey(now);
    if (!helper || helper.supports?.('markerWait') !== true || holder === null) return;
    const waitingFor = this.deps.markers?.labelOf(holder) ?? this.lease.label(now) ?? '';
    void Promise.resolve()
      .then(() => helper.request('markerWait', { ...waiting, waitingFor }))
      .catch(() => undefined);
  }

  /** The helper method and params of a control action (arguments validated here, before any lock). */
  private buildControlCall(
    params: ControlParams,
    snapshotId: string,
    target: { pid: number; windowId: string },
    point: { x: number; y: number } | undefined,
    keys: { modifiers: Modifier[]; key: Key } | null,
  ): { method: HelperMethod; params: object } {
    switch (params.action) {
      case 'click':
        this.requireTarget(params, point);
        return {
          method: 'click',
          params: {
            snapshotId,
            target,
            ...(params.index !== undefined && { index: params.index }),
            ...(point && { point }),
            button: params.button ?? 'left',
            clickCount: clampInt(params.clickCount ?? 1, 1, 3),
            modifiers: validModifiers(params.modifiers),
          },
        };
      case 'setValue':
        if (params.index === undefined) fail('invalid_argument', 'setValue needs an element index');
        if (typeof params.value !== 'string') fail('invalid_argument', 'setValue needs a string value');
        return { method: 'setValue', params: { snapshotId, target, index: params.index, value: params.value } };
      case 'type':
        if (typeof params.text !== 'string' || params.text.length === 0) fail('invalid_argument', 'type needs text');
        return {
          method: 'type',
          params: {
            snapshotId,
            target,
            ...(params.index !== undefined && { index: params.index }),
            text: params.text,
          },
        };
      case 'pressKey': {
        const { key } = keys ?? fail('internal', 'pressKey reached the helper without a resolved key');
        return { method: 'pressKey', params: { snapshotId, target, key, repeat: clampInt(params.repeat ?? 1, 1, 50) } };
      }
      case 'hotkey': {
        const { modifiers, key } = keys ?? fail('internal', 'hotkey reached the helper without a resolved chord');
        return { method: 'hotkey', params: { snapshotId, target, modifiers, key } };
      }
      case 'scroll':
        this.requireTarget(params, point);
        return {
          method: 'scroll',
          params: {
            snapshotId,
            target,
            ...(params.index !== undefined && { index: params.index }),
            ...(point && { point }),
            direction: params.direction ?? 'down',
            amount: clampInt(params.amount ?? 3, 1, 50),
          },
        };
      default:
        return fail('invalid_argument', `unknown action ${String((params as { action: unknown }).action)}`);
    }
  }

  /**
   * Launches the app if needed, brings it forward and makes sure it has a
   * window (helper `openApp`, optional). Input like the other control
   * actions: it needs the stop key, the input lock and a rate slot. The
   * selector is checked against the blocklist before anything launches, and
   * the app the helper opened is checked again after.
   */
  async openApp(agent: ComputerAgent, params: { app: string }): Promise<{ app: AppInfo; window: (WindowInfo & { usedBy?: string }) | null; note?: string }> {
    let requested = false;
    try {
      return await this.dispatchOpenApp(agent, params, () => { requested = true; });
    } catch (err) {
      throw inputActionError(err, requested, false);
    }
  }

  private async dispatchOpenApp(
    agent: ComputerAgent,
    params: { app: string },
    onLaunch: () => void,
  ): Promise<{ app: AppInfo; window: (WindowInfo & { usedBy?: string }) | null; note?: string }> {
    const helper = this.ensureReady();
    if (!this.deps.stopKey.arm()) fail('stop_key_unavailable', STOP_KEY_UNAVAILABLE);
    const paneEnds = this.owners.paneEnds(agent);
    const generation = this.generation;
    if (typeof params.app !== 'string' || !params.app.trim()) fail('invalid_argument', 'openApp needs app');
    const coolingMs = this.abortedUntil - this.now();
    if (coolingMs > 0) fail('aborted', 'computer use was just stopped by the user');
    const ctx = this.deps.blockContext();
    // openApp never reaches another wmux, even with allowOtherWmux: macOS opens
    // a running app through its bundle, and every wmux shares one bundle id, so
    // the activation could land on this instance before the after-launch
    // check refuses it. Other wmux instances are driven through their windows.
    const strict: BlockContext = { ...ctx, allowOtherWmux: false };
    const named = selectorBlockReasonFor(params.app, ctx);
    if (named) fail('app_blocked', `${params.app}: ${BLOCK_REASON_TEXT[named]}`);
    // A .app path can be named anything: judge it by its bundle id, and open
    // nothing whose bundle id cannot be read.
    const bundlePath = appBundleSelector(params.app);
    if (bundlePath) {
      const bundleId = this.deps.readBundleId ? await this.deps.readBundleId(bundlePath).catch(() => null) : null;
      this.assertCurrent(generation);
      if (!bundleId) {
        fail('app_not_found', `wmux could not read the bundle id of ${bundlePath}, so it does not open it; use the app's name or its listApps id`);
      }
      const byId = selectorBlockReasonFor(bundleId, ctx);
      if (byId) fail('app_blocked', `${params.app}: ${BLOCK_REASON_TEXT[byId]}`);
    }
    if (!(await this.helperSupports(helper, 'openApp'))) {
      fail('unsupported_action', 'this computer-use helper cannot open apps yet; open the app another way (or ask the user to), then use getAppState');
    }
    this.assertCurrent(generation);
    // With consent on, an app that is already running is asked about before
    // it is brought forward. One that is not running has nothing to show the
    // person yet, so it is asked about right after the launch.
    const askPerApp = this.deps.askPerApp();
    if (askPerApp || ctx.allowOtherWmux) {
      const running = await helper.request('resolveTarget', { app: params.app }).catch(() => null);
      this.assertCurrent(generation);
      if (running) {
        assertConsistent(running.app, running.window);
        const wmux = blockReasonFor(running.app, strict);
        if (wmux) fail('app_blocked', `${running.app.name}: ${BLOCK_REASON_TEXT[wmux]}`);
        if (askPerApp) await this.vet(agent, running.app, running.window, generation);
      }
    }
    const now = this.now();
    const marker = this.deps.markers?.markerFor(agent);
    // Launching and raising an app is always real (foreground) input; the
    // lease stays busy until the launch request settles. No window is known
    // yet, so a refused openApp shows no waiting marker.
    const opened = await this.underLease(agent, now, { requested: true }, () => {
      this.checkRate(agent.key, now);
      onLaunch();
      const request: HelperMethods['openApp']['params'] = { app: params.app, ...(marker && { marker }) };
      return helper.request('openApp', request, () => {
        this.requireFrontAllowed();
        if (this.frontSetting() === 'away') request.awayMs = AWAY_MS;
        this.requirePane(agent, paneEnds);
      });
    });
    this.assertCurrent(generation);
    const reason = blockReasonFor(opened.app, { ...this.deps.blockContext(), allowOtherWmux: false });
    if (reason) fail('app_blocked', `${opened.app.name}: ${BLOCK_REASON_TEXT[reason]}`);
    if (opened.window) {
      assertConsistent(opened.app, opened.window);
      await this.vet(agent, opened.app, opened.window, generation);
      this.deps.onControl?.({ agent, action: 'openApp', window: opened.window });
      const usedBy = this.owners.other(agent, opened.window, this.now());
      if (usedBy) return { ...opened, window: { ...opened.window, usedBy } };
      // The agent put this window in front itself, so it is not asked about it.
      this.settleUse(this.useWindow(agent, opened.app, opened.window, true, paneEnds), true);
    } else if (askPerApp && this.grants.get(grantKey(agent, opened.app.id)) === false) {
      // No window to ask about, but the person said no to this app before.
      fail('app_blocked', `the user declined computer use of ${opened.app.name} for this agent`);
    }
    return opened;
  }

  /** Whether the helper's hello listed an optional method; starts the helper to find out. */
  private async helperSupports(helper: HelperLike, method: HelperMethod): Promise<boolean> {
    const known = helper.supports?.(method);
    if (known !== undefined) return known;
    const caps = await helper.request('capabilities', {});
    return helper.supports?.(method) ?? caps.actions.includes(method);
  }

  /**
   * The user's stop key. Kills in-flight work, takes down every consent prompt
   * this service raised (their parked calls fail with `aborted` right away),
   * drops the input lock and every consent given this run, and refuses input
   * and new prompts for a short cooldown so a queued action cannot slip in
   * right behind the stop.
   */
  abort(): void {
    this.generation += 1;
    this.withdrawConsentPrompts();
    // Ends the helper process, and every marker its overlay drew with it, so
    // no markerClear is needed (or could reach it: a request now would start
    // a fresh helper).
    this.helper?.abort('stopped by the user');
    this.deps.desktop?.abort();
    this.lease.clear();
    this.owners.clear();
    // Every action still waiting for its app's slot ends `aborted` without
    // reaching the helper.
    this.lanes.abortWaiting();
    this.grants.clear();
    this.abortedUntil = this.now() + ABORT_COOLDOWN_MS;
  }

  /** Who holds real (foreground) input right now, for the overlay and status UI. */
  inputHolder(): string | null {
    return this.lease.label(this.now());
  }

  dispose(): void {
    this.disposed = true;
    markComputerUseShutDown();
    this.generation += 1;
    this.withdrawConsentPrompts();
    this.helper?.dispose();
    this.helper = null;
    this.snapshots.clear();
    this.endDesktop();
  }

  /** Computer use was turned off: stop everything, then end the desktop runner and its snapshots. */
  turnedOff(): void {
    if (this.disposed) return;
    this.abort();
    this.endDesktop();
  }

  private endDesktop(): void {
    this.deps.desktop?.dispose();
    this.desktopSnapshots.clear();
  }

  private withdrawConsentPrompts(): void {
    // A prompt raised before the stop must not grant anything afterwards, and
    // must not stay on screen: aborting the signal makes each requester cancel
    // its prompt in the approval queue.
    this.consentAbort.abort();
    this.consentAbort = new AbortController();
    this.consentInflight.clear();
  }

  /** Canonical key (and chord) for pressKey / hotkey; null for other actions. */
  private resolveKeys(params: ControlParams): { modifiers: Modifier[]; key: Key } | null {
    if (params.modifiers !== undefined && params.action !== 'click') {
      // Dropping them silently would send a different input than asked for.
      fail('invalid_argument', `${params.action} takes no modifiers; use hotkey for a chord (e.g. ["ctrl","s"]) or click with modifiers`);
    }
    if (params.action === 'click') {
      validModifiers(params.modifiers);
      return null;
    }
    let resolved: { modifiers: Modifier[]; key: Key };
    if (params.action === 'pressKey') {
      const key = typeof params.key === 'string' ? normalizeKey(params.key) : null;
      if (!key) fail('invalid_argument', `pressKey needs one key from: ${KEY_VOCABULARY_TEXT}. Use hotkey for chords`);
      resolved = { modifiers: [], key };
    } else if (params.action === 'hotkey') {
      if (!Array.isArray(params.keys) || params.keys.length === 0) fail('invalid_argument', 'hotkey needs keys');
      const chord = parseHotkey(params.keys);
      if ('error' in chord) fail('invalid_argument', `${chord.error}. Keys: ${KEY_VOCABULARY_TEXT}`);
      resolved = chord;
    } else {
      return null;
    }
    this.refuseOsChord(resolved.modifiers, resolved.key);
    return resolved;
  }

  private refuseOsChord(modifiers: Modifier[], key: Key): void {
    const why = osChordRefusal(this.deps.platform ?? process.platform, modifiers, key);
    if (why) {
      const chord = [...modifiers, key].join('+');
      fail('shortcut_blocked', `${chord} is refused because ${why}`);
    }
  }

  private assertCurrent(generation: number): void {
    if (generation !== this.generation) fail('aborted', 'computer use was stopped by the user');
  }

  /**
   * A snapshot this agent may act on now: not inside the stop cooldown,
   * known, not expired, and its own.
   */
  private checkSnapshot(agent: ComputerAgent, snapshotId: string, now: number): SnapshotRecord {
    if (now < this.abortedUntil) fail('aborted', 'computer use was just stopped by the user');
    const record = this.snapshots.get(snapshotId);
    if (!record || record.expiresAt < now) fail('snapshot_unknown', `snapshot ${snapshotId} is unknown or expired`);
    if (record.agentKey !== agent.key) fail('snapshot_unknown', 'that snapshot belongs to another agent');
    return record;
  }

  /**
   * The part of vet that needs no prompt: the blocklist, elevation and the
   * remembered answer. True when the app may be used now (consent given, or
   * not asked for); false when a prompt would be needed. Throws for a
   * blocked app, an elevated window or a remembered Deny.
   */
  private vetWithoutPrompt(agent: ComputerAgent, app: AppInfo, window: WindowInfo): boolean {
    const reason = blockReasonFor(app, this.deps.blockContext());
    if (reason) fail('app_blocked', `${app.name}: ${BLOCK_REASON_TEXT[reason]}`);
    if (window.elevated) {
      fail('target_elevated', `${app.name} runs as administrator; Windows blocks input from wmux into it`);
    }
    // Consent is opt-in: off, every app that passed the blocklist counts as consented.
    if (!this.deps.askPerApp()) return true;
    const granted = this.grants.get(grantKey(agent, app.id));
    if (granted === false) fail('app_blocked', `the user declined computer use of ${app.name} for this agent`);
    return granted === true;
  }

  private async vet(agent: ComputerAgent, app: AppInfo, window: WindowInfo, generation: number): Promise<void> {
    if (this.vetWithoutPrompt(agent, app, window)) return;
    const key = grantKey(agent, app.id);

    let pending = this.consentInflight.get(key);
    if (!pending) {
      // Right after a stop no new prompt goes up: the person just said stop.
      const coolingMs = this.abortedUntil - this.now();
      if (coolingMs > 0) {
        fail('aborted', `computer use was just stopped by the user; no new request for ${Math.ceil(coolingMs / 1000)} s`);
      }
      pending = this.deps
        .requestConsent({ agent, app, window, epoch: this.generation, signal: this.consentAbort.signal })
        .catch((): ConsentAnswer => 'unavailable');
      this.consentInflight.set(key, pending);
    }
    let answer: ConsentAnswer;
    try {
      answer = await pending;
    } finally {
      if (this.consentInflight.get(key) === pending) this.consentInflight.delete(key);
    }
    // An answer that arrives after a stop belongs to the world before it.
    this.assertCurrent(generation);
    switch (answer) {
      case 'approved':
        this.grants.set(key, true);
        return;
      case 'denied':
        // Only an explicit Deny is remembered.
        this.grants.set(key, false);
        return fail('app_blocked', `the user declined computer use of ${app.name} for this agent`);
      case 'expired':
        return fail(
          'timeout',
          `nobody answered the consent prompt for ${app.name} in time. That is not a refusal and was not remembered: the next call asks again`,
        );
      case 'withdrawn':
        return fail('aborted', 'computer use was stopped by the user');
      default:
        return fail('internal', `wmux could not show the consent prompt for ${app.name}; nothing was remembered`);
    }
  }

  /**
   * After waiting for a pid slot: everything that may have changed while the
   * action waited, checked again without a prompt. Each failure is
   * not_delivered (nothing went to the helper).
   */
  private recheckInLane(agent: ComputerAgent, snapshotId: string, pid: number, generation: number, now: number): void {
    this.assertCurrent(generation);
    // The stop key may have been lost (another app took the chord) while
    // the action waited.
    if (!this.deps.stopKey.arm()) fail('stop_key_unavailable', STOP_KEY_UNAVAILABLE);
    const record = this.checkSnapshot(agent, snapshotId, now);
    if (record.window.pid !== pid) fail('internal', 'the snapshot window does not belong to the app this action waited for');
    if (!this.vetWithoutPrompt(agent, record.app, record.window)) {
      // A prompt is never raised while holding an app's slot: getAppState asks.
      fail('snapshot_unknown', `consent for ${record.app.name} is not given for this agent any more; call getAppState to ask again`);
    }
  }

  private checkRate(agentKey: string, now: number): void {
    const windowStart = now - 60_000;
    const recent = (this.controlLog.get(agentKey) ?? []).filter((t) => t > windowStart);
    if (recent.length >= CONTROL_RATE_PER_MINUTE) {
      this.controlLog.set(agentKey, recent);
      fail('input_busy', `more than ${CONTROL_RATE_PER_MINUTE} input actions in a minute; slow down and check the app state`);
    }
    recent.push(now);
    this.controlLog.set(agentKey, recent);
  }

  private resolvePoint(params: ControlParams, snap: SnapshotRecord): { x: number; y: number } | undefined {
    if (params.x === undefined && params.y === undefined) return undefined;
    if (params.index !== undefined) fail('invalid_argument', 'give either an element index or x/y, not both');
    if (typeof params.x !== 'number' || typeof params.y !== 'number') fail('invalid_argument', 'x and y must both be numbers');
    if (!snap.image) fail('invalid_argument', 'x/y need a snapshot taken with a screenshot (mode "vision" or "both")');
    const point = screenshotPointToWindow(params.x, params.y, snap.image);
    if (!point) fail('invalid_argument', `(${params.x}, ${params.y}) is outside the ${snap.image.width}x${snap.image.height} screenshot`);
    return point;
  }

  private requireTarget(params: ControlParams, point: { x: number; y: number } | undefined): void {
    if (params.index === undefined && !point) fail('invalid_argument', `${params.action} needs an element index or x/y`);
  }

  private recordSnapshot(id: string, record: SnapshotRecord): void {
    this.snapshots.set(id, record);
    if (this.snapshots.size <= SNAPSHOT_RECORD_LIMIT) return;
    const now = this.now();
    for (const [key, value] of this.snapshots) {
      if (value.expiresAt < now || this.snapshots.size > SNAPSHOT_RECORD_LIMIT) this.snapshots.delete(key);
      if (this.snapshots.size <= SNAPSHOT_RECORD_LIMIT) break;
    }
  }
}

/**
 * Drops what cannot work without a missing OS permission, so an agent learns
 * up front instead of from a permission_missing error: no Accessibility, no
 * input (openApp included) and no tree; no Screen Recording, no screenshot.
 * getAppState goes when no observation mode is left. The marker methods are
 * main's to call, never an agent's, so they are never listed.
 */
export function capabilitiesForAgent(helperCaps: HelperCapabilities): AgentCapabilities {
  const caps = { ...helperCaps, actions: helperCaps.actions.filter((a) => !MAIN_ONLY_METHODS.has(a)) };
  const missing: Array<'accessibility' | 'screenRecording'> = [];
  if (!caps.permissions.accessibility) missing.push('accessibility');
  if (!caps.permissions.screenRecording) missing.push('screenRecording');
  if (missing.length === 0) return caps;
  const control: ReadonlySet<string> = new Set(COMPUTER_CONTROL_ACTIONS);
  const modes = caps.modes.filter((m) =>
    m === 'ax' ? caps.permissions.accessibility
      : m === 'vision' ? caps.permissions.screenRecording
        : caps.permissions.accessibility && caps.permissions.screenRecording);
  const actions = caps.actions.filter((a) =>
    (caps.permissions.accessibility || !control.has(a)) && (a !== 'getAppState' || modes.length > 0));
  // No Accessibility, no input at all: background ways of sending it do not apply.
  const { input, ...rest } = caps;
  return { ...rest, ...(caps.permissions.accessibility && input ? { input } : {}), actions, modes, missingPermissions: missing };
}

/** What an agent hears when its step needs the front and may not have it. */
function failFront(setting: 'away' | 'never', wayOn: string | undefined): never {
  const why = setting === 'away'
    ? `who is at the computer and lets agents do that only when away (no keyboard or mouse for ${AWAY_WORDS}). Nothing was sent. Go on with work that does not need it, or try again later`
    : 'and the user does not let agents bring windows to the front. Nothing was sent';
  throw new ComputerError('front_not_allowed', `this step needs the app in front of the user, ${why}${wayOn ? `: ${wayOn}` : ''}`, 'not_delivered');
}

/**
 * needs_foreground is internal to main: an agent never sees the code. Every
 * place that would surface it goes through here. With `not_delivered` the
 * helper says nothing went out for the action, so the error stays
 * `not_delivered`; any other verdict may have sent input and is
 * `delivered_unverified`. Other errors pass through unchanged.
 */
function needsForegroundAsInternal(err: unknown, sent: { requested: boolean }): unknown {
  if (!(err instanceof ComputerError && err.code === 'needs_foreground')) return err;
  const nothingSent = err.disposition === 'not_delivered';
  if (nothingSent) sent.requested = false;
  return new ComputerError(
    'internal',
    nothingSent
      ? 'the computer-use helper refused real input it was allowed to use; nothing was sent'
      : `the computer-use helper asked for real input after it may have sent some (${err.message}); nothing more was sent`,
    nothingSent ? 'not_delivered' : 'delivered_unverified',
  );
}

/** A thin tree whose screenshot could not be added: the tree stands, the reason rides along. */
function screenshotNotAdded(thin: string, code: 'permission_missing' | 'screenshot_failed', why: string): ScreenshotStatus {
  return { status: 'failed', error: { code, message: `${thin}, but no screenshot was added: ${why}` } };
}

/** A window the helper reports must belong to the app it reports with it. */
function assertConsistent(app: AppInfo, window: WindowInfo): void {
  if (app.pid !== window.pid || app.id !== window.appId) {
    fail('internal', `the computer-use helper reported a window that does not belong to ${app.name}`);
  }
}

function grantKey(agent: ComputerAgent, appId: string): string {
  return `${agent.key}\u0000${appId}`;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function validModifiers(modifiers: Modifier[] | undefined): Modifier[] {
  if (!modifiers) return [];
  for (const m of modifiers) {
    if (!MODIFIERS.includes(m)) fail('invalid_argument', `unknown modifier ${String(m)}`);
  }
  return [...new Set(modifiers)];
}
