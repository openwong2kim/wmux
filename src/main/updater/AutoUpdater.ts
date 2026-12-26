/**
 * AutoUpdater
 *
 * update.electronjs.org 기반 자동 업데이트 시스템.
 * Chromium의 net 모듈로 업데이트를 확인하고, Squirrel의 Update.exe로 설치.
 *
 * Electron 내장 autoUpdater(Squirrel의 .NET HttpWebRequest)는
 * GitHub의 다중 302 redirect + TLS 1.2에서 실패하므로 사용하지 않음.
 * On macOS the detection + SHA-256 verification still run through net/manifest,
 * and only the final install hands off to the built-in autoUpdater (Squirrel.Mac)
 * via a loopback feed serving the already-verified ZIP — see performInstall.
 */

import { autoUpdater, app, type BrowserWindow, ipcMain, net, shell } from 'electron';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { lstat, readdir, stat, unlink } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { release } from 'node:os';
import { IPC, dataSuffix } from '../../shared/constants';
import {
  artifactTempName,
  digestsEqual,
  isAllowedDownloadUrl,
  isVersionNewer,
  normalizeVersion,
  parseArtifactName,
  parseFeedVersion,
  sanitizeArtifactFileName,
  TEMP_ARTIFACT_PREFIX,
  validateManifest,
  type UpdateManifest,
} from './verifyUpdate';
import { LocalUpdateFeed } from './LocalUpdateFeed';
import {
  collectInstallRootProcesses,
  clearAbortMarker,
  sweepStaleWaiterTasks,
  freeSpaceShortfall,
  INSTALL_ABORT_MARKER,
  INSTALL_READY_MARKER,
  probeVolume,
  readAbortMarker,
  readAbortRecord,
  spawnInstallWaiter,
  terminatePids,
  waitForWaiterHeartbeat,
} from './installTeardown';
import { findInstallIntegrityGap } from './installIntegrity';
import { requestRendererSessionSave } from '../quit/rendererSessionSave';
import {
  clearVerifyFailure,
  readVerifyFailure,
  verifyFailurePath,
  writeVerifyFailure,
  type VerifyFailure,
} from './verifyFailureStore';
import { assessSmartAppControlBlock } from './smartAppControl';

const REPO = 'openwong2kim/wmux';
// update.electronjs.org keys releases by platform-arch. Only the two arches we
// actually publish installers for are ever requested (see isUpdaterSupported).
const isDarwin = process.platform === 'darwin';
const UPDATE_PLATFORM = isDarwin ? 'darwin-arm64' : 'win32';
const UPDATE_SERVER = `https://update.electronjs.org/${REPO}/${UPDATE_PLATFORM}/${app.getVersion()}`;
// CI publishes a per-platform manifest (version + setupExe|file + sha256 + url)
// as a release asset; the "latest" alias always points at the newest release.
// The updater pins the artifact's SHA-256 against this before installing.
const MANIFEST_FILE = isDarwin ? 'update-manifest-darwin-arm64.json' : 'update-manifest.json';
const MANIFEST_URL = `https://github.com/${REPO}/releases/latest/download/${MANIFEST_FILE}`;

// 업데이트 자동 확인 간격 (30분)
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

// The feed reply and the manifest are a few hundred bytes each. One that has
// not arrived complete within this is stuck, not slow.
const METADATA_REQUEST_TIMEOUT_MS = 30_000;
// The installer download has no total deadline (its size and the link speed
// vary too much), only this one: abort once no bytes have arrived for it.
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

// Once quitAndInstall() is called, terminating this process is Squirrel's job
// and takes about a second. If we are still running after this, ShipIt is
// waiting on a process that will never die — unwind instead of leaving the UI
// silent forever (#update-hang).
const INSTALL_HANDOFF_TIMEOUT_MS = 30_000;

// #866 install-teardown budgets. The size figures come from a real 3.40.2
// install: the expanded app directory is ~361 MB and Squirrel's package cache
// holds a ~143 MB nupkg, so a clean install needs roughly 500 MB in the root.
// Setup.exe additionally unpacks its embedded nupkg into SquirrelTemp on the
// staging volume. Both are rounded up: refusing an update that would have just
// fit costs the user a retry, while running out of room mid-install is the
// half-deleted installation this whole change exists to prevent.
const INSTALL_ROOT_HEADROOM_BYTES = 700 * 1024 * 1024;
const INSTALL_STAGING_HEADROOM_BYTES = 200 * 1024 * 1024;
// How long the waiter keeps re-checking the install root for locks before it
// refuses. Generous on purpose: a daemon flushing large RingBuffers on shutdown
// can hold files for a while, and waiting is free while refusing costs the user
// their update.
const INSTALL_LOCK_BUDGET_MS = 60_000;
// #980 — how long we give our own quit before concluding it did not happen.
// Longer than main's before-quit hard deadline (20 s), so on any path where
// that deadline is armed the process is already gone and this never fires. It
// exists for the paths where it is NOT armed — a quit that never reaches a
// before-quit handler at all leaves nothing else to notice.
const INSTALL_QUIT_WATCHDOG_MS = 30_000;
// How long the macOS handoff waits on an async install-quit preparation (the
// agent Chrome's graceful quit, itself bounded at 3 s) before installing anyway.
export const INSTALL_PREPARE_CAP_MS = 5_000;
// #1056 — how long to wait for the waiter's heartbeat before concluding the
// spawn itself did not survive (see waitForWaiterHeartbeat). Short on purpose:
// unlike the lock budget, this is not waiting on anything that legitimately
// takes time — a live process writes one file in well under a second, so a
// few seconds of silence already means it is gone, not just busy.
const WAITER_HEARTBEAT_BUDGET_MS = 3_000;
// #1084 — how long the waiter gives an own-tree, non-daemon process (main
// window, renderer, GPU/utility helpers) to exit on its own before force-
// killing it, instead of sitting in the full INSTALL_LOCK_BUDGET_MS wait and
// refusing. Unlike the daemon, these have no flush to protect — the session
// save this function triggers up front is the only state that matters for
// them, and it already happened before performInstall got this far. Short,
// like WAITER_HEARTBEAT_BUDGET_MS: a cooperating process that already got
// app.quit() exits in milliseconds, so a few seconds of silence means it is
// hung, not still working. Kept well under INSTALL_LOCK_BUDGET_MS so the
// daemon (never in this set) still gets the long, patient wait it needs.
const OWN_TREE_FORCE_KILL_GRACE_MS = 5_000;
// Squirrel downloading and unpacking a ~120 MB bundle before it reports
// 'update-downloaded'. Generous on purpose: a slow disk or an antivirus scan
// makes this minutes, and aborting a healthy update is worse than waiting.
const INSTALL_STAGING_TIMEOUT_MS = 10 * 60 * 1000;

// Verified installers are named `wmux-update-<version>-<pid>-<artifact>` (see
// artifactTempName). A stage-then-stall leaves one behind (only the supersede
// and error paths unlink), so they accumulate at ~120 MB each. Swept at
// startup; the age floor keeps a concurrent instance's in-flight download safe.
const TEMP_ARTIFACT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// #995: an artifact for a version NEWER than the one running is not garbage —
// it is the installer for an update we have not taken yet, and the next check
// re-verifies and adopts it instead of pulling ~150 MB down again. Sweeping it
// on the 24 h floor is what made every aborted install cost a fresh download.
// It still expires, just far later: if auto-update is off the poll that would
// consume it never runs, and nothing should sit in temp forever.
const TEMP_ARTIFACT_PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// An artifact whose bytes fail the hash is either a corrupted leftover or
// another instance's download in flight. Only age tells them apart, and the
// age that means "nobody is writing this" is the sweep's own floor — a shorter
// one would delete a slow download out from under the instance that owns it,
// which on POSIX leaves that instance verifying a file whose path is gone.
const TEMP_ARTIFACT_MISMATCH_DELETE_AFTER_MS = TEMP_ARTIFACT_MAX_AGE_MS;

// In-app auto-update runs on Windows (Squirrel.Windows `.Setup.exe`) and on
// Apple Silicon macOS (Squirrel.Mac, signed+notarized ZIP). Everything else —
// Intel macOS (no build is produced) and Linux (users update via their package
// manager) — has no in-app updater. Gate every network/install action on this
// constant so an unsupported client can NEVER fetch a manifest, download, or
// launch an installer meant for another platform, even though all OSes share a
// single GitHub release's assets.
//
// Releases built on Electron 44 or later need macOS 13 (Ventura), and an
// update that macOS cannot open would leave the Mac with no wmux at all. So a
// Mac below macOS 13 is offered no update and stays on the last build that runs
// there. os.release() on macOS is the Darwin version: Darwin 22 is macOS 13.
const MIN_UPDATABLE_DARWIN_MAJOR = 22;
const isDarwinArm64 = isDarwin && process.arch === 'arm64';
const darwinBelowUpdateFloor = isDarwinArm64 && !(Number.parseInt(release(), 10) >= MIN_UPDATABLE_DARWIN_MAJOR);
// Windows on ARM has a build but no feed or manifest of its own: the win32
// ones are for x64, and would put that build in its place.
const isUpdaterSupported = (process.platform === 'win32' && process.arch === 'x64') || (isDarwinArm64 && !darwinBelowUpdateFloor);

/**
 * An instance with a data suffix (WMUX_DATA_SUFFIX: '-dev' for an unpackaged
 * build, '-portable' for a macOS copy run outside Applications, any test or
 * bench isolation) keeps its own userData and daemon, so it is not the
 * installed copy an in-app update replaces. The updater does nothing there.
 * Read at call time, never at module load: index.ts sets the suffix in
 * appInit, after this module is evaluated.
 */
