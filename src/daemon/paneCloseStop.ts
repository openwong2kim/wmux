// A pane close stops the processes the pane started (the shell's tree), as a
// terminal does, unless "Keep background processes when a pane closes" is on.
//
// Every close the daemon is told about reads the setting here: the app's pane,
// tab and workspace closes and a web or phone DELETE alike. The tree is taken
// before the PTY is destroyed (verifiedTreeKill.captureProcessTree, with the
// shell's recorded start time as its identity), SIGHUP and SIGTERM go out
// before the close answers, and the rest (a grace, then SIGKILL of what is
// left and of anything it started) runs after. A process that ignores SIGHUP
// (nohup) is left running, with its subtree.
//
// Left alone, by construction: a process already re-parented away from the
// shell before the close (setsid or a double fork that exited), the leftovers
// of a shell that had already exited, the Linux side of a WSL pane, and a pane
// whose shell start time was never recorded (nothing confirms its pid).

import {
  captureProcessTree,
  recordedRootMatcher,
  recordedStartOf,
  treeKillRefusal,
  SPARED_REASON,
  type CapturedTree,
  type VerifiedTreeKillResult,
} from './automation/verifiedTreeKill';
import { readPaneCloseSettings, type PaneCloseSettings } from '../shared/paneCloseSettings';
import type { DaemonDestroySessionParams, DaemonDestroySessionTree } from '../shared/rpc';

export interface PaneCloseMeta {
  pid: number;
  state: string;
  pidCreatedAtFt?: string;
  pidStartTime?: string;
  pidStartKernel?: string;
}

type Log = (level: 'info' | 'warn', message: string) => void;

export interface PaneCloseStopDeps {
  log: Log;
  /** Defaults to verifiedTreeKill.captureProcessTree. */
  capture?: typeof captureProcessTree;
  /** Defaults to the setting saved in pane-close.json. */
  initial?: PaneCloseSettings;
  /** Defaults to process.platform. */
  platform?: NodeJS.Platform;
}

/** A running pane whose processes a close leaves running on purpose, and why. */
export interface PaneCloseKept {
  kept: string;
}

export interface PaneCloseStopper {
  /** The app's push (`daemon.paneClose.set`). */
  set(settings: PaneCloseSettings): void;
  keepBackgroundProcesses(): boolean;
  /** Before the PTY is destroyed: the tree to stop; `kept` when a running
   *  pane's processes are left running (keep is on, or its shell cannot be
   *  identified), or are stopped natively (Windows); null when the pane is
   *  not running. */
  capture(id: string, meta: PaneCloseMeta | undefined): Promise<CapturedTree | PaneCloseKept | null>;
  /** After the destroy: SIGHUP and SIGTERM now; `finished` ends once the
   *  rest of the stop has. Neither rejects. */
  stop(id: string, tree: CapturedTree): Promise<{ finished: Promise<VerifiedTreeKillResult> }>;
}

export function createPaneCloseStopper(deps: PaneCloseStopDeps): PaneCloseStopper {
  const capture = deps.capture ?? captureProcessTree;
  const platform = deps.platform ?? process.platform;
  let keep = (deps.initial ?? readPaneCloseSettings()).keepBackgroundProcesses;
  return {
    set: (settings) => {
      keep = settings.keepBackgroundProcesses === true;
    },
    keepBackgroundProcesses: () => keep,
    capture: async (id, meta) => {
      if (!meta || (meta.state !== 'attached' && meta.state !== 'detached') || !(meta.pid > 0)) return null;
      if (keep) return { kept: 'the pane was closed with "Keep background processes" on' };
      // On Windows the terminal core stops the pane's job itself when the PTY
      // closes (pane_stop_win.rs): windowed programs and their children are
      // left running, the rest is stopped after the grace. Nothing here
      // verifies it, so a waiting kill reports it as unverified.
      if (platform === 'win32') return { kept: "on Windows the pane's processes are stopped by the terminal core, and windowed programs are left running" };
      if (treeKillRefusal(meta, platform)) {
        deps.log('info', `[lifecycle] closed pane ${id}: its processes were not stopped (the shell's start time is unknown)`);
        return { kept: "the pane's shell start time is unknown, so its processes were not stopped" };
      }
      return capture(meta.pid, {
        rootIsOurs: recordedRootMatcher(meta.pid, recordedStartOf(meta), (msg) => deps.log('warn', `[pane-close] ${msg}`), meta.pidStartKernel),
      });
    },
    stop: async (id, tree) => {
      let finish: () => Promise<VerifiedTreeKillResult>;
      try {
        ({ finish } = await tree.terminate());
      } catch (err) {
        tree.release();
        deps.log('warn', `[lifecycle] closed pane ${id}: stopping its processes failed: ${String(err)}`);
        return { finished: Promise.resolve<VerifiedTreeKillResult>({ ok: false, killed: [], survivors: [{ pid: tree.rootPid, reason: String(err), unverified: true }] }) };
      }
      const finished = finish().then(
        (result) => {
          // The shell is the PTY's to end; the count is what it started.
          const stopped = result.killed.filter((pid) => pid !== tree.rootPid).length;
          const all = result.ok ? [] : result.survivors;
          const spared = all.filter((s) => s.reason === SPARED_REASON).length;
          const failed = all.filter((s) => s.reason !== SPARED_REASON);
          const left = spared > 0 ? `, ${spared} left running (nohup)` : '';
          const notExited = failed.length > 0 ? `; did not exit: ${failed.map((s) => `${s.pid} (${s.reason})`).join(', ')}` : '';
          deps.log(failed.length === 0 ? 'info' : 'warn', `[lifecycle] closed pane ${id}: ${stopped} process${stopped === 1 ? '' : 'es'} stopped${left}${notExited}`);
          return result;
        },
        (err: unknown) => {
          deps.log('warn', `[lifecycle] closed pane ${id}: stopping its processes failed: ${String(err)}`);
          return { ok: false as const, killed: [], survivors: [{ pid: tree.rootPid, reason: String(err), unverified: true as const }] };
        },
      );
      return { finished };
    },
  };
}

