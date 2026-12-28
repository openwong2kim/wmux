// Electron wiring for computer use: the one place that knows which native
// helper this OS runs and where the build put it.

import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, BrowserWindow, globalShortcut, ipcMain, shell } from 'electron';
import { platformChoice } from '../../shared/platform';
import { IPC, getWmuxHomeDir } from '../../shared/constants';
import {
  BRING_TO_FRONT_VALUES,
  isBringToFront,
  readComputerUseAllowOtherWmux,
  readComputerUseAskPerApp,
  readComputerUseBringToFront,
  readComputerUseEnabled,
  readComputerUseOverlay,
  type ComputerUseSettingsPayload,
} from '../../shared/computer/config';
import { ComputerError } from '../../shared/computer/errors';
import type { AgentMarkerEntry } from '../../shared/computer/agentMarker';
import { paneLabelShapeError } from '../../shared/paneLabelRules';
import { metadataStore } from '../metadata/MetadataStore';
import { getWorkspaceMirror } from '../workspace/WorkspaceMirror';
import { AgentMarkers } from './agentMarkers';
import { helperStatus as rawHelperStatus, writeComputerUseSettings, type ComputerHelperStatus, type ComputerUseSettingsPatch } from './settings';
import { readAppBundleId } from './appBundleId';
import { isPermissionOp, requestHelperPermissions, resetHelperPermissions, revealHelper } from './permissions';
import { ComputerService, computerUseShutDown, markComputerUseShutDown, type ConsentRequester, type DesktopDeps, type HelperLike } from './ComputerService';
import { HelperProcess } from './HelperProcess';
import { RunnerProcess } from './RunnerProcess';
import { clearDesktopSnapshots, endDesktopRunner, prepareDesktopHome } from './desktopHome';
import { StopKey } from './stopKey';
import { createHelperVerifier, createWindowsPinCheck } from './verifyHelper';
import { WINDOWS_HELPER_PIN, effectiveHelperStatus, helperUnsignedNotice } from './helperPin';
import { isSelfElevated } from './selfElevation';
import { helperAppBundlePath, permissionMissingHelp, resolveHelperPathFor, type HelperSpec } from './helperPath';

// The macOS helper is a separately signed .app so TCC grants attach to it and
// survive wmux updates; main execs its binary directly so the helper, not
// wmux, is the responsible process TCC sees.
const HELPER_SPEC = platformChoice<HelperSpec | null>({
  win: { dir: 'computer-use-windows', exe: 'wmux-computer-use.exe' },
  mac: { dir: 'computer-use-macos', exe: 'wmux Computer Use.app/Contents/MacOS/wmux-computer-use' },
  default: null,
});

/**
 * Packaged builds run only the helper they ship (an extraResource); dev builds
 * look in the helper project's publish output and may point
 * WMUX_COMPUTER_HELPER at a locally built helper (helperPath.ts).
 */
export function resolveHelperPath(): string | null {
  return resolveHelperPathFor({
    spec: HELPER_SPEC,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    env: process.env,
  });
}

/**
 * The stop key. Global because the person is, by definition, looking at some
 * other app while an agent drives it. Held only while computer use is on and
 * this build has its helper (stopKey.ts): taken on the first call or when Settings shows the switch on,
 * given back when the switch goes off and on quit, so installs that never use
 * computer use never claim the chord. While it cannot be held, input is
 * refused.
 */
export function stopKeyAcceleratorFor(platform: NodeJS.Platform): string {
  // Not Cmd on macOS: Cmd+Option+Shift+Esc held down force-quits the frontmost
  // app, so a person pressing it in a panic would kill the document the agent
  // was editing.
  return platform === 'darwin' ? 'Control+Alt+Shift+Escape' : 'CommandOrControl+Alt+Shift+Escape';
}

export const COMPUTER_ABORT_ACCELERATOR = stopKeyAcceleratorFor(process.platform);

const OS_NAME = platformChoice({ win: 'Windows', mac: 'macOS', default: process.platform as string });

/**
 * What an agent is told while this build ships no helper binary. Plain words
 * and no filesystem path: a raw spawn error sent agents hunting for other ways
 * to drive the desktop.
 */
export function helperMissingError(): ComputerError {
  return new ComputerError(
    'helper_unavailable',
    `this wmux build does not include the computer-use helper for ${OS_NAME} yet; it ships in a later release. ` +
      'Tell the user that desktop computer use is not available in this build, and do not try other ways to control the desktop',
  );
}

/**
 * A spawn that fails for want of a runnable binary (deleted or quarantined
 * after the check, or not executable). HelperProcess puts the OS error, path
 * included, into the message; the agent gets helperMissingError instead.
 */
