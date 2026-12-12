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
 * Elsewhere, and with a core that predates the contract, both are no-ops.
 */
import { loadNativeTerminalCore } from '../shared/nativeTerminalCore';

export const PANE_STOP_CAPABILITY = 'pane-stop-v1';

export interface PaneStopNative {
  setPaneCloseKeep(keep: boolean): void;
  disarmPaneJobs(): { cleared: number; refused: number };
}

export interface NativePaneStop {
  setKeep(keep: boolean): void;
  disarm(): void;
}

export function createNativePaneStop(opts: {
  log: (level: 'info' | 'warn', message: string) => void;
  platform?: NodeJS.Platform;
  /** Tests inject a fake. Defaults to the terminal core; null when it lacks the contract. */
  load?: () => PaneStopNative | null;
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
  };
}