function updatesOffForInstance(): boolean {
  return dataSuffix() !== '' && !updaterAllowedUnderSuffix();
}

/**
 * TEST-ONLY switch for live-testing the updater from an isolated instance:
 * WMUX_UPDATER_ALLOW_SUFFIX=1 re-enables check, download and verification
 * under a data suffix. Install is refused under a suffix regardless (see
 * performInstall), and the startup temp sweeps stay off. Not a user setting.
 */
function updaterAllowedUnderSuffix(): boolean {
  return process.env.WMUX_UPDATER_ALLOW_SUFFIX === '1';
}

/**
 * The whole installer arrived and its SHA-256 is not the one the manifest
 * published. Distinct from a transport failure: fetching the same artifact
 * again gives the same bytes, so this one is remembered (verifyFailureStore).
 */
class InstallerDigestMismatchError extends Error {
  constructor(message: string, readonly asset: InstallerAssetIdentity) {
    super(message);
  }
}

/**
 * What the download server said about the bytes it served: its ETag and
 * Content-Length (null when absent). A re-uploaded asset under the same
 * release and manifest digest gets a new ETag; the GitHub release-asset host
 * (release-assets.githubusercontent.com, Azure blob storage) sends one.
 */
interface InstallerAssetIdentity {
  etag: string | null;
  contentLength: number | null;
}