// UNKNOWN: Defender quarantining the exe fails the spawn with
// ERROR_VIRUS_INFECTED (225), which libuv reports as UNKNOWN.
const SPAWN_FAILURE = /\b(ENOENT|EACCES|EPERM|UNKNOWN)\b|could not start the computer-use helper/;

/**
 * The helper as ComputerService sees it. Readiness is re-checked on every
 * request, so a helper that appears later is used and one that disappears
 * stops the running process; spawn failures read as a missing helper.
 */
function lazyHelper(command: string, ready: () => boolean): HelperLike & { reset(): boolean } {
  const appPath = helperAppBundlePath(command);
  let proc: HelperProcess | null = null;
  const reset = () => {
    const had = proc !== null;
    proc?.dispose();
    proc = null;
    return had;
  };
  const helperProcess = () => proc ??= new HelperProcess({
    command,
    verify: verifyHelper,
    configure: () => ({ overlay: readComputerUseOverlay() }),
    log: (m) => console.warn(m),
  });
  /** What an agent is told for a helper error (a spawn failure reads as a missing helper). */
  const agentError = (err: unknown): unknown => {
    if (err instanceof ComputerError && err.code === 'helper_unavailable' && SPAWN_FAILURE.test(err.message)) {
      console.warn(`[computer] ${err.message}`);
      reset();
      return helperMissingError();
    }
    if (err instanceof ComputerError && err.code === 'helper_unavailable' && ELEVATED_EXIT.test(err.message)) {
      reset();
      return elevatedError();
    }
    if (err instanceof ComputerError && err.code === 'permission_missing' && appPath) {
      return new ComputerError('permission_missing', `${err.message.replace(/[.\s]+$/, '')}. ${permissionMissingHelp(appPath)}`);
    }
    return err;
  };
  const checkReady = () => {
    if (!ready()) {
      reset();
      throw notReadyError(command);
    }
  };
  return {
    async request(method, params, beforeSend) {
      checkReady();
      try {
        return await helperProcess().request(method, params, beforeSend);
      } catch (err) {
        throw agentError(err);
      }
    },
    supports: (method) => proc?.supports(method),
    get hello() { return proc?.hello ?? null; },
    // Starts the helper the action needs anyway. A start that fails ends
    // the action here with that error, mapped as for a request, so a helper
    // that cannot start is waited for once, not again by the request.
    defersForeground: async () => {
      checkReady();
      try {
        return await helperProcess().defersForeground();
      } catch (err) {
        throw agentError(err);
      }
    },
    reconfigure: async () => { await proc?.reconfigure(); },
    abort: (reason) => proc?.abort(reason),
    dispose: () => { reset(); },
    reset,
  };
}

/**
 * agent-desktop, nested in the macOS helper bundle and started by the
 * helper's runner mode (RunnerProcess.ts), verified like every helper spawn.
 * Its state lives in a private directory under the wmux data directory.
 */
