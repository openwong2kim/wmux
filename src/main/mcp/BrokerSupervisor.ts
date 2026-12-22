import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { probeBrokerPipe } from './brokerProbe';
import { brokerOffEffects, type BrokerOffEffects } from './brokerOffMarker';
import { parseBrokerConnectionsReport, type BrokerDownReason, type BrokerStampMessage, type BrokerStatus } from '../../shared/mcpSessions';
import { processStartTime } from '../../shared/processStartTime';
import { BROKER_EXIT_PATH_OCCUPIED, BROKER_EXIT_PEER_UNAVAILABLE, brokerDecision, type BrokerDecision, type BrokerSetting } from '../../shared/mcpBroker';
import { readBrokerSetting, type BrokerSettingRead } from '../../shared/brokerSetting';
import { BROKER_LIMITS_ENV, type BrokerLimits } from '../../shared/brokerLimits';
import { readBrokerLimitsConfig } from './brokerConfig';
import { brokerReachable } from './brokerReach';

/**
 * Supervises the shared MCP broker process (Option A,
 * plans/mcp-broker-design-2026-07-16.md). Mirrors the daemon launcher's
 * pattern: Electron's own binary with ELECTRON_RUN_AS_NODE=1, restart with
 * backoff on crash, no restart on the "pipe already owned" exit (75).
 *
 * On or off by the rule in shared/mcpBroker.ts: WMUX_MCP_BROKER, then the
 * Settings choice, then the platform default (on for macOS and Linux). While
 * off nothing here runs and registration keeps pointing agents at the
 * single-child bundle — the pre-broker world, byte for byte.
 */
let settingAtStart: BrokerSettingRead | null = null;

/**
 * The Settings choice as this app read it, once (main/index.ts reads it at
 * start, before any window or IPC can save a new one): a change made in Settings
 * applies from the next wmux start, like the environment variable, so the
 * broker and the registrations never disagree within one run.
 */
export function brokerSettingAtStart(): BrokerSettingRead {
  if (!settingAtStart) settingAtStart = readBrokerSetting();
  return settingAtStart;
}

/** Tests only: forget the choice read at start. */
export function resetBrokerSettingForTests(read: BrokerSettingRead | null = null): void {
  settingAtStart = read;
}

export function mcpBrokerDecision(setting: BrokerSetting = brokerSettingAtStart().setting): BrokerDecision {
  return brokerDecision(process.platform, process.env.WMUX_MCP_BROKER, setting);
}

export function isMcpBrokerEnabled(): boolean {
  return mcpBrokerDecision().on;
}

const RESTART_BACKOFF_MS = [500, 1000, 2000, 5000, 10000];
/** A broker that survived this long resets the backoff ladder. */
const STABLE_MS = 30_000;
const EXIT_ALREADY_RUNNING = 75;

interface TerminalExit {
  reason: Extract<BrokerDownReason, 'path-occupied' | 'peer-unavailable'>;
  message: string;
}
/** Another owner holds the broker's Windows pipe name: no restart frees it. */
const PIPE_HELD_ELSEWHERE: TerminalExit = { reason: 'path-occupied', message: 'another owner holds the broker pipe' };
/** The broker's Windows pipe stayed busy with an owner no probe could read. */
const PIPE_HELD_BUSY: TerminalExit = { reason: 'path-occupied', message: 'the broker pipe stayed busy and its owner could not be read' };
/**
 * Consecutive 'busy' reclaim probes (about 2 min at RECLAIM_PROBE_MS) after
 * which the pipe counts as held elsewhere: a broker always keeps an instance
 * listening, so only a broker at its instance cap stays busy, and a holder
 * that keeps its one instance connected would otherwise be waited on forever.
 * Since that broker could be ours, this stop does not mark the broker off.
 */
const BUSY_PROBES_BEFORE_TERMINAL = 8;
/**
 * Consecutive 'unknown' reclaim probes (about 2 min) after which a broker is
 * started to bind the pipe itself: its own owner check runs where main's
 * could not, and it stands down (exit 75) or stops for good (exit 78) as the
 * pipe warrants. An unknown probe never ends in the terminal state.
 */
const UNKNOWN_PROBES_BEFORE_BIND = 8;

