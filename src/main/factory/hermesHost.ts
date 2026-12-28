// ─── The Hermes engine host — one per app run ──────────────────────────────
//
// Holds what every Hermes bot shares (hermesEngine.ts has the reasons):
// wmux's Hermes home R, the gateway PIDs wmux saw start in this run, and the
// live Hermes adapters. It answers readiness (FACTORY_HERMES_READINESS),
// builds each adapter's policy (AcpBrainAdapter `hermes`), and on app quit
// lets every adapter's turn settle, then stops R's gateway.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { BotBinding } from '../../shared/bot';
import { HERMES_MCP_FIX_COMMAND, hermesVersionStatus, type HermesReadiness } from '../../shared/hermesEngine';
import type { AcpBrainAdapter, AcpHermesPolicy } from '../deck/AcpBrainAdapter';
import { waitForCommanderTokenUse } from '../deck/commanderTrust';
import { getApprovalService } from './approvals';
import { getWmuxDir } from '../../daemon/config';
import {
  HERMES_OPTIONAL_RETRY_MS,
  hermesHasModel,
  hermesConfigGet,
  hermesGate,
  hermesHomeLine,
  hermesNotReadyMessage,
  hermesReadiness,
  hermesRoot,
  hermesPrepared,
  hermesSetupLine,
  hermesToolAllowed,
  isHermesGatewayOf,
  HermesPreparer,
  defaultHermesHome,
  liveGatewayOf,
  mayBeGateway,
  managedHermesEnv,
  probeHermesMcp,
  processInfo,
  realPath,
  hermesGatewayStateUnreadable,
  oldHermesCopies,
  readHermesGatewayState,
  resolveHermesExecutable,
  runHermes,
  seedHermesHome,
  type HermesGate,
  type HermesGatewayState,
  type HermesProbeResult,
  type HermesRun,
  type ProcessInfo,
} from './hermesEngine';
import { readHermesInstall, type HermesInstall, type HermesInstallRead } from './hermesInstall';
import { markHermesWebUse } from './webApart';

/** How long the owner has to answer a Hermes permission card (Hermes's own
 *  approvals.timeout, 300 s, is the backstop behind it). */
export const HERMES_PERMISSION_TIMEOUT_MS = 240_000;
/** How long a new session's MCP child may take to call main. */
const MCP_READY_MS = 15_000;
/** How long a readiness answer serves the profile's polling. A spawn always
 *  checks afresh. */
const READINESS_CACHE_MS = 15_000;
/** App quit (bounded by index.ts HERMES_SHUTDOWN_TIMEOUT_MS): how long the
 *  turns get to settle, then how long Hermes's own gateway stop gets before
 *  the gateway's PID is signalled. */
const QUIT_SETTLE_MS = 4_000;
/** The next look when the optional packages are due but Hermes is in use. */
const OPTIONAL_RETRY_BUSY_MS = 60_000;
/** The next look when an install is due and a bot is in a turn. */
const INSTALL_DUE_MS = 5_000;
/** How often old copies of the packages are looked for. */
const OLD_COPIES_MS = 60 * 60_000;
const QUIT_STOP_MS = 2_500;
/** Checks after which a gateway PID that cannot be read or ended holds bots off no more. */
const UNKNOWN_GATEWAY_TRIES = 3;
/** How long a gateway may take to exit before it is ended the hard way, as
 *  Hermes itself waits (hermes_cli/gateway.py _ORPHAN_EXIT_GRACE_SECONDS). */
const GATEWAY_EXIT_MS = 30_000;

export interface HermesHostDeps {
  wmuxDir: () => string;
  resolveExe?: () => string | null;
  /** The install behind an executable (default readHermesInstall). */
  readInstall?: (exe: string) => HermesInstallRead;
  run?: HermesRun;
  probe?: (exe: string, env: Record<string, string>) => Promise<HermesProbeResult>;
  /** Signal a PID (default process.kill; Windows: taskkill /T /F). */
  /** `hard`: it survived the first one. */
  kill?: (pid: number, hard: boolean) => void;
  pidAlive?: (pid: number) => boolean;
  /** The live process behind a PID (default: the OS's command line). */
  processInfo?: ProcessInfo;
  /** The OS the PID check reads as (default process.platform). */
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function defaultKill(pid: number, hard: boolean): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
    return;
  }
  process.kill(pid, hard ? 'SIGKILL' : 'SIGTERM');
}

