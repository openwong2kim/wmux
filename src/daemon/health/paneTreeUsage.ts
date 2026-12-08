// Attribute memory and process count to each pane's process tree, from one
// process table. Pure: the table, the start-time and memory reads and the
// protected pids are passed in, so every rule here is testable without a
// process.
//
// A pane's tree is its shell (the session's pid, proven by the kernel start
// time stamped at spawn) and every descendant found walking down from it.
// Two rules keep a reused pid out:
//   - a child that started before its parent names a dead parent whose pid
//     was reused, and neither it nor anything under it is the pane's;
//   - a shell whose start time no longer matches the stamp is another
//     process, and the session gets no tree. A shell with no stamp, or whose
//     start cannot be read now, keeps its tree as an estimate, marked
//     unverified (`unstamped`, `unreadable`): shown, never acted on.
// A process that left the tree (re-parented to launchd, init or a subreaper
// when its parent exited: claude-code #108551) is the pane's when it still
// runs on the pane's terminal and started no earlier than the shell. A closed
// pane's terminal is revoked, so its leftovers read no terminal and a later
// pane on the same terminal name never inherits them. A process that called
// setsid has no terminal and is not attributed. Its parent pid plays no part
// there: the terminal and the start time are the evidence, so a detached
// process whose parent pid was reused is still the pane's. Only another
// user's process, or one whose user cannot be read, is left out.

import { sameKernelStart } from '../../shared/processStartTime';
import type { PaneTreeUsage } from '../../shared/paneTreeUsage';

export interface TreeRow {
  pid: number;
  ppid: number;
  /** The controlling terminal (device number or name, one form per table), null without one. */
  tty: string | null;
  /** The effective uid, null when the table does not carry it. */
  uid: number | null;
  /** Resident bytes when the table carries them (Linux, the `ps` fallback). */
  rssBytes?: number | null;
  /** Stopped by a signal (`ps -o stat` `T`), when the table says. */
  stopped?: boolean | null;
}

export interface PaneRoot {
  sessionId: string;
  pid: number;
  /** The shell's kernel start stamped at spawn (kernelStartOf form); absent when it was not. */
  startKernel?: string;
}

export interface AttributionDeps {
  /** kernelStartOf(pid): "<boot>:<start>", or null when it cannot be read. */
  startOf: (pid: number) => string | null;
  /** Bytes one process holds, or null when they cannot be read. */
  memoryOf: (row: TreeRow) => number | null;
  /** Never part of any tree: this daemon, its ancestors, pid 0 and 1. */
  protectedPids: ReadonlySet<number>;
  /** This user's uid, null when unknown: a detached process of another user is never attributed. */
  ownUid: number | null;
  /** A process's uid when its row carries none (Linux's native table), null when unreadable. */
  uidOf?: (pid: number) => number | null;
}

export interface PaneTree {
  usage: PaneTreeUsage;
  /** Every pid attributed, the shell first. */
  pids: number[];
}

/** Start order of two kernelStartOf values: negative when `a` started first;
 *  null when either is missing or they come from different boots. */
export function compareStart(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const at = a.lastIndexOf(':');
  const bt = b.lastIndexOf(':');
  if (at <= 0 || bt <= 0 || a.slice(0, at) !== b.slice(0, bt)) return null;
  try {
    const d = BigInt(a.slice(at + 1)) - BigInt(b.slice(bt + 1));
    return d < 0n ? -1 : d > 0n ? 1 : 0;
  } catch {
    return null;
  }
}

/** `pid` and every ancestor of it in the table, pid 0 and 1 included. */
export function selfAndAncestors(rows: readonly TreeRow[], pid: number): Set<number> {
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const out = new Set<number>([0, 1]);
  for (let cur: number | undefined = pid; cur !== undefined && cur > 1 && !out.has(cur); cur = parent.get(cur)) {
    out.add(cur);
  }
  return out;
}

/** Each live pane's tree, largest first. A pane whose shell is gone or proven
 *  to be another process is left out. */
