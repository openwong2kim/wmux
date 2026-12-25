import * as path from 'path';
import { app, dialog } from 'electron';
import { markBoot } from '../util/bootTrace';
import { daemonStageRootIn, isSquirrelInstall, stageDaemonRuntime, stagedDaemonExePath, stagedDaemonScripts } from './daemonRuntimeStage';
import { getWmuxDir } from '../../daemon/config';
import {
  classifyTasklistOutput,
  classifyKillOutcome,
  checkProcessLiveness,
  tryEscalatedReping,
  parseBootMarker,
  BOOT_WAIT_POLL_MS,
  waitOutRecoveringDaemon,
  recoverFromBlockedProbe,
  nextPollDelayMs,
  DAEMON_READY_HARD_CEILING_MS,
  pollDaemonReady,
  isDaemonPipeGone,
  ensureDaemon as ensureDaemonCore,
  killDaemonByPidFileOutcome as killDaemonByPidFileOutcomeCore,
  describeDaemonKillOutcome,
  killVerifiedDaemonPid as killVerifiedDaemonPidCore,
  type DaemonKillOutcome,
  type DaemonInfo,
  type DaemonLauncherDeps,
  type ProcessLiveness,
  type DaemonPingResult,
  type RecoveringWaitOutcome,
  type RecoveringWaitDeps,
  type DaemonReadinessPollOptions,
  nextDaemonInPlace as nextDaemonInPlaceCore,
  waitForDaemonInPlace,
} from '../../shared/daemon/daemonLauncherCore';

// Re-exported so existing importers (main/index.ts, the launcher.*.test.ts
// suite) keep resolving everything from '../launcher' — the extraction for
// #1001 (headless `wmux daemon`) moved the shared spawn/readiness chain to
// src/shared/daemon/daemonLauncherCore.ts, which has zero import of
// `electron`, so src/cli/commands/daemon.ts can consume it directly without
// pulling in a runtime that doesn't exist outside the app. Only the two
// genuinely Electron-specific pieces stay here: the script-path resolution
// (below, using app.getAppPath()/process.resourcesPath) and the stale-PID
// recovery dialog.
export {
  classifyTasklistOutput,
  classifyKillOutcome,
  checkProcessLiveness,
  tryEscalatedReping,
  parseBootMarker,
  BOOT_WAIT_POLL_MS,
  waitOutRecoveringDaemon,
  recoverFromBlockedProbe,
  nextPollDelayMs,
  DAEMON_READY_HARD_CEILING_MS,
  pollDaemonReady,
  isDaemonPipeGone,
  describeDaemonKillOutcome,
};
export type {
  DaemonInfo,
  DaemonKillOutcome,
  ProcessLiveness,
  DaemonPingResult,
  RecoveringWaitOutcome,
  RecoveringWaitDeps,
  DaemonReadinessPollOptions,
};

/**
 * Ask the user whether to recover from an unverified-live daemon PID.
 * Returns `true` if the user accepts the stale-cleanup + spawn path,
 * `false` if they cancel (we re-throw).
 *
 * This dialog is ASYNCHRONOUS on purpose. It used to call
 * `dialog.showMessageBoxSync`, which blocks the entire Electron main-process
 * event loop for as long as the dialog stays open — freezing the pipe server,
 * the PTY relay, and all IPC. At fleet scale (many concurrent sessions) a
 * modal nobody has clicked yet reads as "the whole app just died". The async
 * `dialog.showMessageBox` keeps the main process live while the user decides,
 * so panes keep streaming behind the dialog.
 *
 * Dialog is suppressed (and the function resolves `false`) when:
 *  - `WMUX_NO_DIALOG=1` is set in the environment (test / headless runs)
 *  - the Electron `app` module is unavailable or not ready yet
 *
 * In those cases the caller falls back to the legacy throw so the
 * automation path is preserved exactly. `wmux daemon` (the CLI verb, #1001)
 * takes the same "refuse" branch unconditionally via its own deps — see
 * src/cli/commands/daemon.ts — rather than relying on this env var, since it
 * never has a window to put a dialog in regardless of how it's invoked.
 */