/** Broker exits that a restart cannot fix. */
const TERMINAL_EXITS: Readonly<Record<number, TerminalExit>> = {
  [BROKER_EXIT_PATH_OCCUPIED]: process.platform === 'win32'
    ? PIPE_HELD_ELSEWHERE
    : { reason: 'path-occupied', message: 'the broker socket path holds something that is not a socket' },
  [BROKER_EXIT_PEER_UNAVAILABLE]: { reason: 'peer-unavailable', message: 'the broker could not confirm which process connects to it' },
};
/** How often a stood-down supervisor probes whether the pipe was orphaned. */
const RECLAIM_PROBE_MS = 15_000;
/** Per-probe connect timeout — Windows named-pipe connect can hang without it. */
const PROBE_TIMEOUT_MS = 200;
/**
 * The crash-loop breaker: this many failures (crash exits and failed spawns)
 * within each window stop the restarts until wmux restarts. The long window
 * catches a broker that lives past STABLE_MS each time, which resets the
 * backoff and would otherwise loop forever.
 */
const BREAKER_WINDOWS: ReadonlyArray<{ failures: number; withinMs: number }> = [
  { failures: 5, withinMs: 60_000 },
  { failures: 8, withinMs: 30 * 60_000 },
];

export class BrokerSupervisor {
  private child: ChildProcess | null = null;
  private restarts = 0;
  private stopped = false;
  private restartTimer: NodeJS.Timeout | null = null;
  /** Set when start() bailed because the broker script was missing. */
  private scriptMissing = false;
  /** Exit-75 reclaim probe (W2): live only while standing down for another broker. */
  private reclaimTimer: NodeJS.Timeout | null = null;
  /** Reclaim probes in a row that found the pipe busy. */
  private busyProbes = 0;
  /** Reclaim probes in a row whose owner check could not run. */
  private unknownProbes = 0;
  /** When the current child was spawned; null while none runs. */
  private childStartedAt: number | null = null;
  /** The current child's start time as the OS reports it, read right after the spawn. */
  private childProcessStartedAt: string | null = null;
  /** The stamp sent to the current child, new for each spawn; null while none runs. */
  private childStamp: Buffer | null = null;
  /** Open connections, as the current child last reported them. */
  private connections = 0;
  private crashExits = 0;
  /** Spawns that failed outright (ENOENT, EPERM, a scanner): not crashes. */
  private spawnFailures = 0;
  private standDowns = 0;
  /** When each recent failure happened, oldest first (the longest window's worth). */
  private failureTimes: number[] = [];
  /** Set once the breaker trips; cleared only by a new supervisor (an app restart). */
  private tripped = false;
  /** Set by an exit no restart can fix (TERMINAL_EXITS). */
  private terminalReason: TerminalExit['reason'] | null = null;
  /** Tool calls in flight, as the current child last reported them. */
  private inflight: string[] = [];
  private lastCrashTools: string[] = [];
  private readonly brokerOff: BrokerOffEffects;
  private readonly startTimeOf: (pid: number) => bigint | null;
  private readonly readLimits: () => { limits: BrokerLimits; ignored: string[] };
  private readonly reachable: () => boolean;
  /** The limits the current or last broker was started with; null before the first start. */
  private limits: { limits: BrokerLimits; ignored: string[] } | null = null;

  constructor(opts: {
    brokerOff?: BrokerOffEffects;
    startTimeOf?: (pid: number) => bigint | null;
    readLimits?: () => { limits: BrokerLimits; ignored: string[] };
    reachable?: () => boolean;
  } = {}) {
    this.reachable = opts.reachable ?? brokerReachable;
    this.readLimits = opts.readLimits ?? (() => readBrokerLimitsConfig());
    this.brokerOff = opts.brokerOff ?? brokerOffEffects();
    this.startTimeOf = opts.startTimeOf ?? processStartTime;
  }

  /**
   * The broker this supervisor spawned: its pid, and the start time the OS
   * reported for it right after the spawn (null when that could not be read).
   * Null while no child runs.
   */
  get identity(): { pid: number; startedAt: string | null } | null {
    const pid = this.child?.pid;
    return pid === undefined ? null : { pid, startedAt: this.childProcessStartedAt };
  }

  /**
   * Whether `stamp` is the one sent to the broker running now (compared in
   * constant time). Always false while none runs.
   */
  stampMatches(stamp: string): boolean {
    const expected = this.childStamp;
    if (expected === null) return false;
    const got = Buffer.from(stamp, 'utf8');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  }

  /** True while another broker serves the pipe and this supervisor stands down for it. */
  get standingDown(): boolean {
    return this.reclaimTimer !== null;
  }