export function attributePaneTrees(
  rows: readonly TreeRow[],
  roots: readonly PaneRoot[],
  deps: AttributionDeps,
): PaneTree[] {
  const byPid = new Map<number, TreeRow>();
  const children = new Map<number, TreeRow[]>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    const list = children.get(row.ppid);
    if (list) list.push(row);
    else children.set(row.ppid, [row]);
  }
  const starts = new Map<number, string | null>();
  const startOf = (pid: number): string | null => {
    if (!starts.has(pid)) starts.set(pid, deps.startOf(pid));
    return starts.get(pid) ?? null;
  };
  // A pid belongs to one pane at most: the first tree that reaches it.
  const taken = new Set<number>();
  const trees: PaneTree[] = [];

  for (const root of roots) {
    const shell = byPid.get(root.pid);
    if (!shell || deps.protectedPids.has(root.pid) || taken.has(root.pid)) continue;
    const rootStart = startOf(root.pid);
    const verified = root.startKernel ? sameKernelStart(rootStart, root.startKernel) : null;
    if (verified === false) continue;

    const pids = [root.pid];
    taken.add(root.pid);
    // Subtrees ruled out below; the terminal rule must not take them back.
    const rejected = new Set<number>();
    const reject = (pid: number): void => {
      const stack = [pid];
      while (stack.length > 0) {
        const cur = stack.pop() as number;
        if (rejected.has(cur)) continue;
        rejected.add(cur);
        for (const c of children.get(cur) ?? []) stack.push(c.pid);
      }
    };
    const queue: number[] = [root.pid];
    while (queue.length > 0) {
      const parent = queue.shift() as number;
      const parentStart = startOf(parent);
      for (const child of children.get(parent) ?? []) {
        if (taken.has(child.pid)) continue;
        if (deps.protectedPids.has(child.pid)) { reject(child.pid); continue; }
        // Older than its parent: the ppid names an earlier process that had that pid.
        const order = compareStart(startOf(child.pid), parentStart);
        if (order !== null && order < 0) { reject(child.pid); continue; }
        taken.add(child.pid);
        pids.push(child.pid);
        queue.push(child.pid);
      }
    }

    let detached = 0;
    if (shell.tty !== null && rootStart !== null) {
      for (const row of rows) {
        if (row.tty !== shell.tty || taken.has(row.pid) || rejected.has(row.pid) || deps.protectedPids.has(row.pid)) continue;
        if (deps.ownUid !== null && (row.uid ?? deps.uidOf?.(row.pid) ?? null) !== deps.ownUid) continue;
        const order = compareStart(startOf(row.pid), rootStart);
        if (order === null || order < 0) continue;
        taken.add(row.pid);
        pids.push(row.pid);
        detached++;
      }
    }

    let bytes = 0;
    let unread = 0;
    for (const pid of pids) {
      const held = deps.memoryOf(byPid.get(pid) as TreeRow);
      if (held === null) unread++;
      else bytes += held;
    }
    trees.push({
      usage: {
        sessionId: root.sessionId,
        bytes,
        count: pids.length,
        detached,
        unread,
        ...(verified === true ? {} : { unverifiedRoot: root.startKernel ? 'unreadable' as const : 'unstamped' as const }),
      },
      pids,
    });
  }
  return trees.sort((a, b) => b.usage.bytes - a.usage.bytes);
}

/**
 * `ps -A -o pid=,ppid=,uid=,tty=,rss=,stat=` rows (RSS in KiB). No terminal
 * reads `??` on macOS and `?` on Linux. A line that does not parse is skipped.
 */
export function parsePsTreeRows(output: string): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const line of output.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const [pid, ppid, uid, , rss] = f.map(Number);
    if (![pid, ppid, uid, rss].every(Number.isInteger)) continue;
    const tty = f[3] === '?' || f[3] === '??' || f[3] === '-' ? null : f[3];
    const stat = f[5];
    rows.push({ pid, ppid, uid, tty, rssBytes: rss * 1024, ...(stat ? { stopped: stat.startsWith('T') } : {}) });
  }
  return rows;
}
