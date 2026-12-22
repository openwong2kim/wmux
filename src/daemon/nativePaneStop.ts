/**
 * #3768 — on Windows a pane's stop runs in the terminal core, in the PTY's
 * close and in its shell's exit (core/wmux-term/src/pane_stop_win.rs): it
 * leaves windowed programs and their children running and stops the rest
 * after a grace. The core has no caller to ask when a shell exits on its own,
 * so the daemon hands it two things:
 * - the "Keep background processes when a pane closes" setting, at start and
 *   on every change (keep on ends only the shell);
 * - a clean exit's disarm (#2398, paneJob.ts): every live pane job stops
 *   ending its processes when its last handle closes, and later stops end
 *   only the shell. Synchronous, at the moment the exit is decided, so no
 *   kill budget can cut it short.
 * At start it also starts the pane reaper (#3776, pane_reaper_win.rs): the
 * packaged `wmux-native pane-reaper`, which holds a copy of each pane's job
 * so the job is not closed by the daemon's handles alone. If the daemon
 * crashes or is ended, the reaper stops each pane as a close does (windowed
 * programs stay) and follows the keep setting. The core starts it
 * outside the daemon's jobs, hands it each pane, starts it again if it ends,
 * and tells it to exit on the disarm. Without the binary (a build that ships
 * none) the daemon runs without it, as before.
 * Elsewhere, and with a core that predates the contract, all are no-ops.
 */
import fs from 'node:fs';
import { nativeHelperCandidates } from '../shared/nativeHelper';
import { loadNativeTerminalCore } from '../shared/nativeTerminalCore';

export const PANE_STOP_CAPABILITY = 'pane-stop-v1';

export interface PaneStopNative {
  setPaneCloseKeep(keep: boolean): void;
  disarmPaneJobs(): { cleared: number; refused: number };
  /** pane-reaper-v1: a promise, or the result itself from an older core. */
  startPaneReaper?(exe: string): Promise<{ pid: number; brokeAway: boolean }> | { pid: number; brokeAway: boolean };
}

export interface NativePaneStop {
  setKeep(keep: boolean): void;
  disarm(): void;
  /**
   * Once, after paneJob.enter(). Returns at once: the reaper's process is
   * created off the daemon's thread, since a scanner holding a freshly
   * written exe can delay that for seconds, and its outcome is logged.
   */
  startReaper(): void;
}

/**
 * Where a packaged app keeps `wmux-native.exe`, in order: resources/native-hooks/
 * by `process.resourcesPath` where it is set, else beside the daemon bundle
 * (resources/daemon-bundle/, the daemon's own directory), as nativeCorePath
 * finds the core.
 */
export function reaperExeCandidates(dirname: string, resources: string | undefined): string[] {
  return nativeHelperCandidates(dirname, resources, 'win32');
}

/** The packaged `wmux-native.exe`, or null in a build that ships none. */
export function packagedReaperExe(
  dirname: string = __dirname,
  resources: string | undefined = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  return reaperExeCandidates(dirname, resources).find((exe) => fs.existsSync(exe)) ?? null;
}

export function createNativePaneStop(opts: {
  log: (level: 'info' | 'warn', message: string) => void;
  platform?: NodeJS.Platform;
  /** Tests inject a fake. Defaults to the terminal core; null when it lacks the contract. */
  load?: () => PaneStopNative | null;
  /** The reaper binary. Defaults to the packaged one. */
  reaperExe?: () => string | null;
}): NativePaneStop {
  const platform = opts.platform ?? process.platform;
  const load = opts.load ?? (() => loadNativeTerminalCore(PANE_STOP_CAPABILITY) as unknown as PaneStopNative);
  let native: PaneStopNative | null | undefined;
  const get = (): PaneStopNative | null => {
    if (platform !== 'win32') return null;
    if (native !== undefined) return native;
    try {
      native = load();
    } catch (err) {
      native = null;
      opts.log('warn', `[pane-stop] the terminal core cannot stop pane jobs (${err instanceof Error ? err.message : String(err)}); a pane close ends every process it started`);
    }
    return native;
  };
  return {
    setKeep(keep) {
      try {
        get()?.setPaneCloseKeep(keep);
      } catch (err) {
        opts.log('warn', `[pane-stop] setting keep threw: ${String(err)}`);
      }
    },
    disarm() {
      const n = get();
      if (!n) return;
      try {
        const { cleared, refused } = n.disarmPaneJobs();
        if (refused > 0) opts.log('warn', `[pane-stop] ${refused} pane job(s) could not be disarmed; their programs end with the daemon`);
        else opts.log('info', `[pane-stop] ${cleared} pane job(s) disarmed for a clean exit`);
      } catch (err) {
        opts.log('warn', `[pane-stop] disarming pane jobs threw: ${String(err)}`);
      }
    },
    startReaper() {
      const n = get();
      if (!n?.startPaneReaper) return;
      const exe = (opts.reaperExe ?? packagedReaperExe)();
      if (!exe) {
        opts.log('info', '[pane-stop] no wmux-native in this build: pane programs end with a crashed daemon');
        return;
      }
      const start = n.startPaneReaper.bind(n);
      void new Promise<{ pid: number; brokeAway: boolean }>((resolve) => resolve(start(exe))).then(
        ({ pid, brokeAway }) => {
          if (brokeAway) opts.log('info', `[pane-stop] pane reaper ${pid} started`);
          else opts.log('warn', `[pane-stop] pane reaper ${pid} started inside the daemon's job, which refuses breakaway: it ends with the daemon`);
        },
        (err: unknown) => {
          opts.log('warn', `[pane-stop] the pane reaper could not start (${err instanceof Error ? err.message : String(err)}); pane programs end with a crashed daemon`);
        },
      );
    },
  };
}
