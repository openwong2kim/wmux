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
  /** Paused by auto-pause (autoPausePolicy.ts), not by the owner. */
  by?: 'auto';
  /** The pid of the daemon that left it, and its pane, to the next one in the same process (paneHandover.ts). */
  leftBy?: number;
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
  | 'still_running'
  | 'stop_refused';

export type PauseResult = { ok: true; record: PausedRecord } | { ok: false; code: TreeActionCode };

/** Rescans after the first stop round: a child forked before its parent stopped. */
export const PAUSE_RESCAN_ROUNDS = 3;
/** How long the shell may take to read as stopped before its tree is touched. */
export const SHELL_STOP_WAIT_MS = 500;
const POLL_MS = 25;
export const STOP_GRACE_MS = 5_000;

const same = (deps: Pick<SignalDeps, 'startOf'>, e: { pid: number; startKernel: string }): boolean =>
  sameKernelStart(deps.startOf(e.pid), e.startKernel) === true;

/** `same`; `other` once a different process has the pid or none does; `unknown`
 *  while the pid is alive but its start cannot be read (never signalled, never
 *  taken as gone). */
function identity(deps: Pick<SignalDeps, 'startOf' | 'kill'>, e: { pid: number; startKernel: string }): 'same' | 'other' | 'unknown' {
  const now = deps.startOf(e.pid);
  if (now !== null) return sameKernelStart(now, e.startKernel) === true ? 'same' : 'other';
  try {
    deps.kill(e.pid, 0);
    return 'unknown';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH' ? 'other' : 'unknown';
  }
}

/** Still to wait on: the same process and not a zombie (an exited process its
 *  stopped parent cannot reap yet), or one whose identity cannot be read now. */
function pending(deps: Pick<SignalDeps, 'startOf' | 'kill' | 'state'>, e: { pid: number; startKernel: string }): boolean {
  const id = identity(deps, e);
  return id === 'unknown' || (id === 'same' && deps.state(e.pid) !== 'zombie');
}

/** Only ESRCH proves a process gone; any other refusal (EPERM) is a live process that refused. */
function send(deps: Pick<SignalDeps, 'kill'>, pid: number, signal: NodeJS.Signals): 'sent' | 'gone' | 'refused' {
  try {
    deps.kill(pid, signal);
    return 'sent';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'refused';
  }
}

/** The deps with each pid's start read once: the identity attribution used is
 *  the one recorded, never a later read that may name a process that took the pid. */
