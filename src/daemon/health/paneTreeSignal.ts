// Pause, resume and stop one pane's process tree (POSIX). Pure: the process
// table, the per-pid reads, the signal and the clock are passed in.
//
// Which pids. The tree attributePaneTrees finds: the pane's shell, every
// descendant, and detached processes on the pane's terminal. Pids are walked
// and signalled one by one, never by process group: each job has its own
// group, and an agent starts tools in new groups or sessions.
//
// Order (measured with zsh under a real terminal):
//   - Pause stops the shell FIRST, then the rest top-down. Stopping only the
//     job lets the shell see it stop: it prints "suspended", takes the
//     terminal back and runs the rest of the command line, and after a
//     continue the job is in the background and stops again on its first
//     read of the terminal.
//   - Resume continues every other process first and the shell LAST. A
//     shell continued first sees its stopped job the same way. If any other
//     continue could not be sent, the shell stays stopped.
//
// Identity. Every pid is recorded with its kernel start time when it is
// captured, and that start is read again right before each signal: a pid
// that now names another process is skipped. A process that was already
// stopped when the pause began (a job the user stopped with Ctrl+Z) is
// recorded as such, never stopped by us and never continued by Resume.
//
// Stop ends everything under the shell (the shell, the pane and its
// scrollback stay): SIGTERM, then SIGCONT so a stopped process can act on
// it, a grace, then SIGKILL for what still runs as the same process. A pane
// that was paused gets its shell continued last.

import { sameKernelStart } from '../../shared/processStartTime';
import type { ProcessRunState } from './processState';
import {
  attributePaneTrees,
  selfAndAncestors,
  type PaneRoot,
  type TreeRow,
} from './paneTreeUsage';

export type PausedRole = 'root' | 'child' | 'detached';

export interface PausedEntry {
  pid: number;
  startKernel: string;
  role: PausedRole;
  /** Already stopped when the pause began: never signalled by the pause or Resume. */
  preStopped?: true;
}

/** One paused tree, as persisted (paused-trees.json). Keyed by the shell's
 *  pid and start: a session id outlives a crash and a recovered pane is a new
 *  shell, which must never inherit the old record. */
export interface PausedRecord {
  sessionId: string;
  rootPid: number;
  rootStartKernel: string;
  at: number;
  /** In pause order: the shell first, then top-down, then detached processes. */
  entries: PausedEntry[];
}