export class HermesHost {
  /** Gateway PIDs of R that wmux saw start after its own spawn, this run, and when. */
  private readonly owned = new Map<number, number>();
  private readonly adapters = new Set<AcpBrainAdapter>();
  private readonly run: HermesRun;
  private readonly preparer: HermesPreparer;
  private readonly log: (line: string) => void;
  private readonly pidAlive: (pid: number) => boolean;
  private stopping: Promise<void> | null = null;
  private cached: { at: number; value: HermesReadiness } | null = null;
  private inFlight: Promise<HermesReadiness> | null = null;
  private optionalRetry: NodeJS.Timeout | undefined;
  /** Adapters disposed while their agent was still exiting. */
  private readonly gone = new Set<AcpBrainAdapter>();
  /** The gateway asked to stop, until its process has exited: its state then
   *  (the file may go first), when, whether it was signalled, and how many
   *  checks could not tell or end it. */
  private leaving: { state: HermesGatewayState; since: number; signalled: boolean; unknown: number } | null = null;
  /** The PID a stop gave up on: gateway_state.json still names it, and it is
   *  not asked again. */
  private givenUp: number | null = null;
  private dueTimer: NodeJS.Timeout | undefined;
  /** The last removeOldCopies: when, and how many installs there were then. */
  private swept = { at: 0, built: 0 };

  constructor(private readonly deps: HermesHostDeps) {
    // Every Hermes process in R starts here (the probe and the bots' agents
    // only after readiness): none before config.yaml is seeded.
    const run = deps.run ?? runHermes;
    this.run = async (exe, args, opts) => {
      const unseeded = seedHermesHome(opts.env.HERMES_HOME);
      return unseeded ? { code: 1, stdout: '', stderr: unseeded } : run(exe, args, opts);
    };
    this.preparer = new HermesPreparer(this.run, {
      // An agent that waits for a message would start its next turn without a
      // check: let go, it comes back through one, on the same session.
      onStart: () => {
        for (const a of this.adapters) if (a.agentLive()) a.releaseAgent();
      },
      onOptionalFailed: (detail) => {
        this.log(`[hermes] the optional packages could not be added (${detail}); bots run without them, tried again later`);
        this.retryOptionalIn(HERMES_OPTIONAL_RETRY_MS);
      },
    });
    this.log = deps.log ?? ((l) => console.log(l));
    this.pidAlive = deps.pidAlive ?? defaultPidAlive;
  }

  root(): string {
    return hermesRoot(this.deps.wmuxDir());
  }

  env(): Record<string, string> {
    return managedHermesEnv(this.root());
  }

  exe(): string | null {
    const exe = (this.deps.resolveExe ?? (() => resolveHermesExecutable()))();
    return exe && realPath(exe);
  }

  /** Whether R's Hermes may be run at all: the install is one wmux supports
   *  and R's copy of its dependencies is built (started here when not). */
  private gate(): HermesGate {
    fs.mkdirSync(this.root(), { recursive: true, mode: 0o700 });
    return hermesGate({ root: this.root(), exe: this.exe(), env: this.env(), preparer: this.preparer, mayInstall: ![...this.adapters].some((a) => a.agentLive() && a.agentBusy()), read: (exe) => this.readInstall(exe) });
  }

  private readInstall(exe: string): HermesInstallRead {
    return (this.deps.readInstall ?? ((e) => readHermesInstall(e, realPath(defaultHermesHome()))))(exe);
  }

  /** A turn of a bot ended. While an install is due its agent is let go and
   *  the install looked at right then: messages that follow each other at once
   *  cannot hold it off. */
  private turnEnded(): void {
    if (!this.dueTimer || this.stopping) return;
    clearTimeout(this.dueTimer);
    this.dueTimer = undefined;
    for (const a of this.adapters) if (a.agentLive() && !a.agentBusy()) a.releaseAgent();
    void this.readiness(true);
  }