async function askUserToRecoverFromStalePid(opts: {
  reason: string;
  pid: number;
  pidFile: string;
}): Promise<boolean> {
  if (process.env.WMUX_NO_DIALOG === '1') return false;
  // `app` may be undefined when launcher is exercised by unit tests
  // (vitest doesn't import the full Electron runtime).
  if (!app || typeof app.isReady !== 'function' || !app.isReady()) return false;

  const detail = [
    `wmux thinks a previous daemon at PID ${opts.pid} may still be alive,`,
    `but the OS will not confirm what process owns that PID.`,
    '',
    `Reason: ${opts.reason}`,
    '',
    'You can either:',
    `  • Let wmux clean up ${opts.pidFile} and start a fresh daemon.`,
    '  • Cancel — investigate manually first. To force-kill, run in an',
    `    elevated PowerShell:  taskkill /F /PID ${opts.pid}`,
  ].join('\n');

  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: 'wmux daemon recovery',
    message: 'Could not verify the existing daemon process.',
    detail,
    buttons: ['Clean up and start fresh', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  return response === 0;
}

/**
 * Where the Windows packaged app copies its daemon runtime; null elsewhere.
 * Not beside the install: Squirrel kills every process whose path merely
 * starts with %LOCALAPPDATA%\wmux, so %LOCALAPPDATA%\wmux-<anything> dies too.
 */
function daemonStageRoot(): string | null {
  if (process.platform !== 'win32' || !app.isPackaged) return null;
  return daemonStageRootIn(getWmuxDir());
}

/** The staged wmux.exe this build's daemon runs from; null where there is no copy. */
export function stagedDaemonExe(): string | null {
  const stageRoot = daemonStageRoot();
  const appDir = path.dirname(process.execPath);
  if (!stageRoot || !isSquirrelInstall(appDir)) return null;
  return stagedDaemonExePath({ appDir, exeName: path.basename(process.execPath), stageRoot, version: app.getVersion() });
}

/**
 * Candidate paths for the daemon entry script — production (extraResource),
 * production fallback (old layout), development (esbuild bundle),
 * development fallback (tsc output). Unchanged from the pre-#1001 launcher;
 * only relocated behind the `DaemonLauncherDeps` seam so the CLI can supply
 * its own resolution (src/cli/commands/daemon.ts) without touching Electron.
 */
function resolveDaemonScriptCandidates(): string[] {
  // In dev: app.getAppPath() = project root → dist/daemon/daemon/index.js
  // In production: extraResource → process.resourcesPath/daemon/daemon/index.js
  const projectRoot = app.getAppPath();
  const resourcesRoot = process.resourcesPath;
  console.log(`[launcher] projectRoot = ${projectRoot}, resourcesPath = ${resourcesRoot}`);
  const stageRoot = daemonStageRoot();
  return [
    // Production (extraResource) — esbuild bundle
    path.join(resourcesRoot, 'daemon-bundle', 'index.js'),
    // Production fallback (old layout)
    path.join(resourcesRoot, 'daemon', 'daemon', 'index.js'),
    path.join(resourcesRoot, 'daemon', 'index.js'),
    // Development — esbuild bundle
    path.join(projectRoot, 'dist', 'daemon-bundle', 'index.js'),
    // Development fallback (tsc output)
    path.join(projectRoot, 'dist', 'daemon', 'daemon', 'index.js'),
    path.join(projectRoot, 'dist', 'daemon', 'index.js'),
    // Last, so a failed copy falls back to the install, not an older build:
    // copies stageDaemonRuntime made, listed so the kill gate knows their daemons.
    ...(stageRoot ? stagedDaemonScripts(stageRoot) : []),
  ];
}

/**
 * #1025/#1028 — the kill gate identifies a PID by comparing its argv entry
 * script against the exact daemon scripts this host would spawn, so both
 * kill entry points hand the resolver's answer down. #1027 called the
 * resolver OUTSIDE the core's try/catch, so a throwing app.getAppPath()
 * would have crashed a path documented as "never throws"; here a resolver
 * failure degrades to the exact-shape fallback (no candidates) instead.
 */
function safeScriptCandidates(): string[] {
  try { return resolveDaemonScriptCandidates(); } catch { return []; }
}

/**
 * The full-shutdown pid-file backstop. Returns the outcome rather than a
 * boolean so before-quit can log a refused, still-running daemon differently
 * from one that is already gone (`describeDaemonKillOutcome`).
 */
export function killDaemonByPidFile(): DaemonKillOutcome {
  return killDaemonByPidFileOutcomeCore(safeScriptCandidates());
}

export function killVerifiedDaemonPid(
  pid: number,
  opts: { definitiveOnly: boolean },
): boolean {
  return killVerifiedDaemonPidCore(pid, { ...opts, scriptCandidates: safeScriptCandidates() });
}

const electronDeps: DaemonLauncherDeps = {
  resolveDaemonScriptCandidates,
  resolveSpawnedByVersion: () => app.getVersion(),
  appSpawned: true,
  askUserToRecoverFromStalePid,
  isElectronHost: () => true,
  // macOS: run the daemon as a launchd job so quitting the app (which
  // LaunchServices treats as ending its subordinate processes) keeps it alive.
  launchViaLaunchdOnDarwin: true,
  markBoot,
  stageDaemonRuntime: async () => {
    const stageRoot = daemonStageRoot();
    const appDir = path.dirname(process.execPath);
    // The copy is only needed where Squirrel's Setup.exe would kill a daemon under the install root.
    if (!stageRoot || !isSquirrelInstall(appDir)) return null;
    return stageDaemonRuntime({
      appDir,
      exeName: path.basename(process.execPath),
      stageRoot,
      version: app.getVersion(),
      warn: (msg) => console.warn(msg),
      log: (msg) => console.log(msg),
    });
  },
};

/**
 * Before a running daemon hands its panes over: makes the copy the next one
 * runs from, which takes seconds to minutes and would otherwise fall in the
 * time the panes wait for it. False when it cannot be made.
 */
export async function prepareNextDaemon(): Promise<boolean> {
  if (!daemonStageRoot() || !isSquirrelInstall(path.dirname(process.execPath))) return true;
  return (await electronDeps.stageDaemonRuntime!()) !== null;
}

/**
 * `ensureDaemon()` — same zero-argument signature every existing caller
 * (main/index.ts, DaemonRespawnController) already uses, now delegating to
 * the shared, Electron-free implementation bound with the real app's deps.
 */
export async function ensureDaemon(): Promise<DaemonInfo> {
  return ensureDaemonCore(electronDeps);
}

/** The daemon a running one can turn into on macOS and Linux (`daemon.handOver`); null on Windows, where a new process takes over. */
export function nextDaemonInPlace(): ReturnType<typeof nextDaemonInPlaceCore> {
  return process.platform === 'win32' ? null : nextDaemonInPlaceCore(electronDeps);
}

/** Waits for the daemon `pid` to answer as this app's, or to be gone. */
export function waitForThisAppsDaemon(pid: number): Promise<boolean> {
  return waitForDaemonInPlace(pid, app.getVersion());
}