function headerValue(headers: Record<string, string | string[]> | undefined, name: string): string | null {
  const raw = headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function assetIdentity(headers: Record<string, string | string[]> | undefined): InstallerAssetIdentity {
  const length = Number(headerValue(headers, 'content-length'));
  return {
    etag: headerValue(headers, 'etag'),
    contentLength: Number.isSafeInteger(length) && length > 0 ? length : null,
  };
}

interface UpdateInfo {
  name: string;
  notes: string;
  url: string;
}

/**
 * Main-process state the updater cannot reach on its own, but which decides
 * whether an install can actually happen.
 *
 * `quitAndInstall()` asks Electron to close every window and only installs once
 * the window list empties. A hide-to-tray `close` intercept cancels that close,
 * so the install never runs and ShipIt waits on us forever. The main process
 * therefore has to be told an install-quit is starting BEFORE we hand off — and
 * told to undo it if the handoff stalls, or it is left with no window and a
 * quit flag that makes it ignore Dock clicks and relaunch.
 *
 * Both hooks are required, not optional: the bug this interface exists to
 * prevent was a quit signal that silently never arrived.
 */
export interface AutoUpdaterHooks {
  /**
   * Invoked immediately before Squirrel is told to install. Must let windows
   * actually close, and must flush any state the normal quit path would have
   * flushed — that path is skipped entirely on this route. A returned promise
   * is waited on, for at most INSTALL_PREPARE_CAP_MS, before the install.
   */
  onBeforeInstallQuit: () => void | Promise<void>;
  /**
   * Undo `onBeforeInstallQuit` after a handoff that never terminated us: clear
   * the quit flag, restore anything the prepare tore down, and bring a window
   * back. Without this the recovery path is worse than the failure it recovers
   * from. Resolve only once the restored window can receive IPC — the updater
   * waits on this before reporting, so the error is not sent into a renderer
   * that has not attached its listeners yet.
   */
  onInstallQuitAborted: () => void | Promise<void>;
  /**
   * Windows install path only (#866). Ask the main process to take the FULL
   * shutdown branch on the coming quit — daemon.shutdown with the pid-kill
   * backstop — instead of the default detach.
   *
   * Called only for a daemon that runs out of `<root>\app-X.Y.Z\wmux.exe`:
   * leaving that one alive means the installer can never delete the directory
   * it has to replace, so its sessions end. A daemon that runs from its own
   * copy (daemonRuntimeStage.ts) holds nothing there, and the quit detaches
   * from it as any other does.
   */
  onInstallRequiresFullShutdown: () => void;
  /**
   * Which daemon this app is connected to. Read without asking the daemon
   * anything: the pid comes from what was recorded when the connection was
   * made, so a daemon too busy to answer at install time is still known.
   *
   * Injected rather than read here so this module stays free of the daemon
   * config import: pulling `daemon/config` into the updater crashed the
   * electron-mocked unit tests at module load, and the updater has no other
   * reason to know where `~/.wmux` lives.
   *
   * Used only to EXCLUDE that daemon from the force-kill lists — it is the
   * one the full-shutdown branch stops gracefully, so it can flush
   * scrollback. Any other daemon under the install root is not stopped by
   * anything and stays on the kill list.
   */
  getDaemon: () => DaemonIdentity;
  /**
   * The persisted auto-update toggle, read straight from session.json (#1250).
   *
   * Injected rather than imported for the same reason as getDaemonPid above:
   * pulling the session module into the updater drags its migration machinery
   * into the electron-mocked unit tests. main owns the SessionManager, so it
   * hands over a reader instead.
   *
   * Used once, in start(), to initialize `enabled` from what the user last
   * chose — covering the boots where the renderer never delivers the toggle
   * (window not yet loaded, or its session load failed on a locked file).
   * A null/undefined means "nothing persisted" and leaves the default.
   */
  readAutoUpdateEnabled?: () => boolean | null;
}

/** What main knows about its daemon (see AutoUpdaterHooks.getDaemon). */
export interface DaemonIdentity {
  /** A daemon client is connected right now. */
  connected: boolean;
  /** The pid recorded when that connection was made; null when not connected or none was reported. */
  connectedPid: number | null;
  /** daemon.pid, the fallback; null when it cannot be read. */
  pidFilePid: number | null;
  /** The connected daemon runs from its own copy of the app, outside the install root. */
  ownRuntime?: boolean;
}

/**
 * Whether the connected daemon, and so its panes, can stay up through a
 * Windows install. Its own word and a known pid; an install that then finds
 * that pid under the root stops it all the same.
 */
export function daemonOutlivesInstall(daemon: DaemonIdentity, pidsUnderRoot: readonly number[] = []): boolean {
  return daemon.connected && daemon.ownRuntime === true && daemon.connectedPid !== null && !pidsUnderRoot.includes(daemon.connectedPid);
}

export class AutoUpdater {
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private getWindow: () => BrowserWindow | null;
  private hooks: AutoUpdaterHooks;
  private isChecking = false;
  private enabled = true;
  // #1250: whether the renderer's AUTO_UPDATE_ENABLED send has been received.
  // start() initializes `enabled` from session.json ONLY while this is false —
  // once the renderer has spoken, its value is fresher than anything on disk
  // and must not be clobbered by the boot read.
  private enabledFromRenderer = false;
  private pendingUpdate: UpdateInfo | null = null;
  private downloadedPath: string | null = null;
  // The digest `downloadedPath` was accepted under. Kept so the bytes can be
  // re-checked immediately before they are executed: verification happens when
  // the update is found, the install happens when the user presses Restart —
  // which can be days later, in a temp dir any process running as this user can
  // write to. Verifying once and then trusting a path is not verifying.
  private downloadedSha: string | null = null;
  private isDownloading = false;
  // When a user presses "check for updates" it reads as an "update now" intent:
  // once an update is detected + verified, install it (restart) automatically
  // instead of waiting for a second click. Background 30-min polls never set
  // this, so the auto-poll only ever downloads and surfaces a Restart button.
  private oneShotInstall = false;
  // Re-entrancy guard for performInstall: the one-shot path fire-and-forgets it
  // while UPDATE_INSTALL awaits its own call, so both can reach it. shell.openPath
  // resolves (never throws) on failure, so without this a second call would
  // launch the installer twice.
  private isInstalling = false;
  // The published (version, sha256) whose installer failed verification —
  // see verifyFailureStore.ts. `undefined` until first read from userData.
  private verifyFailure: VerifyFailure | null | undefined = undefined;

  constructor(getWindow: () => BrowserWindow | null, hooks: AutoUpdaterHooks) {
    this.getWindow = getWindow;
    this.hooks = hooks;
    // #866. Registered HERE, not in start(): start() runs at the end of the
    // ready sequence, which waits on the daemon bootstrap — measured at 39s on
    // a cold boot. The renderer mounts and asks for a refused install at
    // ~0.7s, so a handler registered in start() is not there yet and the
    // invoke rejects with "no handler registered", which is how this notice
    // silently went missing in live dogfood. The constructor runs during
    // module evaluation, before the window exists at all.
    ipcMain.handle(IPC.UPDATE_TAKE_REFUSED_INSTALL, () => this.takeRefusedInstall());
    ipcMain.handle(IPC.UPDATE_GET_PENDING_INSTALL, () => this.getPendingInstall());
    // Same pull, same reason: Settings › Updates is mounted only while open.
    ipcMain.handle(IPC.UPDATE_KEEPS_PANES, () => process.platform === 'win32' && daemonOutlivesInstall(this.hooks.getDaemon()));
    ipcMain.handle(IPC.UPDATE_GET_NOTICE, () => this.getNotice());
    // #1250 — same class of bug as #866, one channel over. The renderer sends
    // the persisted auto-update toggle during loadSession (~1s in), and it
    // sends with ipcRenderer.send — fire-and-forget. A listener registered in
    // start() (registerIpcHandlers, which runs at the END of the ready
    // sequence) is not there yet, the send is silently dropped, and `enabled`
    // stays at its default true for the whole session: every boot, a user who
    // turned auto-update off still gets background checks, downloads, and the
    // "update ready" toast. Registered here so the early send lands.
    ipcMain.on(IPC.AUTO_UPDATE_ENABLED, (_event, enabled: boolean) => {
      this.enabledFromRenderer = true;
      this.setEnabled(enabled);
    });
  }

  start(): void {
    // #1250: before anything is scheduled, seed `enabled` from what the user
    // last persisted — unless the renderer already delivered the toggle, which
    // is fresher than the disk (the user may have flipped the setting between
    // renderer mount and this point). This covers the boots where the renderer
    // never sends it at all: window still loading, or its session load failed
    // on a locked session.json and fell back without dispatching loadSession.
    if (!this.enabledFromRenderer) {
      const persisted = this.hooks.readAutoUpdateEnabled?.() ?? null;
      if (persisted !== null && persisted !== this.enabled) {
        this.enabled = persisted;
        console.log(`[AutoUpdater] initialized from session.json: ${persisted ? 'Enabled' : 'Disabled'}`);
      }
    }

    // Register IPC handlers on every platform so the renderer's "check for
    // updates" UI resolves cleanly (it gets a not-available reply off win32),
    // but only schedule background checks on a supported platform.
    this.registerIpcHandlers();

    if (process.env.NODE_ENV === 'development') {
      return;
    }

    if (!isUpdaterSupported) {
      if (darwinBelowUpdateFloor) {
        console.log(`[AutoUpdater] Darwin ${release()} is below macOS 13, which current releases need; no update is offered.`);
        return;
      }
      console.log(`[AutoUpdater] In-app updates are not supported on ${process.platform}-${process.arch}; skipping auto-check (update via your package manager).`);
      return;
    }

    const suffix = dataSuffix();
    if (suffix) {
      if (!updaterAllowedUnderSuffix()) {
        console.log(
          `[AutoUpdater] in-app updates are off for this instance: WMUX_DATA_SUFFIX="${suffix}" gives it its own data, ` +
          'so it is not the installed copy an update replaces. No checks, downloads, installs or temp sweeps.',
        );
        return;
      }
      console.log(
        `[AutoUpdater] WMUX_UPDATER_ALLOW_SUFFIX=1 (test-only): checking, downloading and verifying under WMUX_DATA_SUFFIX="${suffix}"; ` +
        'install stays refused and temp sweeps stay off',
      );
    } else {
      this.sweepAtStartup();
    }

    // #866: if the last install was refused because the install root never
    // cleared, the waiter left a marker instead of running Setup.exe. The
    // renderer TAKES that reason once it is mounted (UPDATE_TAKE_REFUSED_INSTALL,
    // registered above) — main does not push it here. Without the notice the
    // user pressed "Restart to install", watched wmux quit and come back on
    // the SAME version, and has nothing to go on, which is how this class of
    // failure stays invisible until someone files a bug about icons instead.

    // 앱 시작 후 15초 뒤 첫 번째 확인 (시작 부하 방지)
    setTimeout(() => this.check(), 15_000);

    // 이후 주기적 확인
    this.checkTimer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
  }

  /**
   * Startup housekeeping in temp and the task list. Only for the instance that
   * owns the installation: an instance with a data suffix shares temp with
   * the installed one and must not delete what that one is using.
   */
  private sweepAtStartup(): void {
    // #1283 review — sweep waiter task registrations a previous update failed
    // to clean up (a `/Create` that timed out after the server committed, a
    // `/Delete` that failed). They carry no trigger so they cannot fire on
    // their own, but they point at a `%TEMP%` path the installer has since
    // invalidated and they are litter in the user's task list. Startup is
    // where this belongs: the quit path is the one place blocking costs the
    // user something.
    if (process.platform === 'win32') sweepStaleWaiterTasks();

    void this.sweepStaleArtifacts();
  }

  /**
   * Hand a refused install's reason to the renderer, once (#866).
   *
   * PULL, not push. Pushing this on a timer at boot assumed a listener was
   * attached by then; the only listener lived in the Settings panel, which is
   * mounted only while the user has Settings OPEN. With Settings closed — the
   * default — the notice went nowhere AND the marker was cleared anyway, so
   * the refusal stayed exactly as invisible as before this feature existed.
   *
   * The renderer therefore asks when it is mounted and can show something.
   * Taking the reason is what clears the marker, so a notice that was never
   * collected (renderer crashed, window closed early) survives to the next
   * boot rather than being consumed by the attempt to deliver it. Once taken
   * it does not come back: a sticky warning about a since-succeeded update
   * would be worse than none.
   */
  private takeRefusedInstall(): string | null {
    const markerPath = join(app.getPath('userData'), INSTALL_ABORT_MARKER);
    const record = readAbortRecord(markerPath);
    if (!record) return null;
    // #1341 — the marker is written pessimistically before Setup.exe runs and
    // only removed after it exits, but Squirrel starts the newly installed app
    // BEFORE Setup.exe exits. So a successful install routinely boots us into
    // a marker that is seconds away from being deleted, and three consecutive
    // real updates all reported "install-aborted" for installs that worked.
    //
    // Running the version the marker was written for settles it: the install
    // reached the end. Deliberately not "wait for the waiter to clear it" —
    // that answer is wrong whenever the waiter is dead (#1264's whole failure
    // mode) and would make every boot after a genuine refusal pay a delay for
    // a verdict it already has. We clear the marker ourselves so a waiter that
    // never gets to is not the difference between a correct boot and a stale
    // warning on the next one.
    if (record.targetVersion && record.targetVersion === normalizeVersion(app.getVersion())) {
      console.log(
        `[AutoUpdater] install marker targeted ${record.targetVersion} and that is the version now running — ` +
        'the install completed; clearing the marker instead of reporting a refusal',
      );
      clearAbortMarker(markerPath);
      return null;
    }
    const reason = record.reason;
    console.warn(`[AutoUpdater] previous install was refused: ${reason}`);
    // #1055 — when the installation is broken RIGHT NOW (Update.exe missing),
    // the warnOnInstallIntegrityGap boot notice already owns this user and
    // says "reinstall from Setup.exe". Delivering the marker's generic "left
    // untouched — try again" toast on the same boot would be a second,
    // contradictory instruction. And the marker must still be consumed: it
    // lives in userData, which Setup.exe never touches, so left in place it
    // would greet the FIRST boot after the reinstall it asked for with the
    // same stale advice. Structural, not a substring match on the marker —
    // the marker is written by the PRE-upgrade build's waiter, so its
    // wording can never be trusted across a version boundary.
    let brokenNow = false;
    try {
      // Strict probe (coderabbit, #1058): the DEFAULT exists-callback inside
      // findInstallIntegrityGap swallows an fs failure into `false`, which
      // reads as "Update.exe missing" — an inconclusive probe would consume
      // the marker and suppress the notice. Passing existsSync raw lets a
      // throw propagate to the probe's own catch, which treats it as
      // present — cannot-verify must deliver the marker, not eat it.
      brokenNow = findInstallIntegrityGap(process.execPath, (p) => existsSync(p)) !== null;
    } catch { /* cannot judge — deliver the marker as before */ }
    clearAbortMarker(markerPath);
    if (brokenNow) {
      console.warn('[AutoUpdater] suppressing the refused-install toast: the install-integrity boot notice owns this state');
      return null;
    }
    return reason;
  }

  /**
   * The update that is downloaded, verified, and waiting for the user to say go.
   *
   * PULLED, not pushed, and for the same reason `takeRefusedInstall` is (#866):
   * `UPDATE_AVAILABLE{downloaded}` fires once, at the moment the background
   * download finishes, and the only listener is the Settings panel — which is
   * mounted only while the user has Settings OPEN, i.e. almost never. So the
   * app would sit on a verified installer and never say so. Two reporters and
   * the maintainer hit exactly that on #897: "it downloads but nothing happens
   * unless I press Check for updates".
   *
   * Note what is NOT changed here: a background poll still does not install by
   * itself. Installing quits the app and every pane goes with it (see
   * performInstall), so it stays a decision the user makes. The bug was never
   * that we wait for them — it was that we never told them we were waiting.
   *
   * Unlike takeRefusedInstall this is a READ, not a take: the state is still
   * true after you look at it, and stays true until the install happens.
   */
  private getPendingInstall(): { version: string; currentVersion: string } | null {
    if (!this.downloadedPath || !this.pendingUpdate) return null;
    return {
      version: this.pendingUpdate.name,
      currentVersion: app.getVersion(),
    };
  }

  /**
   * Drop verified installers left in temp by an install that staged but never
   * completed. Best-effort and never blocks startup: a failure here costs disk,
   * not correctness. Only files older than TEMP_ARTIFACT_MAX_AGE_MS are removed
   * so a second instance downloading right now keeps its artifact.
   *
   * #995: an artifact whose version is NEWER than the running app is held far
   * longer, because it is the one thing adoptExistingArtifact can reuse. The
   * old rule deleted it at 24 h and the next check paid for the same 150 MB
   * again — on the #980 failure loop, three times over.
   */
  private async sweepStaleArtifacts(): Promise<void> {
    const tempDir = app.getPath('temp');
    let names: string[];
    try {
      names = await readdir(tempDir);
    } catch {
      return;
    }
    const now = Date.now();
    const current = app.getVersion();
    // Only the single newest pending version is worth keeping. wmux ships every
    // few days, so a user who postpones restarting collects one ~150 MB
    // installer per release — and the older ones can never be installed anyway,
    // because a check always offers the latest. Without this, replacing the
    // 24 h floor with a 7-day one removes the only bound on that pile.
    let newestPending: string | null = null;
    for (const name of names) {
      if (!name.startsWith(TEMP_ARTIFACT_PREFIX)) continue;
      const parsed = parseArtifactName(name);
      if (!parsed || !isVersionNewer(parsed.version, current)) continue;
      if (newestPending === null || isVersionNewer(parsed.version, newestPending)) {
        newestPending = parsed.version;
      }
    }
    for (const name of names) {
      if (!name.startsWith(TEMP_ARTIFACT_PREFIX)) continue;
      const parsed = parseArtifactName(name);
      const isPendingInstaller =
        parsed !== null &&
        newestPending !== null &&
        normalizeVersion(parsed.version) === normalizeVersion(newestPending);
      const maxAge = isPendingInstaller ? TEMP_ARTIFACT_PENDING_MAX_AGE_MS : TEMP_ARTIFACT_MAX_AGE_MS;
      const full = join(tempDir, name);
      try {
        const info = await stat(full);
        if (info.mtimeMs >= now - maxAge) continue;
        await unlink(full);
        console.log(`[AutoUpdater] swept stale update artifact ${name}`);
      } catch {
        /* best-effort — another instance may own it, or it vanished mid-sweep */
      }
    }
  }

  /**
   * Reuse an installer this machine already downloaded and verified (#995).
   *
   * `downloadedPath` is in-memory only, so a quit-for-install that aborted (or
   * simply a restart) leaves a perfectly good ~150 MB Setup.exe in temp with
   * nothing pointing at it, and the next check downloads it all over again.
   * The file name carries the version, so the artifact plus the freshly fetched
   * manifest hash is all the record needed — no new state on disk.
   *
   * NEVER trusted on its name: the file sat in a world-writable temp dir across
   * a restart, so the SHA-256 is re-computed and compared to the manifest exactly
   * as a fresh download's is — and again immediately before the install, because
   * this check and that install are separated by however long the user takes to
   * press Restart (see verifyArtifactStillMatches).
   *
   * A mismatch is only deleted once it is older than the sweep's own floor:
   * anything newer may be an in-flight download owned by another instance, and
   * unlinking that would leave its owner verifying a path that no longer exists.
   */
  private async adoptExistingArtifact(manifest: UpdateManifest): Promise<string | null> {
    const tempDir = app.getPath('temp');
    let names: string[];
    try {
      names = await readdir(tempDir);
    } catch {
      return null;
    }
    const wantVersion = normalizeVersion(manifest.version);
    const wantFile = sanitizeArtifactFileName(manifest.fileName);
    for (const name of names) {
      const parsed = parseArtifactName(name);
      if (!parsed) continue;
      if (normalizeVersion(parsed.version) !== wantVersion) continue;
      if (parsed.fileName !== wantFile) continue;
      const full = join(tempDir, name);
      try {
        // lstat, not stat: a symlink planted under one of these names would
        // otherwise be hashed through and then handed to the installer as if
        // it were the verified artifact — and a symlink can be re-pointed
        // atomically afterwards, without rewriting 150 MB. Only a regular file
        // is a candidate.
        const info = await lstat(full);
        if (!info.isFile()) {
          console.warn(`[AutoUpdater] ignoring temp entry ${name}: not a regular file`);
          continue;
        }
        const actual = await this.hashFile(full);
        if (digestsEqual(actual, manifest.sha256)) {
          console.log(`[AutoUpdater] reusing verified installer already in temp (${name}) — skipping download`);
          return full;
        }
        if (info.mtimeMs < Date.now() - TEMP_ARTIFACT_MISMATCH_DELETE_AFTER_MS) {
          await unlink(full);
          console.warn(`[AutoUpdater] discarded temp artifact ${name}: sha256 does not match the manifest`);
        } else {
          console.warn(`[AutoUpdater] ignoring temp artifact ${name}: sha256 does not match (too recent to delete — may be another instance's download)`);
        }
      } catch {
        /* unreadable or vanished mid-scan — fall through to a fresh download */
      }
    }
    return null;
  }

  /**
   * Re-check an artifact against the digest it was accepted under, immediately
   * before it is executed. Fail-closed in every direction: an unreadable file,
   * a non-regular one, or a missing recorded digest all answer false.
   */
  private async verifyArtifactStillMatches(artifactPath: string): Promise<boolean> {
    const expected = this.downloadedSha;
    if (!expected) {
      console.error('[AutoUpdater] refusing install: no recorded digest for the staged installer');
      return false;
    }
    try {
      const info = await lstat(artifactPath);
      if (!info.isFile()) {
        console.error('[AutoUpdater] refusing install: staged installer is not a regular file');
        return false;
      }
      const actual = await this.hashFile(artifactPath);
      if (digestsEqual(actual, expected)) return true;
      console.error('[AutoUpdater] refusing install: staged installer no longer matches its verified digest');
      return false;
    } catch (err) {
      console.error('[AutoUpdater] refusing install: staged installer could not be re-verified:', err);
      return false;
    }
  }

  /** Stream a file through SHA-256. Streamed, not read: these artifacts are ~150 MB. */
  private hashFile(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(path);
      stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
      stream.on('error', (err: Error) => reject(err));
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    console.log(`[AutoUpdater] ${enabled ? 'Enabled' : 'Disabled'}`);
  }

  stop(): void {
    if (this.checkTimer !== null) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    ipcMain.removeAllListeners(IPC.AUTO_UPDATE_ENABLED);
    ipcMain.removeHandler(IPC.UPDATE_CHECK);
    ipcMain.removeHandler(IPC.UPDATE_INSTALL);
    ipcMain.removeHandler(IPC.UPDATE_KEEPS_PANES);
  }

  /**
   * @param oneShot when true (a user-triggered "check for updates" press),
   *   auto-install the update once it's detected + verified instead of leaving
   *   a Restart button — a single click that means "update now". Background
   *   polls pass false, so they only ever download and surface the button.
   */
  private async check(oneShot = false): Promise<void> {
    // Defense in depth: never poll the update feed on an unsupported platform,
    // even if a caller invokes check() directly.
    if (!isUpdaterSupported) return;
    if (updatesOffForInstance()) return;
    // The auto-update toggle silences BACKGROUND polls only. A manual
    // "check for updates" press (oneShot) is an explicit user request and
    // must work with the toggle off — otherwise the toggle bricks the only
    // update path short of reinstalling.
    if (!this.enabled && !oneShot) return;
    // Record the one-shot intent BEFORE the isChecking guard: if a background
    // poll is already downloading, its downloadUpdate completion will honor the
    // intent and install, so a manual press mid-poll still updates in one click.
    if (oneShot) this.oneShotInstall = true;
    if (this.isChecking) return;
    this.isChecking = true;
    this.sendToRenderer(IPC.UPDATE_CHECK, { status: 'checking' });

    try {
      const update = await this.fetchUpdate();
      // A failed-verification record only stands while that same version is
      // what the feed offers; nothing offered, or another version, ends it.
      const failure = this.getVerifyFailure();
      if (failure && (!update || normalizeVersion(update.name) !== normalizeVersion(failure.version))) {
        this.setVerifyFailure(null);
      }
      if (update) {
        const isNewVersion = this.pendingUpdate?.name !== update.name;
        this.pendingUpdate = update;
        if (isNewVersion && this.downloadedPath) {
          // A newer update supersedes any prior download — drop the stale
          // artifact from disk too, or every release leaves one behind in temp.
          void unlink(this.downloadedPath).catch(() => { /* best-effort cleanup */ });
          this.downloadedPath = null;
          this.downloadedSha = null;
        }
        this.sendToRenderer(IPC.UPDATE_AVAILABLE, {
          status: 'available',
          releaseName: update.name,
          releaseNotes: update.notes,
        });
        if (this.oneShotInstall && this.downloadedPath) {
          // A background poll already downloaded + verified this exact version:
          // skip straight to install rather than re-downloading. Clear the
          // intent BEFORE launching (mirrors the downloadUpdate path) so a
          // failed shell.openPath can't leave it set for a later background
          // poll to act on — that would restart the app with no user action.
          this.oneShotInstall = false;
          void this.performInstall();
        } else {
          // Two-step: auto-download + verify, then emit 'downloaded' (which
          // triggers performInstall when oneShotInstall is set).
          void this.downloadUpdate();
        }
      } else {
        this.oneShotInstall = false; // up to date — nothing to install
        this.sendToRenderer(IPC.UPDATE_NOT_AVAILABLE, { status: 'not-available' });
      }
    } catch (err) {
      this.oneShotInstall = false; // don't leave a stale install intent after a failed check
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[AutoUpdater] check error:', message);
      this.sendToRenderer(IPC.UPDATE_ERROR, { status: 'error', message });
    } finally {
      this.isChecking = false;
    }
  }

  /**
   * Two-step phase 2 — download the pending update's installer, SHA-256-verify
   * it, and stash the local path. Streams progress over UPDATE_DOWNLOAD and
   * emits UPDATE_AVAILABLE{downloaded} on success. Fail-closed: any error
   * surfaces UPDATE_ERROR, cleans up the temp file, and leaves no downloadedPath.
   */
  private async downloadUpdate(): Promise<void> {
    if (!isUpdaterSupported) return;
    if (updatesOffForInstance()) return;
    // #1250: the enabled gate in check() runs when the poll STARTS. The
    // renderer's toggle (or the boot read) can land between that start and
    // this dispatch — fetchUpdate is awaited — and a background download must
    // still honour it. oneShotInstall is the explicit user request ("check
    // for updates" as "update now") and stays exempt, matching check()'s
    // gate: the toggle must never brick the manual path.
    if (!this.enabled && !this.oneShotInstall) return;
    const pending = this.pendingUpdate;
    if (!pending) return;
    if (this.isDownloading) return;
    if (this.downloadedPath) return; // already have a verified installer for this version
    this.isDownloading = true;

    let tempPath: string | null = null;
    let manifest: UpdateManifest | null = null;
    try {
      const manifestRaw = await this.fetchManifest();
      const validated = validateManifest(manifestRaw, pending.name);
      if (!validated.ok) {
        throw new Error(`update manifest rejected: ${validated.reason}`);
      }
      manifest = validated.manifest;
      // #995: this machine may already hold a verified installer for exactly
      // this version (an aborted install, or a restart before the user pressed
      // Restart). Re-verify it against the manifest we just fetched and reuse
      // it rather than pulling the same ~150 MB down again.
      tempPath = await this.adoptExistingArtifact(validated.manifest);
      if (!tempPath) {
        // This exact artifact already failed verification: downloading it
        // again fails the same way, ~150 MB every 30 minutes. Wait for it to
        // change: a new manifest digest, or the same digest with the asset
        // itself re-uploaded (a new ETag, checked with a HEAD request). A
        // manual "check for updates" still retries at once.
        const failure = this.getVerifyFailure();
        if (failure && !this.oneShotInstall && this.isRecordedFailure(failure, validated.manifest)) {
          if (!(await this.assetChangedSince(failure, validated.manifest.url))) {
            console.warn(`[AutoUpdater] ${pending.name} failed verification before and neither its manifest nor its asset changed — not downloading it again`);
            this.sendVerifyFailed(pending.name);
            return;
          }
          console.log(`[AutoUpdater] the ${pending.name} installer asset changed since it failed verification — downloading it again`);
        }
        tempPath = await this.downloadAndVerify(validated.manifest, (percent) => {
          this.sendToRenderer(IPC.UPDATE_DOWNLOAD, { status: 'downloading', percent });
        });
      }
      if (this.getVerifyFailure()) this.setVerifyFailure(null);
      if (this.pendingUpdate?.name !== pending.name) {
        // A newer release superseded this download mid-flight (check() replaced
        // pendingUpdate). Committing it would let a one-shot install restart the
        // app into the OLD version — discard and fetch the current one instead.
        console.log(`[AutoUpdater] download of ${pending.name} superseded by ${this.pendingUpdate?.name ?? 'none'} — discarding`);
        await unlink(tempPath).catch(() => { /* best-effort cleanup */ });
        tempPath = null;
        // Re-dispatch AFTER the finally below clears isDownloading — calling
        // synchronously here would let finally clobber the new run's guard.
        queueMicrotask(() => void this.downloadUpdate());
        return;
      }
      this.downloadedPath = tempPath;
      this.downloadedSha = validated.manifest.sha256;
      console.log('[AutoUpdater] Update downloaded + verified (sha256 match) — ready to install');
      this.sendToRenderer(IPC.UPDATE_AVAILABLE, {
        status: 'downloaded',
        releaseName: pending.name,
      });
      // One-shot (user pressed "check for updates" as "update now"): the
      // verified installer is ready — restart into it now. The 'downloaded'
      // event above still fires first, so the UI briefly shows the Restart
      // state during performInstall's session-save delay.
      if (this.oneShotInstall) {
        this.oneShotInstall = false;
        void this.performInstall();
      }
    } catch (err) {
      this.oneShotInstall = false; // failed download → drop any pending install intent
      const message = err instanceof Error ? err.message : String(err);
      console.error('[AutoUpdater] download aborted (fail-closed):', message);
      if (tempPath) {
        await unlink(tempPath).catch(() => { /* best-effort cleanup */ });
      }
      this.downloadedPath = null;
      this.downloadedSha = null;
      if (err instanceof InstallerDigestMismatchError && manifest) {
        this.setVerifyFailure({ version: manifest.version, sha256: manifest.sha256, ...err.asset });
        this.sendVerifyFailed(pending.name);
      } else {
        this.sendToRenderer(IPC.UPDATE_ERROR, {
          status: 'error',
          message: `Update could not be downloaded or verified: ${message}`,
        });
      }
    } finally {
      this.isDownloading = false;
    }
  }

  /**
   * Whether the installer asset was replaced since `failure` was recorded, by
   * a HEAD request: a different ETag, or (with no ETag on either side) a
   * different Content-Length. Anything inconclusive (a failed request, no
   * identity recorded or returned) answers false and the record holds until
   * the next poll asks again.
   */
  private async assetChangedSince(failure: VerifyFailure, url: string): Promise<boolean> {
    if (failure.etag === null && failure.contentLength === null) return false;
    try {
      const { statusCode, headers } = await this.requestText(url, 'installer asset', 'HEAD');
      if (statusCode !== 200) return false;
      const now = assetIdentity(headers);
      if (failure.etag !== null && now.etag !== null) return now.etag !== failure.etag;
      if (failure.contentLength !== null && now.contentLength !== null) return now.contentLength !== failure.contentLength;
      return false;
    } catch (err) {
      console.warn('[AutoUpdater] could not check the installer asset for changes:', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private isRecordedFailure(failure: VerifyFailure, manifest: UpdateManifest): boolean {
    return normalizeVersion(failure.version) === normalizeVersion(manifest.version) &&
      digestsEqual(failure.sha256, manifest.sha256);
  }

  private getVerifyFailure(): VerifyFailure | null {
    if (this.verifyFailure === undefined) {
      this.verifyFailure = readVerifyFailure(verifyFailurePath(app.getPath('userData')));
    }
    return this.verifyFailure;
  }

  /** Kept in memory and in userData, so a restart does not pay for it again. */
  private setVerifyFailure(record: VerifyFailure | null): void {
    this.verifyFailure = record;
    const file = verifyFailurePath(app.getPath('userData'));
    if (record) writeVerifyFailure(file, record);
    else clearVerifyFailure(file);
  }

  /** The version goes out normalized, the same spelling getNotice uses. */
  private sendVerifyFailed(version: string): void {
    this.sendToRenderer(IPC.UPDATE_ERROR, {
      status: 'error',
      code: 'verify-failed',
      releaseName: normalizeVersion(version),
      message: `The installer published for ${version} does not match its published checksum, so it was not used. wmux tries again when the release changes.`,
    });
  }

  /**
   * What Settings › Updates says even when no event reached it (it is mounted
   * only while open). A failed-verification record for a version that is no
   * longer newer than the running one is stale (the user updated another
   * way) and is not reported.
   */
  private getNotice(): { instanceDisabled: boolean; verifyFailedVersion: string | null } {
    const failure = this.getVerifyFailure();
    return {
      instanceDisabled: updatesOffForInstance(),
      verifyFailedVersion:
        failure && isVersionNewer(failure.version, app.getVersion()) ? normalizeVersion(failure.version) : null,
    };
  }

  private async fetchUpdate(): Promise<UpdateInfo | null> {
    const { statusCode, text } = await this.requestText(UPDATE_SERVER, 'update server');
    // 204 = no update available
    if (statusCode === 204) return null;
    if (statusCode !== 200) throw new Error(`Update server returned ${statusCode}`);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON from update server');
    }
    const info = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    // The name becomes the pending version: matched against the manifest,
    // stamped into the install marker, shown in Settings. Only a strict
    // semver is accepted as one.
    const name = parseFeedVersion(info.name);
    if (name === null) {
      throw new Error(`update server named an invalid version: ${JSON.stringify(info.name ?? null).slice(0, 80)}`);
    }
    return {
      name,
      notes: typeof info.notes === 'string' ? info.notes : '',
      url: typeof info.url === 'string' ? info.url : '',
    };
  }

  /** Fetch the CI-published update manifest (raw JSON; validated by caller). */
  private async fetchManifest(): Promise<unknown> {
    const { statusCode, text } = await this.requestText(MANIFEST_URL, 'update manifest server');
    if (statusCode !== 200) throw new Error(`update manifest server returned ${statusCode}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('invalid JSON in update manifest');
    }
  }

  /**
   * GET a small document (the feed reply, the manifest). Settles exactly once,
   * on every way a request can end: a request error, a response error, a
   * response aborted mid-body, or no complete reply within
   * METADATA_REQUEST_TIMEOUT_MS. A non-200 status settles at once and aborts
   * the request rather than reading the body.
   *
   * The settling matters beyond this request: check() and downloadUpdate()
   * hold isChecking / isDownloading until it does, and every later check is
   * skipped while they are set. A dropped connection that was never settled
   * stopped all checks until the app restarted.
   */
  private requestText(
    url: string,
    label: string,
    method: 'GET' | 'HEAD' = 'GET',
  ): Promise<{ statusCode: number; text: string; headers: Record<string, string | string[]> }> {
    return new Promise((resolve, reject) => {
      const request = method === 'GET' ? net.request(url) : net.request({ method, url });
      let settled = false;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        finish();
      };
      const timer = setTimeout(() => {
        settle(() => reject(new Error(`${label} did not answer within ${METADATA_REQUEST_TIMEOUT_MS / 1000}s`)));
        request.abort();
      }, METADATA_REQUEST_TIMEOUT_MS);

      request.on('response', (response) => {
        if (response.statusCode !== 200) {
          settle(() => resolve({ statusCode: response.statusCode, text: '', headers: response.headers }));
          // The body is not read; abort so the connection is released
          // instead of left holding an unconsumed response.
          request.abort();
          return;
        }
        let text = '';
        response.on('data', (chunk) => { text += chunk.toString(); });
        response.on('end', () => settle(() => resolve({ statusCode: 200, text, headers: response.headers })));
        response.on('aborted', () => settle(() => reject(new Error(`${label} connection dropped mid-response`))));
        response.on('error', (err) => settle(() => reject(err instanceof Error ? err : new Error(String(err)))));
      });
      request.on('error', (err) => settle(() => reject(err)));
      request.end();
    });
  }

  /**
   * Download manifest.url to a temp file, streaming through a SHA-256 hash, and
   * verify it matches manifest.sha256. Resolves the temp path on a verified
   * match; rejects on any transport error or digest mismatch (caller cleans up
   * and aborts — fail-closed).
   */
  private downloadAndVerify(
    manifest: UpdateManifest,
    onProgress?: (percent: number | null) => void,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      // Defense in depth: validateManifest already allowlist-checked the URL;
      // re-assert before opening the socket.
      if (!isAllowedDownloadUrl(manifest.url)) {
        reject(new Error(`download url not allowed: ${manifest.url}`));
        return;
      }
      // Keep the manifest's artifact name (sanitized) so the temp file carries
      // the right extension on every platform (.Setup.exe on Windows, .zip on
      // macOS) instead of a hardcoded Windows one.
      const dest = join(app.getPath('temp'), artifactTempName(manifest.version, process.pid, manifest.fileName));
      const hash = createHash('sha256');
      const out = createWriteStream(dest);
      let settled = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const clearIdle = () => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = null;
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearIdle();
        // The caller only learns the temp path on resolve, so a failed or
        // sha-mismatched partial download must be removed HERE or it stays on
        // disk forever (and a tampered artifact would linger in temp). Wait for
        // 'close' — unlinking while the handle is still open fails on Windows.
        out.once('close', () => { void unlink(dest).catch(() => { /* best-effort */ }); });
        out.destroy();
        reject(err);
      };

      const request = net.request(manifest.url);
      // No-progress deadline, re-armed by every chunk. A ~150 MB download has
      // no sensible total deadline, but a connection that delivers nothing for
      // this long is stalled, and an unsettled download holds isDownloading.
      const armIdle = () => {
        clearIdle();
        idleTimer = setTimeout(() => {
          fail(new Error(`installer download stalled: no data for ${DOWNLOAD_IDLE_TIMEOUT_MS / 1000}s`));
          request.abort();
        }, DOWNLOAD_IDLE_TIMEOUT_MS);
      };
      armIdle();
      request.on('response', (response) => {
        if (response.statusCode !== 200) {
          fail(new Error(`installer download returned ${response.statusCode}`));
          // Same as requestText: the body is not read, so release the request.
          request.abort();
          return;
        }
        const headers = (response as { headers?: Record<string, string | string[]> }).headers;
        const totalStr = headerValue(headers, 'content-length');
        const total = totalStr ? parseInt(totalStr, 10) : NaN;
        // Recorded with a digest mismatch, so a later poll can tell a
        // re-uploaded asset from the same bytes (assetChangedSince).
        const asset = assetIdentity(headers);
        let received = 0;
        let sentIndeterminate = false;

        armIdle();
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          armIdle();
          hash.update(chunk);
          out.write(chunk);
          received += chunk.length;
          if (onProgress) {
            if (Number.isFinite(total) && total > 0) {
              onProgress(Math.round((received / total) * 100));
            } else if (!sentIndeterminate) {
              sentIndeterminate = true;
              onProgress(null); // unknown size → renderer shows an indeterminate spinner
            }
          }
        });
        response.on('end', () => {
          clearIdle();
          if (settled) return;
          out.end(() => {
            if (settled) return;
            const actual = hash.digest('hex');
            if (digestsEqual(actual, manifest.sha256)) {
              settled = true;
              resolve(dest);
            } else {
              fail(new InstallerDigestMismatchError(`sha256 mismatch: expected ${manifest.sha256}, got ${actual}`, asset));
            }
          });
        });
        response.on('aborted', () => fail(new Error('installer download connection dropped mid-transfer')));
        response.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      });
      request.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      out.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      request.end();
    });
  }

  private registerIpcHandlers(): void {
    ipcMain.handle(IPC.UPDATE_CHECK, async () => {
      if (process.env.NODE_ENV === 'development' || !isUpdaterSupported) {
        return { status: 'not-available' };
      }
      // Not "up to date": nothing was checked. Settings says why (getNotice).
      if (updatesOffForInstance()) return { status: 'disabled' };
      // Don't await — fire and forget, results come via IPC events. A manual
      // press is a one-shot "update now": auto-install once verified.
      this.check(true);
      return { status: 'checking' };
    });

    ipcMain.handle(IPC.UPDATE_INSTALL, async (_event, opts?: unknown) => {
      // Explicit "Restart to install" button (surfaces after a background poll
      // downloaded an update). Shares performInstall with the one-shot path.
      // #1525 — `{ installAnyway: true }` is the "Install anyway" action on
      // the Smart App Control warning: it skips that one check, for this one
      // call. Nothing else about the install changes.
      const installAnyway =
        typeof opts === 'object' && opts !== null && (opts as { installAnyway?: unknown }).installAnyway === true;
      await this.performInstall({ skipSmartAppControlCheck: installAnyway });
    });
  }

  /**
   * Install the LOCAL, already-verified artifact. On Windows: launch the
   * Setup.exe and quit so Squirrel installs against a dead instance. On macOS:
   * hand the verified ZIP to Squirrel.Mac through a loopback feed and let it
   * swap the bundle atomically on quit. Shared by the explicit "Restart to
   * install" button (UPDATE_INSTALL) and the one-shot user-triggered check.
   */
  private async performInstall(
    { skipSmartAppControlCheck = false }: { skipSmartAppControlCheck?: boolean } = {},
  ): Promise<void> {
    if (!isUpdaterSupported) {
      // No in-app installer on this platform — never download/launch an
      // installer built for another OS. The install paths below are
      // unreachable here.
      console.log(`[AutoUpdater] install ignored on ${process.platform} — no in-app installer for this platform.`);
      return;
    }
    // Always, even under the test-only WMUX_UPDATER_ALLOW_SUFFIX: the install
    // replaces whatever lives under this executable's root and takes the
    // daemon down with it, and an instance with its own data is not the copy
    // that may do that.
    if (dataSuffix()) {
      console.log(`[AutoUpdater] install refused: this instance runs with WMUX_DATA_SUFFIX="${dataSuffix()}"`);
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: 'In-app install is off for this instance because it runs with separate data (WMUX_DATA_SUFFIX). Update the installed wmux instead.',
      });
      return;
    }
    // Both guards below used to return with only a console.log. Nothing reached
    // the renderer, so a press that hit one of them looked identical to a press
    // that did nothing at all — which is exactly how a stalled install
    // presented: silent, and silent again on every retry. Every refusal now
    // says so on UPDATE_ERROR, the one channel the UI already renders.
    const tempPath = this.downloadedPath;
    if (!tempPath) {
      console.log('[AutoUpdater] install ignored — no verified installer downloaded yet.');
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: 'No verified installer is ready yet. Check for updates again to download one.',
      });
      return;
    }
    if (this.isInstalling) {
      console.log('[AutoUpdater] install already in progress — ignoring re-entrant call.');
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        code: 'in-progress',
        message: 'An update install is already in progress. If nothing happens, restart wmux and try again.',
      });
      return;
    }
    this.isInstalling = true;

    // Bounded like before-quit's save: a renderer that never answers would
    // otherwise hold isInstalling forever, and every later Install would be
    // refused as "already in progress".
    const win = this.getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isCrashed()) {
      try {
        await requestRendererSessionSave(win.webContents);
        await new Promise(resolve => setTimeout(resolve, 500));
        console.log('[AutoUpdater] Session save triggered before update install');
      } catch {
        console.warn('[AutoUpdater] Could not trigger session save before update');
      }
    }

    // Verify the bytes AGAIN, as late as possible, against the digest they were
    // accepted under. Everything before this happened when the update was
    // FOUND: minutes ago for a background download, potentially days for an
    // adopted artifact — and all of it in a directory any process running as
    // this user can write to. Hashing once and then launching a path is not a
    // check, it is a window; this closes it for both paths at the cost of one
    // read of an already-warm file.
    if (!(await this.verifyArtifactStillMatches(tempPath))) {
      this.isInstalling = false;
      this.downloadedPath = null;
      this.downloadedSha = null;
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: 'The staged installer no longer matches the release it was verified against, so it was not run. Check for updates again to fetch a fresh copy.',
      });
      return;
    }

    if (isDarwin) {
      await this.installDarwin(tempPath);
      return;
    }

    // #866 — Setup.exe is a first-INSTALL program, not an updater: its first
    // action is a recursive delete of the whole install root. Launching it from
    // here and quitting afterwards (what this function used to do) starts that
    // delete while our own processes still hold the tree open, the delete
    // throws, and the install aborts with the root already half-gone: no
    // Update.exe, no stub, no launcher to retry from.
    //
    // That is not a race a faster quit could win. `app.quit()` takes the DETACH
    // branch, which keeps the daemon alive by design, and the daemon's process
    // image IS `<root>\app-X.Y.Z\wmux.exe`. A running image cannot be unlinked
    // on Windows, so the delete is guaranteed to fail while it runs.
    //
    // So the installer is now started by a detached waiter that only proceeds
    // once every process under the install root is confirmed gone AND the root
    // is confirmed unlocked. See installTeardown.ts for why both checks are
    // needed (the pid list cannot close the window in which an agent's MCP host
    // spawns a fresh server into the directory we are about to delete).
    // Packaged-only, and the guard is load-bearing rather than cosmetic. The
    // teardown derives BOTH the image name and the install root from
    // `process.execPath`; in an unpackaged run that is the node/electron binary,
    // so the enumerate-and-kill would target unrelated processes that happen to
    // live under the runtime's directory. (Caught by the unit suite, which lost
    // its own worker to exactly that.) A dev build has no Squirrel install to
    // update anyway.
    if (!app.isPackaged) {
      this.isInstalling = false;
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: 'In-app install is only available in an installed build. Download the latest release manually.',
      });
      return;
    }

    // #1525 — Smart App Control can refuse to run the installer, and that
    // refusal only surfaces in the waiter, AFTER wmux has quit and taken every
    // pane with it. Ask first, while nothing has been torn down yet: if SAC is
    // enforcing and the installer is not validly signed, stay open and say so.
    // The user can still go ahead ("Install anyway" → skipSmartAppControlCheck).
    if (skipSmartAppControlCheck) {
      console.log('[AutoUpdater] Smart App Control check skipped — the user chose to install anyway');
    } else if (await this.smartAppControlWillLikelyBlock(tempPath)) {
      this.isInstalling = false;
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        code: 'smart-app-control',
        message:
          "Windows Smart App Control will likely block this update's installer, so wmux stayed open and nothing was changed. " +
          'Try again in a day or two, or choose Install anyway on the update notice.',
      });
      return;
    }

    const installRoot = resolve(dirname(process.execPath), '..');
    const abortMarkerPath = join(app.getPath('userData'), INSTALL_ABORT_MARKER);
    const readyMarkerPath = join(app.getPath('userData'), INSTALL_READY_MARKER);
    // A stale heartbeat from a previous attempt would make the check below
    // pass without the new waiter ever having run. ENOENT — nothing there to
    // clear — is the expected, common case. Anything else means we cannot
    // prove the marker is gone, so a stale heartbeat could go on to authorize
    // the daemon shutdown and force-kill below for a waiter that never ran
    // this time. That is exactly the failure #1056 exists to catch, so this
    // fails closed instead of falling back to "same as if we had never added
    // the check" (coderabbit, #1057).
    try {
      await unlink(readyMarkerPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.isInstalling = false;
        this.sendToRenderer(IPC.UPDATE_ERROR, {
          status: 'error',
          source: 'install',
          message: 'Could not prepare the installer safely. The update was not started and your installation is unchanged.',
        });
        return;
      }
    }

    // Pre-flight: refuse BEFORE anything is written rather than dying halfway.
    // Budgeted per volume — the staging download and the install root can live
    // on different disks, so one aggregate number would be meaningless.
    const shortfall = freeSpaceShortfall(
      [
        { dir: dirname(tempPath), neededBytes: INSTALL_STAGING_HEADROOM_BYTES },
        { dir: installRoot, neededBytes: INSTALL_ROOT_HEADROOM_BYTES },
      ],
      probeVolume,
    );
    if (shortfall) {
      this.isInstalling = false;
      const needMb = Math.ceil(shortfall.neededBytes / 1024 / 1024);
      const freeMb = Math.floor(shortfall.freeBytes / 1024 / 1024);
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: `Not enough free space on ${shortfall.volume} to install safely: ${needMb} MB needed, ${freeMb} MB free. Nothing was changed.`,
      });
      return;
    }

    // #980 — the WAIT list and the KILL list are different sets on purpose, and
    // conflating them is what broke this path:
    //
    //   wait : everything under the root. Nothing may hold the tree open when
    //          Setup.exe starts, regardless of who is responsible for ending it.
    //   kill : only what nothing else ends — the MCP servers, which run out of
    //          the install root but are owned by agent hosts rather than by us.
    //
    // Our own Electron helpers (renderer, GPU, utility) are the same wmux.exe
    // under the same root, so the old "everything except the daemon" filter
    // force-killed them too — and the very next thing this function does is
    // quit, into a before-quit handler that awaits a session save IN THE
    // RENDERER it had just killed. They exit with `app.quit()`; they stay on the
    // wait list, so sparing them cannot let the installer start early.
    //
    // The daemon is spared for its own, older reason: the full-shutdown branch
    // stops it with daemon.shutdown, which suspends its sessions and flushes
    // their scrollback first. Only the daemon that branch stops is spared,
    // from BOTH kill lists: the one this app is connected to, by the pid
    // recorded at connect. Any other daemon under the root (an orphan,
    // another data dir's daemon) is stopped by nothing, so sparing it would
    // hold the root until the waiter refuses; it stays on a kill list.
    // When that pid is not known:
    //   - connected without one: every daemon-shaped command line is spared,
    //     since one of them is the daemon the shutdown stops and nothing
    //     tells which;
    //   - not connected: the pid file's daemon, or with no pid file a
    //     daemon-shaped command line among our own children (our daemon is
    //     our child when this app spawned it).
    const daemon = this.hooks.getDaemon();
    const survey = collectInstallRootProcesses(installRoot);
    const pids = survey.pids;
    const isDaemon = (p: number): boolean => {
      if (daemon.connected && daemon.connectedPid !== null) return p === daemon.connectedPid;
      if (daemon.connected) return p === daemon.pidFilePid || survey.daemonPids.has(p);
      if (daemon.pidFilePid !== null) return p === daemon.pidFilePid;
      return survey.daemonPids.has(p) && survey.ownTree.has(p);
    };
    const forceKillPids = pids.filter((p) => !isDaemon(p) && !survey.ownTree.has(p));
    // #1084 — the OTHER half of survey.ownTree: pids we spare from the
    // immediate force-kill above because app.quit() is about to ask them to
    // exit on their own, but that is not the same as the daemon's exemption.
    // The daemon is spared because it flushes scrollback; these have nothing
    // left to flush (the session save above already ran) and are only
    // waiting on ordinary window/process teardown. If one hangs anyway — a
    // real machine showed a bare "wmux" process stuck at 0% CPU well past
    // when app.quit() was called — the waiter should not sit out the full
    // INSTALL_LOCK_BUDGET_MS and refuse over it; it can just finish the job.
    const forceKillEligiblePids = pids.filter((p) => !isDaemon(p) && survey.ownTree.has(p));

    // ORDER MATTERS, and it is the reverse of the obvious one.
    //
    // The waiter starts FIRST, while everything is still alive: it captures a
    // handle per pid up front, so it observes the processes we are about to end.
    // Only once it exists do we mutate anything.
    //
    // Doing it the other way round leaves wreckage on the failure path. Both
    // `onInstallRequiresFullShutdown` (a one-way latch — a later ordinary Quit
    // would then tear the daemon down and close every session) and the
    // force-kill are irreversible; if the waiter then failed to spawn we would
    // have killed the user's agent tooling and armed a destructive quit for an
    // install that never happened.
    const waiterPath = spawnInstallWaiter({
      pids,
      setupExePath: tempPath,
      installRoot,
      abortMarkerPath,
      readyMarkerPath,
      lockBudgetMs: INSTALL_LOCK_BUDGET_MS,
      forceKillEligiblePids,
      forceKillGraceMs: OWN_TREE_FORCE_KILL_GRACE_MS,
      // The waiter hashes the installer once more right before starting it.
      // Never empty here (verifyArtifactStillMatches refuses without it); an
      // empty one would make the waiter build fail closed.
      setupSha256: this.downloadedSha ?? '',
      // #1341 — stamp the marker with what we are installing, so the version
      // that boots out of it can tell "this install finished" from "the waiter
      // has not cleared the marker yet". Empty when the artifact was adopted
      // with no release info; the marker then behaves as it did before.
      targetVersion: normalizeVersion(this.pendingUpdate?.name ?? '') || undefined,
    });
    if (!waiterPath) {
      // No waiter means no safe way to start the installer. Falling back to
      // launching it directly is exactly the bug — refuse instead, with nothing
      // killed and no quit state armed.
      this.isInstalling = false;
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: 'Could not prepare the installer safely. The update was not started and your installation is unchanged.',
      });
      return;
    }

    // #1056 — confirm the waiter's PowerShell process actually ran its first
    // line before doing anything that cannot be walked back. A real machine
    // showed the spawned process go completely silent, with none of the abort
    // paths in the script ever reached — nothing here proves WHY (see
    // installTeardown.ts for the leading theory), only THAT it happened, which
    // is enough to stop before the daemon shutdown and the force-kill below
    // instead of quitting into a hang nothing can explain afterward.
    const waiterAlive = await waitForWaiterHeartbeat(readyMarkerPath, WAITER_HEARTBEAT_BUDGET_MS);
    if (!waiterAlive) {
      this.isInstalling = false;
      console.error(`[AutoUpdater] waiter=${waiterPath} never signaled it started — refusing to quit`);
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: 'The installer did not start. The update was not started and your installation is unchanged. Please try again.',
      });
      return;
    }

    // Committed now: bring a daemon that runs from the install root down
    // gracefully (it flushes scrollback), leave one with its own copy running,
    // and force-kill what nothing else owns — the MCP servers belong to agent
    // hosts, so a quit leaves them holding the tree open forever.
    // Asked again: another daemon may have connected while the waiter started.
    const keepsDaemon = daemonOutlivesInstall(this.hooks.getDaemon(), pids);
    if (!keepsDaemon) this.hooks.onInstallRequiresFullShutdown();
    const killed = terminatePids(forceKillPids);

    // Which path ran, and against what — the first question anyone asks when an
    // update goes wrong, and the log is the only place to answer it from.
    console.log(
      `[AutoUpdater] install handoff: waiter=${waiterPath} watching ${pids.length} process(es) under ${installRoot}; ` +
      `force-killed ${killed.length}/${forceKillPids.length} foreign, ` +
      `${survey.ownTree.size} of our own left to app.quit(), ` +
      (keepsDaemon
        ? `daemon pid ${daemon.connectedPid} runs from its own copy and stays up`
        : `daemon pid ${pids.filter(isDaemon).join(',') || 'not found'} left to the graceful shutdown`),
    );

    // The new version decides whether it can work with the daemon left running
    // (shared/daemon/daemonCompat.ts); if not, it ends it at its first start.
    console.log(keepsDaemon
      ? '[AutoUpdater] quitting for install — the daemon and its panes keep running'
      : '[AutoUpdater] quitting for install — the daemon goes down with us so the installer runs against a dead tree');
    app.quit();
    this.armInstallQuitWatchdog(abortMarkerPath);
  }

  /**
   * #1525 — true only when Smart App Control is enforcing AND the installer's
   * Authenticode status is not Valid. Fails OPEN: a probe that errors or times
   * out logs one line and answers false, so the install proceeds exactly as it
   * did before this check existed.
   */
  private async smartAppControlWillLikelyBlock(installerPath: string): Promise<boolean> {
    try {
      const verdict = await assessSmartAppControlBlock(installerPath);
      if (verdict.likelyBlocked) {
        console.warn(
          `[AutoUpdater] Smart App Control is enforcing (state ${verdict.sacState}) and the installer signature is ` +
          `${verdict.signatureStatus} — holding the install instead of quitting into a blocked installer`,
        );
      }
      return verdict.likelyBlocked;
    } catch (err) {
      console.warn(
        '[AutoUpdater] Smart App Control check failed — proceeding with the install:',
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  /**
   * #980 — `app.quit()` is a request, and on this path nothing else notices when
   * it is refused.
   *
   * Everything downstream assumes we die: the waiter is blocked on our own
   * process handles, so a surviving wmux holds the install root open until the
   * lock budget expires and the installer is refused. Meanwhile `isInstalling`
   * stays latched — it is deliberately never cleared on the success path,
   * because on the success path there is no process left to clear it in — so
   * every retry answers "an update install is already in progress" and the UI
   * keeps offering an "Install now" that can no longer do anything. That
   * combination is what turned one failed install into a permanently stuck
   * updater in the field, recoverable only by restarting the app by hand.
   *
   * Still being here at the deadline IS the failure signal. Report it, and
   * unlatch so the next attempt is at least possible. No attempt is made to
   * put the app back together: unlike the macOS path, by this point
   * `before-quit` has already stopped the pipe server, destroyed the tray and
   * disposed the IPC handlers, so "recovery" would hand the user a hollow
   * window. Say what happened and name the restart instead of pretending.
   */
  private armInstallQuitWatchdog(abortMarkerPath: string): void {
    const timer = setTimeout(() => {
      // The waiter may already have refused and left a reason; prefer it over
      // our own guess, since it knows WHICH process would not let go.
      const reason = readAbortMarker(abortMarkerPath);
      this.isInstalling = false;
      console.error(
        `[AutoUpdater] still running ${INSTALL_QUIT_WATCHDOG_MS}ms after quitting for install — ` +
        `the installer never started${reason ? ` (${reason})` : ''}`,
      );
      this.sendToRenderer(IPC.UPDATE_ERROR, {
        status: 'error',
        source: 'install',
        message: reason
          ? `The update did not install (${reason}). Your current version is unchanged — restart wmux and try again.`
          : 'The update did not install: wmux could not shut down to let the installer run. Your current version is unchanged — restart wmux and try again.',
      });
    }, INSTALL_QUIT_WATCHDOG_MS);
    // A healthy quit is long gone before this fires, and an unref'd timer must
    // never be the reason the process stays up.
    timer.unref();
  }

  /**
   * macOS install: Squirrel.Mac refuses `file://` feeds, so serve the verified
   * ZIP from 127.0.0.1 under a random token path and point the built-in
   * autoUpdater at it. Squirrel stages the new bundle and swaps it atomically
   * during quitAndInstall; the daemon is detached, so sessions survive the
   * relaunch exactly like on Windows.
   *
   * Fail-closed: any Squirrel error (most commonly "code signature" on a local
   * unsigned build) tears the feed down, clears the install guard, and surfaces
   * UPDATE_ERROR instead of leaving the UI stuck mid-install.
   *
   * Two phases, each with its own deadline, because they fail differently:
   *
   *   setFeedURL ─> checkForUpdates ─── staging (Squirrel downloads + unpacks
   *        │                            120 MB over loopback) ──> update-downloaded
   *        └── arm STAGING deadline ────────────────────────────────┐
   *                                                                 │ (cleared)
   *                        onBeforeInstallQuit ─> quitAndInstall ────┤
   *                             └── arm HANDOFF deadline ───┐        │
   *                                                         ▼        ▼
   *                                      still alive? ─> unwind   process exits
   *                                      (abort quit, restore window, report)
   *
   * The quit is prepared as late as possible — immediately before
   * quitAndInstall, not before staging. Staging can legitimately take minutes on
   * a slow disk or behind antivirus, and a tight deadline covering it would abort
   * healthy updates; it also keeps the app in the dangerous "quitting" state
   * (windows closable, broker stopped) for the shortest possible window.
   *
   * Every exit from an attempt runs through settleAttempt(), which detaches the
   * Squirrel listeners. Without that, a late event from a torn-down attempt can
   * re-enter — a stray 'error' double-reports, and a stray 'update-downloaded'
   * calls quitAndInstall AFTER the abort restored the quit flag, re-creating the
   * exact hang this fix exists to remove.
   */
  private async installDarwin(zipPath: string): Promise<void> {
    const feed = new LocalUpdateFeed();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let quitPrepared = false;
    let settled = false;

    const armDeadline = (ms: number, onExpiry: () => void) => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; onExpiry(); }, ms);
    };

    /** Terminal for this attempt: no Squirrel callback may act after this. */
    const settleAttempt = () => {
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      autoUpdater.removeAllListeners('update-downloaded');
      autoUpdater.removeAllListeners('error');
      void feed.stop();
    };

    const failInstall = (message: string) => {
      if (settled) return; // already reported — a late Squirrel event, ignore it
      settleAttempt();
      // Order matters: put the app back within reach BEFORE reporting, or the
      // error lands on a process the user cannot bring to the front. The hook
      // resolves once its window can actually receive IPC — a freshly created
      // window has no listeners attached until its renderer has loaded, and
      // sending into it early would drop the error and keep the UI silent.
      const reachable = quitPrepared
        ? (() => {
          quitPrepared = false;
          try {
            return Promise.resolve(this.hooks.onInstallQuitAborted());
          } catch (err) {
            console.error('[AutoUpdater] onInstallQuitAborted threw — app may need a manual restart:', err);
            return Promise.resolve();
          }
        })()
        : Promise.resolve();

      this.isInstalling = false; // let the user retry
      console.error('[AutoUpdater] macOS install failed (fail-closed):', message);
      void reachable
        .catch((err) => { console.error('[AutoUpdater] install-quit abort failed:', err); })
        .then(() => { this.sendToRenderer(IPC.UPDATE_ERROR, { status: 'error', source: 'install', message }); });
    };

    try {
      const { feedUrl } = await feed.start(zipPath);
      autoUpdater.removeAllListeners('update-downloaded');
      autoUpdater.removeAllListeners('error');
      autoUpdater.on('update-downloaded', () => {
        if (settled) return; // late event from an attempt that already failed
        console.log('[AutoUpdater] Squirrel.Mac staged the verified update — restarting to install (sessions persist in the daemon)');
        // The ZIP and downloadedPath are deliberately KEPT here (#1058
        // review F2): if the handoff deadline below fires, failInstall
        // unlatches and the re-offered Install button must find a verified
        // installer — nulling the path first made that retry answer "No
        // verified installer is ready yet" and forced a fresh ~150 MB
        // download on the exact platform the tagged-error fix targets. On
        // success this process is gone before any cleanup could run; the
        // leftover temp ZIP is reclaimed by the next boot sweep (its
        // version then equals the running one, so the 24h floor applies,
        // not the 7-day pending hold).

        // Let the windows close (the hide-to-tray intercept would otherwise
        // cancel the close quitAndInstall waits on), then deadline the handoff:
        // from here Squirrel owns terminating us, and if it does not, ShipIt
        // waits forever on a process that will never exit.
        quitPrepared = true;
        const handOff = () => {
          if (settled) return; // the attempt failed while the preparation ran
          armDeadline(INSTALL_HANDOFF_TIMEOUT_MS, () => {
            failInstall(
              `The update was downloaded and verified, but installing it did not restart wmux within ${Math.round(INSTALL_HANDOFF_TIMEOUT_MS / 1000)}s. ` +
              `Quit wmux completely and try again, or install the latest release manually from https://github.com/${REPO}/releases`,
            );
          });
          autoUpdater.quitAndInstall();
        };
        const prepared = this.hooks.onBeforeInstallQuit();
        if (!prepared) {
          handOff();
          return;
        }
        // Bounded: a preparation that never settles must not hold the install.
        let capTimer: ReturnType<typeof setTimeout> | undefined;
        void Promise.race([
          prepared.catch((err: unknown) => { console.error('[AutoUpdater] install-quit preparation failed — installing anyway:', err); }),
          new Promise<void>((resolve) => { capTimer = setTimeout(resolve, INSTALL_PREPARE_CAP_MS); }),
        ]).then(() => {
          clearTimeout(capTimer);
          handOff();
        });
      });
      autoUpdater.on('error', (err: Error) => {
        failInstall(this.describeDarwinInstallError(err));
      });

      armDeadline(INSTALL_STAGING_TIMEOUT_MS, () => {
        failInstall(
          `The update was downloaded and verified, but macOS did not finish preparing it within ${Math.round(INSTALL_STAGING_TIMEOUT_MS / 60_000)} minutes. ` +
          `Try again, or install the latest release manually from https://github.com/${REPO}/releases`,
        );
      });
      autoUpdater.setFeedURL({ url: feedUrl, serverType: 'json' });
      autoUpdater.checkForUpdates();
    } catch (err) {
      // setFeedURL throws synchronously on an unsigned/ad-hoc-signed build.
      failInstall(this.describeDarwinInstallError(err));
    }
  }

  /**
   * Squirrel.Mac hard-requires a Developer ID signature; a locally-made
   * unsigned build can never self-update. Say so instead of leaking a raw
   * "Could not get code signature" string the user cannot act on.
   */
  private describeDarwinInstallError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    if (/code sign/i.test(raw)) {
      return `This build is not code-signed, so it cannot update itself. Download the latest DMG from https://github.com/${REPO}/releases and install it manually. (${raw})`;
    }
    return `Update could not be installed: ${raw}`;
  }

  private sendToRenderer(channel: string, data: Record<string, unknown>): void {
    const win = this.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, data);
    }
  }
}