  /** Counts for `wmux doctor` (mcp.sessions.summary). */
  status(): BrokerStatus {
    const pid = this.child?.pid ?? null;
    return {
      running: pid !== null,
      pid,
      uptimeS: this.child && this.childStartedAt !== null ? Math.floor((Date.now() - this.childStartedAt) / 1000) : null,
      connections: this.child ? this.connections : 0,
      crashExits: this.crashExits,
      spawnFailures: this.spawnFailures,
      standDowns: this.standDowns,
      standingDown: this.standingDown,
      downReason: this.downReason(),
      lastCrashTools: [...this.lastCrashTools],
      ...(this.limits ? { limits: { ...this.limits.limits }, ignoredLimits: [...this.limits.ignored] } : {}),
    };
  }

  /** Why no broker runs, or null while one does. */
  downReason(): BrokerDownReason | null {
    if (this.child) return null;
    if (this.stopped) return 'stopped';
    if (this.scriptMissing) return 'script-missing';
    if (this.reclaimTimer) return 'standing-down';
    if (this.terminalReason) return this.terminalReason;
    if (this.tripped) return 'crash-loop';
    if (this.restartTimer) return 'restarting';
    return 'not-started';
  }

  /** Resolve the broker script for the current build layout. */
  private getBrokerScriptPath(): string | null {
    if (app.isPackaged) {
      const bundled = path.join(process.resourcesPath, 'mcp-bundle', 'broker.js');
      return fs.existsSync(bundled) ? bundled : null;
    }
    // Dev: unbundled tsc output (has node_modules access), same layout rule
    // as McpRegistrar.getMcpScriptPath.
    const devPath = path.join(app.getAppPath(), 'dist', 'mcp', 'mcp', 'broker.js');
    return fs.existsSync(devPath) ? devPath : null;
  }

  start(): void {
    if (this.stopped || this.child || this.tripped) return;
    if (!this.reachable()) {
      console.log('[BrokerSupervisor] no launcher in this build can reach the broker; not starting it (agents use their own MCP server)');
      return;
    }
    const script = this.getBrokerScriptPath();
    if (!script) {
      this.scriptMissing = true;
      console.error('[BrokerSupervisor] broker script not found — broker disabled');
      return;
    }
    this.scriptMissing = false;
    // A broker is starting here, so none is meant to be off: a marker an
    // earlier run's breaker, or another instance's, left goes.
    this.brokerOff.clear();

    // Defensive: if a reclaim probe is somehow still armed as we spawn our own
    // child, tear it down — otherwise every 15s tick would see our live broker
    // and early-return without ever clearing, leaking the interval. Not
    // reachable in current wiring (reclaimTick clears its own timer before
    // calling start()), purely belt-and-suspenders.
    if (this.reclaimTimer) {
      clearInterval(this.reclaimTimer);
      this.reclaimTimer = null;
    }

    const startedAt = Date.now();
    // --disable-sigusr1: a signal from another process of this user does not
    // open the broker's inspector. The broker always runs on the app's own
    // binary (Electron as Node), which takes the flag.
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    // A WMUX_SOCKET_PATH in main's environment (an app started from a pane of
    // another instance) names that instance's socket; the broker talks only
    // to this one.
    delete env.WMUX_SOCKET_PATH;
    // config.json mcp.broker, read at each start: a change applies from the
    // next broker start.
    this.limits = this.readLimits();
    env[BROKER_LIMITS_ENV] = JSON.stringify(this.limits.limits);
    const child = spawn(process.execPath, ['--disable-sigusr1', script], {
      env,
      // The IPC channel carries the broker's connection reports; stdout stays
      // ignored, since a hosted server's stray console.log would land there.
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    });
    this.child = child;
    this.childStartedAt = startedAt;
    const processStartedAt = child.pid === undefined ? null : this.startTimeOf(child.pid);
    this.childProcessStartedAt = processStartedAt === null ? null : String(processStartedAt);
    // The broker stamps the identity calls of the sessions it verified with
    // this, and main takes a claim through the broker only with it.
    const stamp = crypto.randomBytes(32).toString('hex');
    this.childStamp = Buffer.from(stamp, 'utf8');
    // A broker that never gets its stamp could vouch for no session, so it is
    // ended and the usual restart spawns one with a new stamp.
    const noStamp = () => {
      if (this.child !== child) return;
      console.error('[BrokerSupervisor] could not hand the broker its stamp; restarting it');
      child.kill();
    };
    if (child.pid !== undefined) {
      if (!child.connected) noStamp();
      else {
        const message: BrokerStampMessage = { wmuxBroker: 'stamp', stamp };
        child.send(message, (err) => { if (err) noStamp(); });
      }
    }
    this.connections = 0;
    this.inflight = [];
    console.log(`[BrokerSupervisor] broker started pid=${child.pid}`);

    child.on('message', (message: unknown) => {
      if (this.child !== child) return;
      const report = parseBrokerConnectionsReport(message);
      if (report === null) return;
      this.connections = report.open;
      this.inflight = report.inflight;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (line) console.log(`[mcp-broker] ${line}`);
    });

    // Guard so a spawn 'error' and the trailing 'exit' don't both schedule a
    // restart (a failed spawn emits both).
    let settled = false;
    const scheduleRestart = (reason: string, kind: 'crash' | 'spawn') => {
      if (settled) return;
      settled = true;
      // A failed spawn ran no tools: an older crash's names would mislead.
      this.lastCrashTools = kind === 'crash' ? this.inflight : [];
      this.clearChild();
      if (this.stopped) return;
      if (kind === 'spawn') this.spawnFailures++;
      else this.crashExits++;
      if (this.noteFailure()) return;
      if (Date.now() - startedAt > STABLE_MS) this.restarts = 0;
      const delay = RESTART_BACKOFF_MS[Math.min(this.restarts, RESTART_BACKOFF_MS.length - 1)];
      this.restarts++;
      console.error(`[BrokerSupervisor] ${reason}; restart in ${delay}ms`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.start();
      }, delay);
    };