  /** An install is due while a bot is in a turn: look again soon, so it runs
   *  between two turns even when no bot asks then. Agents that wait for a
   *  message are let go at every look: their next turn waits for the install,
   *  so turns that overlap cannot hold it off. */
  private checkAgainSoon(): void {
    for (const a of this.adapters) if (a.agentLive() && !a.agentBusy()) a.releaseAgent();
    if (this.dueTimer || this.stopping) return;
    this.dueTimer = setTimeout(() => {
      this.dueTimer = undefined;
      if (!this.stopping) void this.readiness(true);
    }, INSTALL_DUE_MS);
    this.dueTimer.unref?.();
  }

  /** Try the optional packages again in `ms`: every Hermes that starts
   *  meanwhile waits for that install, so not while a bot is in a turn, a check
   *  runs or the owner sets Hermes up. */
  private retryOptionalIn(ms: number): void {
    clearTimeout(this.optionalRetry);
    this.optionalRetry = setTimeout(() => {
      if (this.stopping) return;
      const adapters = [...this.adapters];
      if (this.preparer.busy || this.inFlight || this.cached?.value.reason === 'not-set-up' || adapters.some((a) => a.agentBusy())) {
        this.retryOptionalIn(OPTIONAL_RETRY_BUSY_MS);
        return;
      }
      this.preparer.retryOptional();
      void this.readiness(true);
    }, ms);
    this.optionalRetry.unref?.();
  }