/** The destroy a close sends (main's pty:dispose, a web or phone DELETE): the
 *  daemon's setting decides whether the tree is stopped. */
export function paneCloseParams(id: string): { id: string; stopTree: true } {
  return { id, stopTree: true };
}

/**
 * One close: the tree taken first (while the shell still runs), then the
 * destroy, then the stop's signals. `stopping` ends with the rest of the stop,
 * and is what a `killTree` destroy waiting on this close is told: when a
 * running pane's processes were left on purpose, that they may still run (an
 * unverified survivor), never that everything exited. A destroy that throws
 * kills nothing: the capture is released (its tree resumes) and the error
 * propagates.
 */
export async function closePaneWithStop(
  stopper: PaneCloseStopper,
  id: string,
  meta: PaneCloseMeta | undefined,
  destroy: () => void,
): Promise<{ stopping?: Promise<VerifiedTreeKillResult> }> {
  const taken = await stopper.capture(id, meta);
  const tree = taken && 'kept' in taken ? null : taken;
  try {
    destroy();
  } catch (err) {
    tree?.release();
    throw err;
  }
  if (taken && 'kept' in taken) {
    return { stopping: Promise.resolve<VerifiedTreeKillResult>({ ok: false, killed: [], survivors: [{ pid: meta?.pid ?? 0, reason: taken.kept, unverified: true }] }) };
  }
  if (!tree) return {};
  return { stopping: (await stopper.stop(id, tree)).finished };
}

/**
 * `daemon.destroySession`, one tree operation per pane at a time: a `killTree`
 * kill (#2388) or a close's stop, from its capture to its end. Any destroy of
 * a pane with one under way waits for it, and a `killTree` one then gets that
 * operation's tree rather than finding no session (a caller about to delete
 * the pane's folder must see what is still running). A session made under
 * the id since is another pane and is destroyed as asked.
 */
export function createDestroyGate(deps: {
  exists(id: string): boolean;
  destroyNow(p: DaemonDestroySessionParams, onStopping?: (stopping: Promise<DaemonDestroySessionTree>) => void): Promise<unknown>;
}): (params: Record<string, unknown>) => Promise<unknown> {
  const inFlight = new Map<string, Promise<DaemonDestroySessionTree | undefined>>();
  const track = (id: string, op: Promise<DaemonDestroySessionTree | undefined>): void => {
    inFlight.set(id, op);
    void op.finally(() => { if (inFlight.get(id) === op) inFlight.delete(id); });
  };
  return async (params) => {
    const p = params as unknown as DaemonDestroySessionParams;
    // A loop: another destroy may start an operation while this one waits.
    for (let running = inFlight.get(p.id); running; running = inFlight.get(p.id)) {
      const tree = await running;
      if (!deps.exists(p.id)) return p.killTree === true ? { ok: true, tree: tree ?? { ok: true, killed: [] } } : { ok: true };
    }
    if (p.killTree === true) {
      const run = deps.destroyNow(p);
      track(p.id, run.then((reply) => (reply as { tree?: DaemonDestroySessionTree }).tree, () => undefined));
      return run;
    }
    if (p.stopTree !== true) return deps.destroyNow(p);
    let settle!: (tree: DaemonDestroySessionTree | undefined) => void;
    track(p.id, new Promise((resolve) => { settle = resolve; }));
    let started = false;
    try {
      return await deps.destroyNow(p, (stopping) => { started = true; void stopping.then(settle, () => settle(undefined)); });
    } finally {
      // No stop started (keep on, nothing to take, or the destroy threw).
      if (!started) settle(undefined);
    }
  };
}