    // A spawn failure (EPERM, ENOENT, ...) emits 'error'. With no listener this
    // throws in the main process and can take down the whole app for an optional
    // feature — treat it like a crash exit: log, clear the handle, fail open via
    // the same backoff restart.
    // A child that is no longer the current one (stop() then resume() spawned a
    // replacement before it exited) must not touch the replacement's state.
    child.on('error', (err) => {
      if (this.child !== child) return;
      console.error(`[BrokerSupervisor] broker spawn error: ${err.message}`);
      scheduleRestart('broker spawn error', 'spawn');
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      if (this.stopped) {
        this.clearChild();
        settled = true;
        return;
      }
      if (code === EXIT_ALREADY_RUNNING) {
        // Another live broker owns the pipe (e.g. HMR main reload raced the
        // old instance). The pipe is served either way — do not fight it, but
        // keep probing: if that other broker later dies, nothing else would
        // reclaim the orphaned pipe and every shim would be stranded (W2).
        this.clearChild();
        settled = true;
        this.standDowns++;
        console.log('[BrokerSupervisor] pipe already served by another broker; standing down');
        this.startReclaimProbe();
        return;
      }
      const terminal = code === null ? undefined : TERMINAL_EXITS[code];
      if (terminal) {
        this.clearChild();
        settled = true;
        this.stopForGood(terminal);
        return;
      }
      scheduleRestart(`broker exited code=${code} signal=${signal}`, 'crash');
    });
  }

  /**
   * No restart can fix it: stop the way a tripped breaker does, and (unless
   * `markOff` is false) mark the broker off so launchers start their own
   * server.
   */
  private stopForGood(terminal: TerminalExit, markOff = true): void {
    this.tripped = true;
    this.terminalReason = terminal.reason;
    console.error(`[BrokerSupervisor] ${terminal.message}; not restarting it until wmux restarts (agents use their own MCP server)`);
    if (markOff) void this.brokerOff.tripped().catch(() => undefined);
  }

  private clearChild(): void {
    this.child = null;
    this.childStartedAt = null;
    this.childProcessStartedAt = null;
    this.childStamp = null;
    this.connections = 0;
    this.inflight = [];
  }

  /**
   * Record a failure; true when it trips the breaker. A tripped breaker stops
   * the restarts and marks the broker off (unless another instance's broker
   * serves the pipe), so native launchers go straight to their own server.
   * The agents' registrations are left alone.
   */
  private noteFailure(): boolean {
    const now = Date.now();
    const longest = Math.max(...BREAKER_WINDOWS.map((w) => w.withinMs));
    this.failureTimes = [...this.failureTimes.filter((t) => now - t < longest), now];
    const trips = BREAKER_WINDOWS.some(
      (w) => this.failureTimes.filter((t) => now - t < w.withinMs).length >= w.failures,
    );
    if (!trips) return false;
    this.tripped = true;
    console.error(
      `[BrokerSupervisor] ${this.failureTimes.length} broker failures; ` +
        'not restarting it until wmux restarts (agents use their own MCP server)',
    );
    void this.brokerOff.tripped().catch(() => undefined);
    return true;
  }

  /**
   * Resolve `true` once a broker of this user serves the pipe, `false` on
   * deadline. Never rejects and never blocks boot beyond `timeoutMs`: the caller
   * uses the result to decide whether agents get the shim (broker up) or the
   * full bundle (broker down) — a false is a fail-open, not an error (W1).
   *
   * Polls every 200ms; each probe socket carries its own 200ms connect timeout
   * so a half-open pipe (server spawned but not yet listening) can't hang us.
   * On Windows the probe reads the pipe's owner (brokerProbe.ts), so a pipe
   * another owner holds is never "ready"; it ends the wait at once.
   */
  async whenReady(timeoutMs = 4000): Promise<boolean> {
    // start() already gave up (script missing) — no point polling to the deadline.
    if (this.scriptMissing) return false;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await probeBrokerPipe(PROBE_TIMEOUT_MS);
      if (state === 'ours') return true;
      if (state === 'foreign' || Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, PROBE_TIMEOUT_MS));
    }
  }

  /**
   * After standing down on exit 75, poll the pipe: when a probe finds nothing
   * serving it the other broker is gone, so clear the timer and reclaim the
   * pipe via start(). If two instances both stood down, both reclaim and one
   * loses the race (exit 75 again → re-arms this probe), converging to one
   * owner. A pipe another owner holds (Windows) is not another broker: the
   * supervisor stops for good, as for exit 78. A pipe whose instances are all
   * in use ('busy') waits for the next tick, up to BUSY_PROBES_BEFORE_TERMINAL
   * in a row; then it counts as held elsewhere too, without marking the broker
   * off. A probe whose owner check could not run ('unknown') is asked again
   * and counts toward neither; UNKNOWN_PROBES_BEFORE_BIND in a row start a
   * broker, whose own check decides.
   */
  private startReclaimProbe(): void {
    if (this.stopped || this.reclaimTimer) return;
    this.busyProbes = 0;
    this.unknownProbes = 0;
    this.reclaimTimer = setInterval(() => {
      void this.reclaimTick();
    }, RECLAIM_PROBE_MS);
  }

  private async reclaimTick(): Promise<void> {
    const state = await probeBrokerPipe(PROBE_TIMEOUT_MS);
    if (state === 'unknown') {
      // The check could not run: ask again, without touching the busy count.
      if (++this.unknownProbes < UNKNOWN_PROBES_BEFORE_BIND) return;
      if (this.reclaimTimer) {
        clearInterval(this.reclaimTimer);
        this.reclaimTimer = null;
      }
      if (this.stopped) return;
      console.log(`[BrokerSupervisor] the broker pipe's owner could not be checked ${this.unknownProbes} times; starting a broker to bind it`);
      this.start();
      return;
    }
    this.unknownProbes = 0;
    this.busyProbes = state === 'busy' ? this.busyProbes + 1 : 0;
    if (state === 'ours') return; // still owned — keep waiting
    if (state === 'busy' && this.busyProbes < BUSY_PROBES_BEFORE_TERMINAL) return; // ask again
    if (this.reclaimTimer) {
      clearInterval(this.reclaimTimer);
      this.reclaimTimer = null;
    }
    if (this.stopped) return;
    if (state === 'foreign' || state === 'busy') {
      // Only another owner marks the broker off: a busy pipe may be our own
      // broker at its instance cap, which would serve again later.
      if (state === 'foreign') this.stopForGood(PIPE_HELD_ELSEWHERE);
      else this.stopForGood(PIPE_HELD_BUSY, false);
      return;
    }
    console.log('[BrokerSupervisor] broker pipe orphaned — reclaiming');
    this.start();
  }

  /** Stop the broker when the registration just proved that no launcher reaches it. */
  stopIfUnreachable(): void {
    if (this.reachable()) return;
    if (this.child) console.log('[BrokerSupervisor] no launcher in this build can reach the broker; stopping it');
    this.stop();
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.reclaimTimer) {
      clearInterval(this.reclaimTimer);
      this.reclaimTimer = null;
    }
    if (this.child) {
      this.child.kill();
      this.clearChild();
    }
  }

  /**
   * Undo `stop()` for a teardown that turned out not to happen — an install-quit
   * that was prepared and then aborted (see AutoUpdaterHooks). `stop()` latches
   * `stopped` so a dying app cannot respawn the broker, and `start()` refuses to
   * run while that latch is set; an aborted teardown has to clear it or MCP
   * stays down for the rest of the session with nothing saying so.
   */
  resume(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.start();
  }
}