  /** Whether a Hermes bot can run here (writes R's settings when wrong).
   *  `fresh`: never the cached answer (a spawn). */
  async readiness(fresh = false): Promise<HermesReadiness> {
    if (!fresh && this.cached && Date.now() - this.cached.at < READINESS_CACHE_MS) return this.cached.value;
    // One check at a time: a spawn and the profile's poll share it.
    if (!this.inFlight) {
      this.inFlight = this.check().then((value) => {
        // The build ends at any moment; asking again only reads files.
        this.cached = value.reason === 'preparing' || value.reason === 'updating' ? null : { at: Date.now(), value };
        return value;
      }).finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async check(): Promise<HermesReadiness> {
    let gate: HermesGate;
    try {
      gate = this.gate();
    } catch (err) {
      return { ready: false, reason: 'unknown', message: `Hermes could not be checked (${String(err).slice(0, 200)}).` };
    }
    const exe = this.exe();
    if (!gate.ok && gate.waiting) this.checkAgainSoon();
    if (!gate.ok || !exe) return gate.ok ? { ready: false, reason: 'not-installed' } : gate.readiness;
    const unreadable = this.stateRefusal(gate.install.version);
    if (unreadable) return unreadable;
    const gateway = await this.ensureOwnGateway(gate.install.commit);
    if (gateway !== 'ok') {
      return { ready: false, reason: 'updating', version: gate.install.version, message: gateway === 'in-turn' ? 'Another Hermes bot is finishing its turn on the release before the update.' : "The gateway wmux's Hermes ran before has not stopped yet." };
    }
    this.removeOldCopies(gate.install);
    const readiness = await hermesReadiness({
      root: this.root(),
      exe,
      version: gate.install.version,
      run: this.run,
      env: this.env(),
      ...(this.deps.platform ? { platform: this.deps.platform } : {}),
      probe: this.deps.probe ?? ((exe, env) => probeHermesMcp(exe, env, { onSessionStarted: () => this.markOwned() })),
      stamp: (file) => {
        try {
          return String(fs.statSync(file).mtimeMs);
        } catch {
          return '';
        }
      },
    });
    return gate.optional ? { ...readiness, optional: gate.optional } : readiness;
  }

  /** Remove the copies of Hermes's dependencies nothing in R uses any more,
   *  after an install and once an hour: only while no bot's agent (one that was
   *  let go counts until it has exited) and no gateway runs. A failure is
   *  logged and changes nothing else. */
  private removeOldCopies(install: HermesInstall): void {
    if (this.preparer.busy || (this.swept.built === this.preparer.built.size && Date.now() - this.swept.at < OLD_COPIES_MS)) return;
    for (const a of this.gone) if (!a.agentLeaving()) this.gone.delete(a);
    if (this.gone.size > 0 || [...this.adapters].some((a) => a.agentLive() || a.agentLeaving())) return;
    const state = readHermesGatewayState(this.root());
    if (state && this.pidAlive(state.pid)) return;
    this.swept = { at: Date.now(), built: this.preparer.built.size };
    for (const dir of oldHermesCopies(this.root(), install, this.preparer.built)) {
      void fs.promises.rm(dir, { recursive: true, force: true }).then(
        () => this.log(`[hermes] removed an old copy of Hermes's packages: ${dir}`),
        (err: unknown) => this.log(`[hermes] could not remove an old copy of Hermes's packages (${dir}): ${String(err)}`),
      );
    }
  }

  /** A gateway state file that is there but cannot be read: nothing says what
   *  runs in R. */
  private stateRefusal(version?: string): HermesReadiness | null {
    if (!hermesGatewayStateUnreadable(this.root())) return null;
    return { ready: false, reason: 'unknown', ...(version ? { version } : {}), message: `wmux could not read ${path.join(this.root(), 'gateway_state.json')}. Quit wmux, delete that file and start wmux again.` };
  }

  /** Why the setup tab may not open yet (the version is not supported, or R
   *  is being prepared), or null. */
  setupBlocked(): string | null {
    const gate = this.gate();
    return gate.ok || gate.readiness.reason === 'not-installed' ? null : gate.readiness.message ?? 'Hermes is not ready.';
  }

  /** The setup tab's line for `shell`, or null (no hermes, or a path that
   *  cannot be typed there). */
  setupLine(platform: NodeJS.Platform, shell: string | undefined): string | null {
    const exe = this.exe();
    if (!exe) return null;
    if (seedHermesHome(this.root())) return null;
    return hermesSetupLine(platform, shell, exe, this.env());
  }

  /** Whether R has a model (the setup landed). */
  async hasModel(): Promise<boolean> {
    const exe = this.exe();
    if (!exe) return false;
    try {
      if (!this.gate().ok) return false;
      return hermesHasModel(await hermesConfigGet(this.run, exe, this.env(), 'model'));
    } catch {
      return false;
    }
  }

  // ── the gateway ──

  /** Record R's running gateway as wmux's (it started after wmux's spawn). */
  markOwned(): void {
    const state = readHermesGatewayState(this.root());
    if (state && this.pidAlive(state.pid) && isHermesGatewayOf(this.root(), state) && !this.owned.has(state.pid)) this.owned.set(state.pid, Date.now());
  }

  /** Before a Hermes process attaches: a running gateway of R that wmux did
   *  not see start this run, or that a viewer did not auto-start
   *  (`--idle-exit`), is stopped, so the next one starts with wmux's
   *  environment. Not while a bot's agent is attached: that gateway was
   *  started by wmux's own viewer, and a stop would end its turn. When it
   *  still runs another release than `commit` (an update), the attached agents
   *  are let go once none is in a turn. `in-turn` while one is, `stopping`
   *  while the stopped one may still run. */
  async ensureOwnGateway(commit?: string): Promise<'ok' | 'in-turn' | 'stopping'> {
    // One asked to stop before, also when its state file has gone already.
    if (this.leaving && this.pidAlive(this.leaving.state.pid) && !(await this.stopGateway())) return 'stopping';
    if (this.givenUp !== null && !this.pidAlive(this.givenUp)) this.givenUp = null;
    const state = readHermesGatewayState(this.root());
    if (!state || !this.pidAlive(state.pid) || state.pid === this.givenUp) return 'ok';
    // One still running the release before an update is replaced too.
    const old = commit !== undefined && state.codeSha !== undefined && state.codeSha !== commit;
    // So is one started before the optional packages were added, which it
    // does not see (they are added while no agent is attached).
    const partial = (this.owned.get(state.pid) ?? Infinity) < this.preparer.optionalAt;
    const live = [...this.adapters].filter((a) => a.agentLive());
    if (live.length > 0) {
      if (!old) {
        this.markOwned();
        return 'ok';
      }
      if (live.some((a) => a.agentBusy())) return 'in-turn';
      for (const a of live) a.releaseAgent();
    }
    if (!old && !partial && this.owned.has(state.pid) && state.argv.includes('--idle-exit')) return 'ok';
    this.log(`[hermes] restarting a gateway of wmux's Hermes home that ${old ? 'runs another Hermes release' : partial ? 'started before all packages were there' : 'wmux did not start'} (pid ${state.pid})`);
    return (await this.stopGateway()) ? 'ok' : 'stopping';
  }

  /** Whether Hermes's own stop may run: the owner may have updated Hermes
   *  while a bot was live, and any Hermes command then first installs that
   *  release's dependencies. Files only, never a build. */
  private stopCommandFits(exe: string): boolean {
    const r = this.readInstall(exe);
    // It would wait for a running install too.
    return r.ok && !this.preparer.busy && hermesVersionStatus(r.install.version) === 'ok' && hermesPrepared(realPath(this.root()), r.install);
  }

  /** Stop R's gateway: Hermes's own stop (which interrupts live sessions,
   *  `--yes`), then a signal to its PID once it is told to be R's. Each is
   *  sent once; a later call for the same PID waits on. One that outlasts
   *  GATEWAY_EXIT_MS from the signal is ended the hard way, never at
   *  `quit`: until then it may be writing state.db, which every bot of R
   *  shares. False while it may still run, a few times at most when it cannot
   *  be told what runs there. */
  async stopGateway(stopMs = 15_000, quit = false): Promise<boolean> {
    const root = this.root();
    if (this.leaving && !this.pidAlive(this.leaving.state.pid)) this.leaving = null;
    // Held here: another stop may clear `leaving` while this one waits.
    let going = this.leaving;
    if (!going) {
      const state = readHermesGatewayState(root);
      if (!state || !this.pidAlive(state.pid) || state.pid === this.givenUp) return true;
      going = this.leaving = { state, since: Date.now(), signalled: false, unknown: 0 };
      const exe = this.exe();
      if (exe && this.stopCommandFits(exe)) await this.run(exe, ['gateway', 'stop', '--yes'], { env: this.env(), timeoutMs: stopMs });
    }
    const asked = going;
    const { pid } = asked.state;
    // Whatever comes of it, the next check asks again.
    this.owned.delete(pid);
    const gone = async (): Promise<boolean> => {
      for (let i = 0; i < Math.ceil(stopMs / 3 / 250) && this.pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 250));
      if (this.pidAlive(pid)) return false;
      if (this.leaving === asked) this.leaving = null;
      return true;
    };
    if (await gone()) return true;
    // The PID may be another program's by now: it is signalled only while
    // the live process is still the gateway that was asked to stop.
    const live = await (this.deps.processInfo ?? processInfo)(pid);
    if (isHermesGatewayOf(root, going.state) && liveGatewayOf(root, live, going.state, undefined, this.deps.platform)) {
      const hard = going.signalled;
      if (hard && (quit || Date.now() - going.since < GATEWAY_EXIT_MS)) return false;
      this.log(`[hermes] gateway ${pid} did not stop; ${hard ? 'ending' : 'signalling'} it`);
      if (!hard) going.since = Date.now();
      going.signalled = true;
      try {
        (this.deps.kill ?? defaultKill)(pid, hard);
      } catch (err) {
        this.log(`[hermes] could not signal gateway ${pid}: ${String(err)}`);
      }
      if (await gone()) return true;
      if (!hard) return false;
    } else if (!mayBeGateway(live, going.state, this.deps.platform)) {
      going.unknown = UNKNOWN_GATEWAY_TRIES;
    }
    going.unknown += 1;
    if (going.unknown < UNKNOWN_GATEWAY_TRIES) return false;
    this.log(`[hermes] pid ${pid} in gateway_state.json is not a Hermes gateway of wmux's home that can be stopped; going on without it`);
    this.givenUp = pid;
    if (this.leaving === asked) this.leaving = null;
    return true;
  }

  /** Stop the gateway R runs now, also when another one is still exiting:
   *  stopGateway goes on with that one first. */
  private async stopCurrentGateway(stopMs?: number, quit?: boolean): Promise<void> {
    const old = this.leaving;
    await this.stopGateway(stopMs, quit);
    const now = old && readHermesGatewayState(this.root());
    if (!now || now.pid === old.state.pid || !this.pidAlive(now.pid)) return;
    if (this.leaving === old) this.leaving = null;
    await this.stopGateway(stopMs, quit);
    if (!this.leaving && this.pidAlive(old.state.pid)) this.leaving = old;
  }

  // ── adapters ──

  /** The policy of one Hermes bot's adapter. */
  policyFor(binding: BotBinding): AcpHermesPolicy {
    return {
      prepare: async () => {
        const r = await this.readiness(true);
        if (!r.ready) return { ok: false, message: hermesNotReadyMessage(r) };
        const exe = this.exe();
        if (!exe) return { ok: false, message: hermesNotReadyMessage({ ready: false, reason: 'not-installed', message: 'Hermes is not installed (no hermes executable found).' }) };
        return { ok: true, env: this.env(), exe };
      },
      sessionStarted: () => {
        this.markOwned();
        const unreadable = this.stateRefusal();
        if (unreadable) return hermesNotReadyMessage(unreadable);
        const state = readHermesGatewayState(this.root());
        const platforms = state ? Object.keys(state.platforms) : [];
        return platforms.length > 0
          ? hermesNotReadyMessage({ ready: false, reason: 'config-mismatch', message: `its gateway runs messaging platforms (${platforms.slice(0, 3).join(', ')}).` })
          : null;
      },
      askOwner: async (req, signal) => {
        const approvals = getApprovalService();
        if (!approvals) return false;
        return approvals.askNativeTool(binding, req, { timeoutMs: HERMES_PERMISSION_TIMEOUT_MS, signal });
      },
      toolAllowed: hermesToolAllowed,
      toolStarted: (name) => markHermesWebUse(binding.botId, name),
      mcpFix: hermesHomeLine(this.deps.platform ?? process.platform, this.env(), HERMES_MCP_FIX_COMMAND) ?? HERMES_MCP_FIX_COMMAND,
      mcpReady: (token, since) => waitForCommanderTokenUse(token, since, MCP_READY_MS),
      unsettled: () => {
        // Every Hermes bot shares the gateway: say whose turns the stop ends.
        const cut = [...this.adapters].filter((a) => a.agentLive()).map((a) => a.botId() ?? 'commander');
        this.log(`[hermes] stopping the gateway for ${binding.botId}'s unsettled turn; live Hermes bots: ${cut.join(', ') || 'none'}`);
        return this.stopCurrentGateway();
      },
      turnEnded: () => this.turnEnded(),
      disposed: (adapter) => {
        this.adapters.delete(adapter);
        if (adapter.agentLeaving()) this.gone.add(adapter);
      },
    };
  }

  register(adapter: AcpBrainAdapter): void {
    this.adapters.add(adapter);
  }

  /** App quit: every Hermes turn is cancelled and gets QUIT_SETTLE_MS to
   *  settle, then R's gateway is stopped when wmux started it (Hermes's stop
   *  interrupts a turn still running). */
  shutdown(): Promise<void> {
    if (!this.stopping) {
      clearTimeout(this.optionalRetry);
      clearTimeout(this.dueTimer);
      this.stopping = (async () => {
        await Promise.race([
          Promise.allSettled([...this.adapters].map((a) => a.shutdown())),
          new Promise((r) => setTimeout(r, QUIT_SETTLE_MS)),
        ]);
        const state = readHermesGatewayState(this.root());
        if (state && this.owned.has(state.pid) && this.pidAlive(state.pid)) await this.stopCurrentGateway(QUIT_STOP_MS, true);
      })();
    }
    return this.stopping;
  }
}

let host: HermesHost | null = null;

export function setHermesHost(h: HermesHost | null): void {
  host = h;
}

/** The app's host (made on first use over wmux's data dir). */
export function getHermesHost(): HermesHost {
  host ??= new HermesHost({ wmuxDir: getWmuxDir });
  return host;
}