export interface SignalDeps {
  /** One fresh process table, or null when it cannot be read. */
  readTable: () => Promise<TreeRow[] | null>;
  startOf: (pid: number) => string | null;
  /** A process's run state; null when it cannot be read. */
  state: (pid: number) => ProcessRunState | null;
  /** process.kill; throws ESRCH for a process that is gone. */
  kill: (pid: number, signal: NodeJS.Signals | 0) => void;
  selfPid: number;
  ownUid: number | null;
  uidOf?: (pid: number) => number | null;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export type TreeActionCode =
  | 'unverified_root'
  | 'root_changed'
  | 'unverified'
  | 'protected_in_tree'
  | 'shell_not_stopped'
  | 'resume_partial'
  | 'still_running';

export type PauseResult = { ok: true; record: PausedRecord } | { ok: false; code: TreeActionCode };

/** Rescans after the first stop round: a child forked before its parent stopped. */
export const PAUSE_RESCAN_ROUNDS = 3;
/** How long the shell may take to read as stopped before its tree is touched. */
export const SHELL_STOP_WAIT_MS = 500;
const POLL_MS = 25;
export const STOP_GRACE_MS = 5_000;

const same = (deps: Pick<SignalDeps, 'startOf'>, e: { pid: number; startKernel: string }): boolean =>
  sameKernelStart(deps.startOf(e.pid), e.startKernel) === true;
/** The same process, and not a zombie (an exited process its stopped parent cannot reap yet). */
const running = (deps: Pick<SignalDeps, 'startOf' | 'state'>, e: { pid: number; startKernel: string }): boolean =>
  same(deps, e) && deps.state(e.pid) !== 'zombie';

function send(deps: SignalDeps, pid: number, signal: NodeJS.Signals): boolean {
  try {
    deps.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** The tree in pause order, or why it cannot be paused. */
function treeOf(rows: TreeRow[], root: PaneRoot & { startKernel: string }, deps: SignalDeps):
  { pids: number[]; detached: number } | { code: TreeActionCode } {
  const protectedPids = selfAndAncestors(rows, deps.selfPid);
  // A protected pid below the shell means a table that cannot be trusted: refuse, never part-act.
  const children = new Map<number, number[]>();
  for (const r of rows) {
    const list = children.get(r.ppid);
    if (list) list.push(r.pid);
    else children.set(r.ppid, [r.pid]);
  }
  const seen = new Set<number>([root.pid]);
  for (const stack = [root.pid]; stack.length > 0;) {
    for (const c of children.get(stack.pop() as number) ?? []) {
      if (seen.has(c)) continue;
      if (protectedPids.has(c)) return { code: 'protected_in_tree' };
      seen.add(c);
      stack.push(c);
    }
  }
  const [tree] = attributePaneTrees(rows, [root], {
    startOf: deps.startOf,
    memoryOf: () => 0,
    protectedPids,
    ownUid: deps.ownUid,
    ...(deps.uidOf ? { uidOf: deps.uidOf } : {}),
  });
  if (!tree || tree.usage.unverifiedRoot) return { code: 'root_changed' };
  return { pids: tree.pids, detached: tree.usage.detached };
}

function entriesFor(pids: number[], detached: number, rows: TreeRow[], deps: SignalDeps, skip: ReadonlySet<number>): PausedEntry[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const firstDetached = pids.length - detached;
  const out: PausedEntry[] = [];
  pids.forEach((pid, i) => {
    if (skip.has(pid)) return;
    const startKernel = deps.startOf(pid);
    if (!startKernel) return; // no identity, no signal
    const role: PausedRole = i === 0 ? 'root' : i >= firstDetached ? 'detached' : 'child';
    const preStopped = role !== 'root' && (byPid.get(pid)?.stopped === true || deps.state(pid) === 'stopped');
    out.push({ pid, startKernel, role, ...(preStopped ? { preStopped: true as const } : {}) });
  });
  return out;
}

/**
 * Pause the pane's tree. `persist` is called with the record before the first
 * signal and again whenever a rescan adds a process, so a daemon that dies
 * mid-pause leaves a record naming everything it may have stopped.
 */
export async function pauseTree(
  sessionId: string,
  root: PaneRoot,
  deps: SignalDeps,
  persist: (record: PausedRecord) => Promise<void>,
): Promise<PauseResult> {
  if (!root.startKernel) return { ok: false, code: 'unverified_root' };
  const verifiedRoot = { ...root, startKernel: root.startKernel };
  const rows = await deps.readTable().catch(() => null);
  if (!rows) return { ok: false, code: 'unverified' };
  if (sameKernelStart(deps.startOf(root.pid), root.startKernel) !== true) return { ok: false, code: 'root_changed' };
  const found = treeOf(rows, verifiedRoot, deps);
  if ('code' in found) return { ok: false, code: found.code };

  const record: PausedRecord = {
    sessionId,
    rootPid: root.pid,
    rootStartKernel: root.startKernel,
    at: deps.now(),
    entries: entriesFor(found.pids, found.detached, rows, deps, new Set()),
  };
  if (record.entries[0]?.role !== 'root') return { ok: false, code: 'root_changed' };
  await persist(record);

  // The shell first, and wait until it reads as stopped: before that it can
  // still observe a stopped child.
  if (!same(deps, record.entries[0]) || !send(deps, root.pid, 'SIGSTOP')) return { ok: false, code: 'root_changed' };
  const deadline = deps.now() + SHELL_STOP_WAIT_MS;
  while (deps.state(root.pid) !== 'stopped') {
    if (!same(deps, record.entries[0])) return { ok: false, code: 'root_changed' };
    if (deps.now() >= deadline) {
      if (same(deps, record.entries[0])) send(deps, root.pid, 'SIGCONT');
      return { ok: false, code: 'shell_not_stopped' };
    }
    await deps.sleep(POLL_MS);
  }

  const stopAll = (entries: PausedEntry[]): void => {
    for (const e of entries) {
      if (e.role === 'root' || e.preStopped || !same(deps, e)) continue;
      send(deps, e.pid, 'SIGSTOP');
    }
  };
  stopAll(record.entries);

  for (let round = 0; round < PAUSE_RESCAN_ROUNDS; round++) {
    const again = await deps.readTable().catch(() => null);
    if (!again) break;
    const tree = treeOf(again, verifiedRoot, deps);
    if ('code' in tree) break;
    const known = new Set(record.entries.map((e) => e.pid));
    const added = entriesFor(tree.pids, tree.detached, again, deps, known);
    if (added.length === 0) break;
    record.entries.push(...added);
    await persist(record);
    stopAll(added);
  }
  return { ok: true, record };
}

/**
 * Continue a paused tree: every other process first (the last captured
 * first), the shell last. Synchronous, so shutdown can run it. Every process
 * still the same one is continued whatever it reads as now: one that was in
 * an uninterruptible wait at the pause still has the stop pending, and
 * SIGCONT clears it (it is harmless to a running process). A pre-stopped job
 * and a zombie are left alone.
 */
export function resumeTree(record: PausedRecord, deps: Pick<SignalDeps, 'startOf' | 'state' | 'kill'>): { ok: true } | { ok: false; code: 'resume_partial' } {
  const d = deps as SignalDeps;
  let partial = false;
  for (const e of [...record.entries].reverse()) {
    if (e.role === 'root' || e.preStopped) continue;
    if (!same(d, e) || d.state(e.pid) === 'zombie') continue;
    try {
      d.kill(e.pid, 'SIGCONT');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') partial = true;
    }
  }
  if (partial) return { ok: false, code: 'resume_partial' };
  const root = record.entries.find((e) => e.role === 'root');
  if (root && same(d, root)) send(d, root.pid, 'SIGCONT');
  return { ok: true };
}

/** SIGKILL every recorded process that is still the same one (the shell
 *  included): what a pane closed while paused must leave behind is nothing
 *  stopped. Synchronous. Returns how many were signalled. */
export function killRecorded(record: PausedRecord, deps: Pick<SignalDeps, 'startOf' | 'kill'>): number {
  let killed = 0;
  for (const e of [...record.entries].reverse()) {
    if (same(deps as SignalDeps, e) && send(deps as SignalDeps, e.pid, 'SIGKILL')) killed++;
  }
  return killed;
}

/** Wait until none of `entries` runs as the same process, up to `graceMs`; the survivors. */
async function waitGone(entries: PausedEntry[], deps: SignalDeps, graceMs: number): Promise<PausedEntry[]> {
  const deadline = deps.now() + graceMs;
  let left = entries;
  for (;;) {
    left = left.filter((e) => running(deps, e));
    if (left.length === 0 || deps.now() >= deadline) return left;
    await deps.sleep(POLL_MS * 4);
  }
}

/**
 * Stop everything under the pane's shell; the shell stays. `paused`, when the
 * tree is paused, adds its recorded processes and has the shell continued at
 * the end.
 */
export async function stopTree(
  root: PaneRoot,
  paused: PausedRecord | null,
  deps: SignalDeps,
  graceMs = STOP_GRACE_MS,
): Promise<{ ok: true; stopped: number } | { ok: false; code: TreeActionCode }> {
  if (!root.startKernel) return { ok: false, code: 'unverified_root' };
  const verifiedRoot = { ...root, startKernel: root.startKernel };
  if (sameKernelStart(deps.startOf(root.pid), root.startKernel) !== true) return { ok: false, code: 'root_changed' };
  const rows = await deps.readTable().catch(() => null);
  if (!rows) return { ok: false, code: 'unverified' };
  const found = treeOf(rows, verifiedRoot, deps);
  if ('code' in found) return { ok: false, code: found.code };

  const targets = new Map<number, PausedEntry>();
  for (const e of entriesFor(found.pids, found.detached, rows, deps, new Set([root.pid]))) targets.set(e.pid, e);
  for (const e of paused?.entries ?? []) if (e.role !== 'root' && !targets.has(e.pid)) targets.set(e.pid, e);
  const list = [...targets.values()];

  for (const e of list) if (same(deps, e)) send(deps, e.pid, 'SIGTERM');
  for (const e of list) if (same(deps, e)) send(deps, e.pid, 'SIGCONT');
  let survivors = await waitGone(list, deps, graceMs);
  // A running shell (or a survivor) may have started new children during the grace: they go too.
  const again = await deps.readTable().catch(() => null);
  if (again) {
    const tree = treeOf(again, verifiedRoot, deps);
    if (!('code' in tree)) {
      const known = new Set(list.map((e) => e.pid));
      const late = entriesFor(tree.pids, tree.detached, again, deps, new Set([root.pid, ...known]));
      survivors = [...survivors, ...late];
      list.push(...late);
    }
  }
  for (const e of survivors) if (same(deps, e)) send(deps, e.pid, 'SIGKILL');
  survivors = await waitGone(survivors, deps, 1_000);

  if (paused) {
    const shell = paused.entries.find((e) => e.role === 'root');
    if (shell && same(deps, shell)) send(deps, shell.pid, 'SIGCONT');
  }
  if (survivors.length > 0) return { ok: false, code: 'still_running' };
  return { ok: true, stopped: list.length };
}

/**
 * A record a crashed daemon left: its pane is gone. Continue what is still
 * the same and stopped (the shell last, as Resume), then end it: SIGTERM, a
 * grace, SIGKILL. Returns the pids still running after that.
 */
export async function endOrphanedRecord(record: PausedRecord, deps: SignalDeps, graceMs = STOP_GRACE_MS): Promise<number[]> {
  const live = record.entries.filter((e) => running(deps, e));
  if (live.length === 0) return [];
  // The pane is gone, so no job control to respect: the end is queued before
  // anything runs again, and every one (pre-stopped included) is continued to take it.
  for (const e of live) if (same(deps, e)) send(deps, e.pid, 'SIGTERM');
  for (const e of [...live].reverse()) if (same(deps, e)) send(deps, e.pid, 'SIGCONT');
  let left = await waitGone(live, deps, graceMs);
  for (const e of left) if (same(deps, e)) send(deps, e.pid, 'SIGKILL');
  left = await waitGone(left, deps, 1_000);
  return left.map((e) => e.pid);
}