function desktopDeps(helperPath: string): DesktopDeps | undefined {
  if (process.platform !== 'darwin') return undefined;
  const home = path.join(getWmuxHomeDir(), 'agent-desktop');
  // Snapshots a previous run left: no record of them survives, only the files.
  void clearDesktopSnapshots(home).catch((err: unknown) => console.warn(`[computer] ${String(err)}`));
  let runner: RunnerProcess | null = null;
  const current = () => runner ??= new RunnerProcess({
    command: helperPath,
    verify: verifyHelper,
    prepare: () => prepareDesktopHome(home),
    log: (m) => console.warn(m),
  });
  return {
    run: (argv, timeoutMs, onStarted) => current().run(argv, { home, timeoutMs, onStarted }),
    readRefmap: async (snapshotId) => {
      try {
        return await fs.promises.readFile(path.join(home, 'snapshots', snapshotId, 'refmap.json'), 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw err;
      }
    },
    abort: () => runner?.abort(),
    // The runner goes with its process group, then the saved snapshots.
    dispose: () => {
      const ending = runner;
      runner = null;
      void endDesktopRunner(ending, home).catch((err: unknown) => console.warn(`[computer] ${String(err)}`));
    },
  };
}

/**
 * Packaged builds spawn the helper only after it checks out (verifyHelper.ts):
 * its code signature on macOS, its build-time SHA-256 pin on Windows. One
 * verifier, so its verdict cache is shared.
 */
const verifyHelper = createHelperVerifier({
  platform: process.platform,
  isPackaged: app.isPackaged,
  windowsPin: WINDOWS_HELPER_PIN,
});

/** settings.ts's file check, plus the packaged-Windows gates (helperPin.ts). */
function helperStatus(helperPath: string | null): ComputerHelperStatus {
  return effectiveHelperStatus(rawHelperStatus(helperPath), {
    platform: process.platform,
    isPackaged: app.isPackaged,
    pin: WINDOWS_HELPER_PIN,
    selfElevated: process.platform === 'win32' ? isSelfElevated() : null,
  });
}

/** The spawn's Windows pin check for Settings, with its own verdict cache. */
const windowsPinCheck = createWindowsPinCheck({ windowsPin: WINDOWS_HELPER_PIN });

/**
 * helperStatus, plus the pin check a packaged Windows build runs before every
 * spawn: a helper whose bytes do not match reads `damaged`, not `ready`, so
 * Settings does not offer a switch every call would fail behind. Only a
 * definite mismatch counts: a helper that could not be read or changed while
 * it was hashed (antivirus holding it, an update in progress) keeps its
 * status, so opening Settings never stops agents over a passing state. For
 * Settings only; agent calls keep the cheap synchronous status, and the
 * spawn's own uncached check stays the one that decides.
 */
async function checkedHelperStatus(helperPath: string | null): Promise<ComputerHelperStatus> {
  const status = helperStatus(helperPath);
  if (status !== 'ready' || !helperPath || process.platform !== 'win32' || !app.isPackaged) return status;
  return (await windowsPinCheck(helperPath)) === 'mismatch' ? 'damaged' : status;
}

/** The helper's own refusal to run elevated (native/computer-use-windows, exit 72). */
const ELEVATED_EXIT = /\bexit code 72\b|refusing to run elevated/;

/** Why a helper that is not ready cannot be used, in words an agent can relay. */
function notReadyError(helperPath: string | null): ComputerError {
  return helperStatus(helperPath) === 'elevated' ? elevatedError() : helperMissingError();
}

function elevatedError(): ComputerError {
  return new ComputerError(
    'helper_unavailable',
    'wmux is running as administrator, and computer use refuses to run elevated (it could drive administrator apps). ' +
      'Tell the user to restart wmux without "Run as administrator"; do not try other ways to control the desktop',
  );
}

let stopKey: StopKey | null = null;
let liveService: ComputerService | null = null;

/** Only touched from IPC handlers and RPC calls, i.e. after `ready`. */
function computerStopKey(): StopKey {
  stopKey ??= new StopKey({
    registry: globalShortcut,
    accelerator: COMPUTER_ABORT_ACCELERATOR,
    onPress: () => liveService?.abort(),
    log: (m) => console.warn(m),
  });
  return stopKey;
}

/**
 * The pane's #tag for its agent's marker: `#<label>` when the person named
 * the pane (the name pane-taking tools accept), else the auto tag the
 * renderer mirrors (`#w1-2`), else null.
 */
function paneTagOf(ptyId: string): string | null {
  const mirror = getWorkspaceMirror();
  const paneId = mirror.peekPaneForPty(ptyId)?.paneId;
  if (!paneId) return null;
  const label = metadataStore.get(paneId).metadata.label?.trim();
  if (label && paneLabelShapeError(label) === null) return `#${label}`;
  return mirror.getPaneTag(paneId);
}

/** Every renderer window gets the full list (preload computerUse.onAgentMarkers). */
function broadcastAgentMarkers(entries: AgentMarkerEntry[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    try {
      win.webContents.send(IPC.COMPUTER_AGENT_MARKERS, entries);
    } catch (err) {
      // A frame being torn down can throw; the other windows still get it.
      console.warn('[computer] agent marker push failed:', err);
    }
  }
}

let markers: AgentMarkers | null = null;

/** One for the life of main: an agent keeps its colour across helper restarts and stops. */
function agentMarkers(): AgentMarkers {
  markers ??= new AgentMarkers({ paneTag: paneTagOf, onPaneColour: broadcastAgentMarkers });
  return markers;
}

export function createComputerService(deps: { requestConsent: ConsentRequester }): ComputerService {
  const helperPath = resolveHelperPath();

  // Checked per call, not at boot: most installs never enable computer use.
  const helperReady = () => helperStatus(helperPath) === 'ready';
  const helper = helperPath ? lazyHelper(helperPath, helperReady) : null;
  const key = computerStopKey();

  const service: ComputerService = new ComputerService({
    isEnabled: () => readComputerUseEnabled(),
    askPerApp: () => readComputerUseAskPerApp(),
    bringToFront: () => readComputerUseBringToFront(),
    readBundleId: (appPath) => readAppBundleId(appPath),
    createHelper: helper && (() => helper),
    requestConsent: deps.requestConsent,
    // No helper, no chord. Every call arms the key before it reaches the
    // helper, so refusing here keeps the chord free and gives the agent the
    // plain answer instead of stop_key_unavailable. If the helper vanished
    // while in use, stop its work before the key goes: input must never run
    // without a held stop key.
    stopKey: {
      arm: () => {
        if (!helperReady()) {
          if (key.status() === 'held' || helper?.reset()) service.abort();
          key.release();
          throw notReadyError(helperPath);
        }
        return key.arm();
      },
      release: () => key.release(),
    },
    blockContext: () => ({
      selfPids: new Set(app.getAppMetrics().map((m) => m.pid).concat(process.pid)),
      selfExePath: process.execPath.toLowerCase(),
      allowOtherWmux: readComputerUseAllowOtherWmux(),
    }),
    markers: agentMarkers(),
    ...(helperPath && { desktop: desktopDeps(helperPath) }),
  });
  // Built during quit (the first computer.* call of this run landed after
  // disposeComputerUse): born disposed, so it refuses every call before it
  // arms the stop key or starts a helper.
  if (computerUseShutDown()) {
    service.dispose();
    return service;
  }
  liveService = service;
  return service;
}

/**
 * App quit: stop the helper (a helper stuck in a native call would otherwise
 * outlive wmux), take down open consent prompts, and give the chord back.
 */
export function disposeComputerUse(service: ComputerService | null): void {
  try {
    service?.dispose();
  } finally {
    markComputerUseShutDown();
    stopKey?.release();
    liveService = null;
  }
}

/** How long Settings waits for a helper to report its permissions. */
const PERMISSION_PROBE_TIMEOUT_MS = 5_000;

/**
 * The helper's OS grants as a fresh helper sees them. A short-lived process of
 * its own, not the running one: macOS answers the Screen Recording check from
 * a per-process cache, so a helper started before a grant keeps reading the
 * old answer. Verified like every other spawn. Undefined when it cannot be
 * asked.
 */
async function probeHelperPermissions(helperPath: string): Promise<ComputerUseSettingsPayload['permissions']> {
  const probe = new HelperProcess({ command: helperPath, verify: verifyHelper, helloTimeoutMs: PERMISSION_PROBE_TIMEOUT_MS });
  try {
    const { permissions } = await probe.request('capabilities', {});
    return { accessibility: permissions.accessibility === true, screenRecording: permissions.screenRecording === true };
  } catch {
    return undefined;
  } finally {
    probe.dispose();
  }
}

function patchFrom(value: unknown): ComputerUseSettingsPatch {
  // A bare boolean is the original call shape: the on/off switch.
  if (typeof value === 'boolean') return { enabled: value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a settings patch');
  const patch: ComputerUseSettingsPatch = {};
  for (const key of ['enabled', 'askPerApp', 'overlay', 'allowOtherWmux'] as const) {
    const v = (value as Record<string, unknown>)[key];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') throw new Error(`${key} must be a boolean`);
    patch[key] = v;
  }
  const front = (value as Record<string, unknown>).bringToFront;
  if (front !== undefined) {
    if (!isBringToFront(front)) throw new Error(`bringToFront must be one of ${BRING_TO_FRONT_VALUES.join(', ')}`);
    patch.bringToFront = front;
  }
  return patch;
}

/**
 * Settings › Computer use. `getService` returns the service only if one was
 * ever built, so opening Settings never spawns the agents' helper; turning the
 * switch off stops whatever an agent is doing right now instead of waiting for
 * its next call to notice. On macOS, while the switch is on, the tab reads the
 * helper's grants from a short-lived probe (probeHelperPermissions).
 */
export function registerComputerUseIpc(
  getExistingService: () => ComputerService | null,
  platform: NodeJS.Platform = process.platform,
): void {
  const isMac = platform === 'darwin';
  const snapshot = async (error?: string): Promise<ComputerUseSettingsPayload> => {
    const helperPath = resolveHelperPath();
    const helper = await checkedHelperStatus(helperPath);
    // Read after the pin check: a switch turned off while it hashed must not
    // take the key back below.
    const enabled = readComputerUseEnabled();
    // The key is held exactly while the switch is on and a helper exists.
    // Taking it here (Settings is open, so the app is ready) lets the tab say
    // whether the chord is free before any agent calls; turning the switch off
    // gives it back.
    const key = computerStopKey();
    // During quit (the service is disposed) Settings must not take the chord
    // back after disposeComputerUse gave it up.
    if (enabled && helper === 'ready' && !computerUseShutDown()) key.arm();
    else {
      // The helper went away while the key was held: stop agents first.
      if (enabled && key.status() === 'held') getExistingService()?.abort();
      key.release();
    }
    const appPath = isMac ? helperAppBundlePath(helperPath) : null;
    const permissions = isMac && enabled && helper === 'ready' && helperPath && !computerUseShutDown()
      ? await probeHelperPermissions(helperPath)
      : undefined;
    return {
      enabled,
      helper,
      ...(helper === 'ready' && helperUnsignedNotice({ platform: process.platform, isPackaged: app.isPackaged, pin: WINDOWS_HELPER_PIN }) && { helperUnsigned: true }),
      stopKey: COMPUTER_ABORT_ACCELERATOR,
      stopKeyStatus: key.status(),
      askPerApp: readComputerUseAskPerApp(),
      overlay: readComputerUseOverlay(),
      allowOtherWmux: readComputerUseAllowOtherWmux(),
      bringToFront: readComputerUseBringToFront(),
      ...(permissions && { permissions }),
      ...(appPath && { helperAppPath: appPath }),
      ...(error && { error }),
    };
  };

  ipcMain.removeHandler(IPC.COMPUTER_USE_GET);
  ipcMain.handle(IPC.COMPUTER_USE_GET, () => snapshot());

  // Each pane's marker colour; pushed again on this channel whenever a pane gets one.
  ipcMain.removeHandler(IPC.COMPUTER_AGENT_MARKERS);
  ipcMain.handle(IPC.COMPUTER_AGENT_MARKERS, () => agentMarkers().entries());

  // One write at a time, in the order they came: the pin check below awaits,
  // and an earlier "on" must not land after a later "off".
  let setQueue: Promise<unknown> = Promise.resolve();
  ipcMain.removeHandler(IPC.COMPUTER_USE_SET);
  ipcMain.handle(IPC.COMPUTER_USE_SET, (_event, value: unknown) => {
    const run = setQueue.then(() => applySet(value));
    setQueue = run.catch(() => undefined);
    return run;
  });
  const applySet = async (value: unknown): Promise<ComputerUseSettingsPayload> => {
    const patch = patchFrom(value);
    // Settings disables the switch too; this covers any other caller, which
    // sees `enabled: false` with the helper status that explains it. Turning
    // it off is always allowed.
    if (patch.enabled && (await checkedHelperStatus(resolveHelperPath())) !== 'ready') delete patch.enabled;
    const overlayBefore = readComputerUseOverlay();
    try {
      if (Object.keys(patch).length > 0) writeComputerUseSettings(patch);
    } catch (err) {
      return snapshot(err instanceof Error ? err.message : String(err));
    }
    if (patch.enabled === false) getExistingService()?.turnedOff();
    // A running helper draws (or stops drawing) the cursor and halo now; one
    // started later reads the setting on its hello.
    if (readComputerUseOverlay() !== overlayBefore) {
      await getExistingService()?.reconfigure().catch(() => undefined);
    }
    return snapshot();
  };

  ipcMain.removeHandler(IPC.COMPUTER_USE_PERMISSIONS);
  ipcMain.handle(IPC.COMPUTER_USE_PERMISSIONS, async (_event, request: unknown) => {
    const op = (request as { op?: unknown } | null)?.op;
    if (!isPermissionOp(op)) throw new Error('op must be request, reset or reveal');
    if (!isMac) throw new Error('permission buttons are macOS only');
    const helperPath = resolveHelperPath();
    if (helperStatus(helperPath) !== 'ready') throw new Error('this wmux build has no computer-use helper');
    const deps = {
      helperPath,
      verify: verifyHelper,
      spawn: (command: string, args: readonly string[]) => nodeSpawn(command, [...args], { stdio: 'ignore' }),
      execFile: (file: string, args: readonly string[]) =>
        new Promise<void>((resolve, reject) => {
          nodeExecFile(file, [...args], { timeout: 10_000 }, (err) => (err ? reject(err) : resolve()));
        }),
      showItemInFolder: (fullPath: string) => shell.showItemInFolder(fullPath),
    };
    if (op === 'reveal') {
      revealHelper(deps);
      return snapshot();
    }
    if (op === 'request') await requestHelperPermissions(deps, (m) => console.warn(m));
    else await resetHelperPermissions(deps);
    // The agents' helper holds the old verdict; the next call starts a fresh one.
    getExistingService()?.resetHelper();
    return snapshot();
  });
}