function capture(deps: SignalDeps): SignalDeps {
  const starts = new Map<number, string | null>();
  return {
    ...deps,
    startOf: (pid) => {
      if (!starts.has(pid)) starts.set(pid, deps.startOf(pid));
      return starts.get(pid) ?? null;
    },
  };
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

/** Entries for the attributed pids, with the starts attribution read (`deps`
 *  from capture) and the shell's spawn stamp for the shell. */
function entriesFor(pids: number[], detached: number, rows: TreeRow[], deps: SignalDeps, rootStart: string, skip: ReadonlySet<number>): PausedEntry[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const firstDetached = pids.length - detached;
  const out: PausedEntry[] = [];
  pids.forEach((pid, i) => {
    if (skip.has(pid)) return;
    const role: PausedRole = i === 0 ? 'root' : i >= firstDetached ? 'detached' : 'child';
    const startKernel = role === 'root' ? rootStart : deps.startOf(pid);
    if (!startKernel) return; // no identity, no signal
    // The state now, when it reads; the table's otherwise.
    const state = role === 'root' ? null : deps.state(pid);
    const preStopped = role !== 'root' && (state !== null ? state === 'stopped' : byPid.get(pid)?.stopped === true);
    out.push({ pid, startKernel, role, ...(preStopped ? { preStopped: true as const } : {}) });
  });
  return out;
}

/** One fresh table's tree as entries, or why not. */
async function readEntries(root: PaneRoot & { startKernel: string }, deps: SignalDeps, skip: ReadonlySet<number>):
  Promise<{ entries: PausedEntry[] } | { code: TreeActionCode }> {
  const rows = await deps.readTable().catch(() => null);
  if (!rows) return { code: 'unverified' };
  const c = capture(deps);
  const found = treeOf(rows, root, c);
  if ('code' in found) return found;
  return { entries: entriesFor(found.pids, found.detached, rows, c, root.startKernel, skip) };
}

/**
 * Pause the pane's tree. `persist` is called with the record before the first
 * signal and again whenever a rescan adds a process, so a daemon that dies
 * mid-pause leaves a record naming everything it may have stopped. A refused
 * result may come after some processes were stopped: the caller continues
 * what the last persisted record names.
 */
export async function pauseTree(
  sessionId: string,
  root: PaneRoot,
  deps: SignalDeps,
  persist: (record: PausedRecord) => Promise<void>,
): Promise<PauseResult> {
  if (!root.startKernel) return { ok: false, code: 'unverified_root' };
  const verifiedRoot = { ...root, startKernel: root.startKernel };
  if (sameKernelStart(deps.startOf(root.pid), root.startKernel) !== true) return { ok: false, code: 'root_changed' };
  const first = await readEntries(verifiedRoot, deps, new Set());
  if ('code' in first) return { ok: false, code: first.code };

  const record: PausedRecord = {
    sessionId,
    rootPid: root.pid,
    rootStartKernel: root.startKernel,
    at: deps.now(),
    entries: first.entries,
  };
  const shell = record.entries[0];
  if (shell?.role !== 'root') return { ok: false, code: 'root_changed' };
  await persist(record);

  // The shell first, and wait until it reads as stopped: before that it can
  // still observe a stopped child.
  if (!same(deps, shell)) return { ok: false, code: 'root_changed' };
  const sent = send(deps, root.pid, 'SIGSTOP');
  if (sent !== 'sent') return { ok: false, code: sent === 'gone' ? 'root_changed' : 'stop_refused' };
  const deadline = deps.now() + SHELL_STOP_WAIT_MS;
  for (;;) {
    if (!same(deps, shell)) return { ok: false, code: 'root_changed' };
    if (deps.state(root.pid) === 'stopped') break;
    if (deps.now() >= deadline) {
      send(deps, root.pid, 'SIGCONT');
      return { ok: false, code: 'shell_not_stopped' };
    }
    await deps.sleep(POLL_MS);
  }

  /** Stop each; true when a live process refused. */
  const stopAll = (entries: PausedEntry[]): boolean => {
    let refused = false;
    for (const e of entries) {
      if (e.role === 'root' || e.preStopped || !same(deps, e)) continue;
      if (send(deps, e.pid, 'SIGSTOP') === 'refused' && same(deps, e)) refused = true;
    }
    return refused;
  };
  if (stopAll(record.entries)) return { ok: false, code: 'stop_refused' };

  for (let round = 0; round < PAUSE_RESCAN_ROUNDS; round++) {
    const again = await readEntries(verifiedRoot, deps, new Set(record.entries.map((e) => e.pid)));
    if ('code' in again || again.entries.length === 0) break;
    record.entries.push(...again.entries);
    await persist(record);
    if (stopAll(again.entries)) return { ok: false, code: 'stop_refused' };
  }
  return { ok: true, record };
}

/**
 * Continue a paused tree: every other process first (the last captured
 * first), the shell last. Synchronous, so shutdown can run it. Every process
 * still the same one is continued whatever it reads as now: one that was in
 * an uninterruptible wait at the pause still has the stop pending, and
 * SIGCONT clears it (it is harmless to a running process). A pre-stopped job
 * and a zombie are left alone. Any continue a live process refused, the
 * shell's included, makes it partial; the shell is not continued after a
 * refusal below it.
 */
export function resumeTree(record: PausedRecord, deps: Pick<SignalDeps, 'startOf' | 'state' | 'kill'>): { ok: true } | { ok: false; code: 'resume_partial' } {
  for (const e of [...record.entries].reverse()) {
    if (e.role === 'root' || e.preStopped) continue;
    if (!same(deps, e) || deps.state(e.pid) === 'zombie') continue;
    if (send(deps, e.pid, 'SIGCONT') === 'refused') return { ok: false, code: 'resume_partial' };
  }
  const root = record.entries.find((e) => e.role === 'root');
  if (root && same(deps, root) && send(deps, root.pid, 'SIGCONT') === 'refused') return { ok: false, code: 'resume_partial' };
  return { ok: true };
}

/** SIGKILL every recorded process that is still the same one (the shell
 *  included): what a pane closed while paused must leave behind is nothing
 *  stopped. Synchronous. Returns how many were signalled. */
export function killRecorded(record: PausedRecord, deps: Pick<SignalDeps, 'startOf' | 'kill'>): number {
  let killed = 0;
  for (const e of [...record.entries].reverse()) {
    if (same(deps, e) && send(deps, e.pid, 'SIGKILL') === 'sent') killed++;
  }
  return killed;
}

/** Wait until none of `entries` is pending, up to `graceMs`; the ones still pending. */
async function waitGone(entries: PausedEntry[], deps: SignalDeps, graceMs: number): Promise<PausedEntry[]> {
  const deadline = deps.now() + graceMs;
  let left = entries;
  for (;;) {
    left = left.filter((e) => pending(deps, e));
    if (left.length === 0 || deps.now() >= deadline) return left;
    await deps.sleep(POLL_MS * 4);
  }
}

export type StopResult =
  | { ok: true; stopped: number }
  | { ok: false; code: TreeActionCode };

/**
 * Stop everything under the pane's shell; the shell stays. `paused`, when the
 * tree is paused, adds its recorded processes and has the shell continued at
 * the end. `shellContinued` says whether a paused shell runs again (true when
 * not paused): only then may the caller drop the pause.
 */
export async function stopTree(
  root: PaneRoot,
  paused: PausedRecord | null,
  deps: SignalDeps,
  graceMs = STOP_GRACE_MS,
): Promise<StopResult & { shellContinued: boolean }> {
  const fail = (code: TreeActionCode): StopResult & { shellContinued: boolean } => ({ ok: false, code, shellContinued: !paused });
  if (!root.startKernel) return fail('unverified_root');
  const verifiedRoot = { ...root, startKernel: root.startKernel };
  if (sameKernelStart(deps.startOf(root.pid), root.startKernel) !== true) return fail('root_changed');
  const first = await readEntries(verifiedRoot, deps, new Set([root.pid]));
  if ('code' in first) return fail(first.code);

  const targets = new Map<number, PausedEntry>();
  for (const e of first.entries) targets.set(e.pid, e);
  for (const e of paused?.entries ?? []) if (e.role !== 'root' && !targets.has(e.pid)) targets.set(e.pid, e);
  const list = [...targets.values()];

  for (const e of list) if (same(deps, e)) send(deps, e.pid, 'SIGTERM');
  for (const e of list) if (same(deps, e)) send(deps, e.pid, 'SIGCONT');
  let survivors = await waitGone(list, deps, graceMs);
  // A running shell (or a survivor) may have started new children during the
  // grace: they go too. A table that cannot be read leaves that unproven.
  const again = await readEntries(verifiedRoot, deps, new Set([root.pid, ...list.map((e) => e.pid)]));
  if (!('code' in again)) {
    survivors = [...survivors, ...again.entries];
    list.push(...again.entries);
  }
  for (const e of survivors) if (same(deps, e)) send(deps, e.pid, 'SIGKILL');
  survivors = await waitGone(survivors, deps, 1_000);

  let shellContinued = !paused;
  if (paused) {
    const shell = paused.entries.find((e) => e.role === 'root');
    const id = shell ? identity(deps, shell) : 'other';
    shellContinued = id === 'other' || (id === 'same' && shell !== undefined && send(deps, shell.pid, 'SIGCONT') !== 'refused');
  }
  if (!shellContinued) return { ok: false, code: 'resume_partial', shellContinued };
  if (survivors.length > 0) return { ok: false, code: 'still_running', shellContinued };
  if ('code' in again) return { ok: false, code: 'unverified', shellContinued };
  return { ok: true, stopped: list.length, shellContinued };
}

/**
 * A record a crashed daemon left: its pane is gone. What it names that is
 * still the same process and still stopped is ended: SIGTERM queued first,
 * then SIGCONT so it is taken, a grace, then SIGKILL. A process that runs
 * (a resume the record was not cleared after) is left alone. Returns the
 * entries still pending after that.
 */
export async function endOrphanedRecord(record: PausedRecord, deps: SignalDeps, graceMs = STOP_GRACE_MS): Promise<PausedEntry[]> {
  const live = record.entries.filter((e) => same(deps, e) && deps.state(e.pid) === 'stopped');
  if (live.length === 0) return [];
  for (const e of live) if (same(deps, e)) send(deps, e.pid, 'SIGTERM');
  for (const e of [...live].reverse()) if (same(deps, e)) send(deps, e.pid, 'SIGCONT');
  let left = await waitGone(live, deps, graceMs);
  for (const e of left) if (same(deps, e)) send(deps, e.pid, 'SIGKILL');
  left = await waitGone(left, deps, 1_000);
  return left;
}
