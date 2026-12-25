// ─── Stopping an agent process wmux spawned, with what it started (POSIX) ───
//
// A My Hermes agent (`hermes -p <profile> acp`) runs the owner's tools as its
// children, and Hermes starts each tool command in its own session
// (`start_new_session=True`), so neither a signal to the agent nor one to its
// process group reaches them, and once the agent is gone they are orphans
// that keep running as the owner. So the tree is read first, by parent PID,
// with each process's start time (an exited one waiting to be reaped counts
// as gone); then:
// 1. SIGINT to the agent alone, which lets Hermes run its own cleanup of its
//    tool groups (its ACP entry catches KeyboardInterrupt and exits), and up
//    to `interruptWaitMs` for it to exit;
// 2. SIGTERM to every process of the tree still alive, then after
//    `termGraceMs` SIGKILL to those still alive.
// Every read of the table follows the tree: a process stays tracked only
// while its PID still has the start time first read for it, and a process
// started meanwhile below a tracked one is added with its own. So a PID the
// OS reused is never touched, a command started during the waits is not
// missed, and nothing outside the agent's tree is ever signalled. A table
// that cannot be read (after a few tries) stops the agent alone, and says
// so. A process named by `keep` (the owner's Hermes gateway, which the agent
// starts when none runs and which serves the owner's other profiles too) is
// left alone, with everything below it; so is a process below the agent whose
// command line is a Hermes gateway's, which `keep` cannot name before that
// gateway has written its state. Windows uses its tree kill (taskkill /T), not this.

import { execFile } from 'node:child_process';
import { lstartsOf, readLinuxProcessTable } from '../../daemon/nativeProcessTable';

/** One row of the process table. */
export interface ProcRow {
  pid: number;
  ppid: number;
  /** The start time as `ps` prints it; compared as text only. */
  start: string;
  /** Exited, waiting to be reaped: nothing left to stop. */
  zombie?: boolean;
}

export interface AgentTreeStopDeps {
  /** The process table (default: on Linux the native table when it reads, else `ps -A -o pid=,ppid=,stat=,lstart=`); null when it cannot be read. */
  table?: () => Promise<ProcRow[] | null>;
  /** Send a signal (default: process.kill). */
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  /** Whether a PID exists (default: signal 0); used only when the table cannot be read. */
  alive?: (pid: number) => boolean;
  /** PIDs in the tree that are not the agent's to stop, nor is anything
   *  below them. Asked at every read of the table. */
  keep?: () => readonly number[];
  /** The command lines of `pids` (default: on Linux the native table when it reads, else `ps`); null when it cannot tell. */
  commands?: (pids: readonly number[]) => Promise<ReadonlyMap<number, string> | null>;
  log?: (line: string) => void;
  interruptWaitMs?: number;
  termGraceMs?: number;
  pollMs?: number;
}

const INTERRUPT_WAIT_MS = 3_000;
const TERM_GRACE_MS = 2_000;
const POLL_MS = 100;
/** Reads of the table before it counts as unreadable. */
const TABLE_TRIES = 3;
/** Rounds of command lines read for processes started meanwhile. */
const COMMAND_ROUNDS = 5;

function defaultAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `ps -A -o pid=,ppid=,stat=,lstart=` output as rows. Pure. */
export function parseProcTable(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\S)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), start: m[4], ...(m[3].startsWith('Z') ? { zombie: true } : {}) });
  }
  return rows;
}

/** `root` and every process below it by parent PID, without `keep` and what
 *  is below it. Pure. */
export function treeOf(root: number, rows: readonly ProcRow[], keep: readonly number[] = []): ProcRow[] {
  const byParent = new Map<number, ProcRow[]>();
  for (const r of rows) {
    const list = byParent.get(r.ppid);
    if (list) list.push(r);
    else byParent.set(r.ppid, [r]);
  }
  const top = rows.find((r) => r.pid === root);
  if (!top || keep.includes(root)) return [];
  const out: ProcRow[] = [];
  const seen = new Set<number>();
  const stack = [top];
  while (stack.length > 0) {
    const r = stack.pop() as ProcRow;
    if (seen.has(r.pid)) continue;
    seen.add(r.pid);
    out.push(r);
    for (const c of byParent.get(r.pid) ?? []) if (!keep.includes(c.pid)) stack.push(c);
  }
  return out;
}

async function readTable(): Promise<ProcRow[] | null> {
  // The same start text `ps` prints, so a start recorded from either source compares equal.
  const native = await readLinuxProcessTable(false);
  const starts = native && lstartsOf(native);
  if (native && starts) return native.map((r, i) => ({ pid: r.pid, ppid: r.ppid, start: starts[i], ...(r.state === 'Z' ? { zombie: true } : {}) }));
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,stat=,lstart='], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
      resolve(err ? null : parseProcTable(String(stdout)));
    });
  });
}

/** `python -m hermes_cli.main … gateway run`, or `…/hermes_cli/main.py …`. */
const GATEWAY_COMMAND = /hermes_cli[./\\]main(?:\.py)?\s(?:.*\s)?gateway\s+run(?:\s|$)/;

async function readCommands(pids: readonly number[]): Promise<ReadonlyMap<number, string> | null> {
  const native = await readLinuxProcessTable(true);
  if (native) return new Map(native.filter((r) => pids.includes(r.pid)).map((r) => [r.pid, r.args ?? '']));
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'pid=,command=', '-ww', '-p', pids.join(',')], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      // `ps` exits 1 when one of them is gone; what it printed still holds.
      if (err && typeof err.code !== 'number') {
        resolve(null);
        return;
      }
      const out = new Map<number, string>();
      for (const line of String(stdout ?? '').split('\n')) {
        const m = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (m) out.set(Number(m[1]), m[2]);
      }
      // Nothing printed: `ps` failed, or all of them are gone; the next read of the table tells.
      resolve(out.size > 0 ? out : null);
    });
  });
}

/** The tracked processes that are still the same processes (PID and start
 *  time, not exited), plus every live process now below one of them that is
 *  not tracked yet (a command started since the last read), with its own
 *  start time. `keep` and what is below it is dropped; `wrappers` are dropped
 *  themselves, and what they start from now on is not followed (it may be the
 *  gateway again); what else was already tracked below them stays. Pure. */
export function followTree(tracked: readonly ProcRow[], rows: readonly ProcRow[], keep: readonly number[] = [], wrappers: readonly ProcRow[] = []): ProcRow[] {
  const live = rows.filter((r) => !r.zombie);
  const now = new Map(live.map((r) => [r.pid, r.start]));
  const out = new Map<number, ProcRow>();
  const kept = new Set(keep.flatMap((pid) => treeOf(pid, live).map((r) => r.pid)));
  for (const r of tracked) if (now.get(r.pid) === r.start && !kept.has(r.pid)) out.set(r.pid, r);
  const around = wrappers.filter((w) => now.get(w.pid) === w.start).map((w) => w.pid);
  for (const w of around) out.delete(w);
  for (const r of [...out.values()]) {
    for (const d of treeOf(r.pid, live, [...keep, ...around])) if (!out.has(d.pid)) out.set(d.pid, d);
  }
  return [...out.values()];
}

/** Stop the agent `pid` and every process it started (see the head of this
 *  file). Resolves once they are gone or signalled with SIGKILL. When the
 *  table cannot be read (after a few tries), only the agent is stopped, and
 *  only while it was last seen alive; that is logged as incomplete. Never
 *  throws. */
export async function stopAgentTree(pid: number, deps: AgentTreeStopDeps = {}): Promise<void> {
  const table = deps.table ?? readTable;
  const signal = deps.signal ?? ((p: number, sig: NodeJS.Signals) => { process.kill(p, sig); });
  const alive = deps.alive ?? defaultAlive;
  const log = deps.log ?? ((line: string) => console.warn(line));
  /** Hermes gateways seen below the agent by their command line. */
  const gateways = new Set<number>();
  /** PIDs left alone from the first time they were seen. */
  const kept = new Set<number>();
  /** What a kept process runs under, as far as that is below the agent:
   *  Hermes 1.0 starts its gateway through a small process that ends it when
   *  stopped. Left alone too, but not what else they had started when they were
   *  first seen. */
  const wrappers = new Map<number, ProcRow>();
  // `ours`: the agent's tree in `rows`.
  const keepIn = (rows: readonly ProcRow[], ours: readonly ProcRow[]): number[] => {
    const parentOf = new Map(rows.map((r) => [r.pid, r.ppid]));
    const below = new Map(ours.map((r) => [r.pid, r]));
    for (const p of [...(deps.keep?.() ?? []), ...gateways]) {
      if (p === pid) continue;
      kept.add(p);
      for (let up = parentOf.get(p) ?? 0; up !== pid && below.has(up) && !kept.has(up) && !wrappers.has(up); up = parentOf.get(up) ?? 0) wrappers.set(up, below.get(up) as ProcRow);
    }
    return [...kept];
  };
  const send = (p: number, sig: NodeJS.Signals): void => {
    try {
      signal(p, sig);
    } catch {
      /* already gone */
    }
  };
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const poll = deps.pollMs ?? POLL_MS;
  const termGraceMs = deps.termGraceMs ?? TERM_GRACE_MS;
  /** The table, tried a few times: a single failed `ps` is not "all gone". */
  const read = async (): Promise<ProcRow[] | null> => {
    for (let i = 0; i < TABLE_TRIES; i++) {
      if (i > 0) await sleep(poll);
      const rows = await table();
      if (rows) return rows;
    }
    return null;
  };
  /** No table: the agent alone, SIGTERM then SIGKILL, and only while it was
   *  last seen alive (it is wmux's own child, not yet reaped). */
  const agentOnly = async (agentSeen: boolean, when: string): Promise<void> => {
    log(`[acp-brain] the processes could not be read ${when}; stopping only the agent (pid ${pid}), so a command it started may be left running`);
    if (!agentSeen || !alive(pid)) return;
    send(pid, 'SIGTERM');
    const until = Date.now() + termGraceMs;
    while (alive(pid) && Date.now() < until) await sleep(poll);
    if (alive(pid)) send(pid, 'SIGKILL');
  };

  const first = await read();
  if (!first) return agentOnly(true, 'before the stop');
  const whole = treeOf(pid, first);
  let tracked = followTree(whole, first, keepIn(first, whole), [...wrappers.values()]);
  // Not in the table (gone, or the PID is no longer the agent's): nothing is signalled.
  const agent = tracked.find((r) => r.pid === pid);
  if (!agent) return;
  const agentLive = (): boolean => tracked.some((r) => r.pid === agent.pid && r.start === agent.start);
  /** Re-read the table into `tracked`; false when it cannot be read. */
  const update = async (): Promise<boolean> => {
    const rows = await read();
    if (!rows) return false;
    const keep = keepIn(rows, followTree(tracked, rows, [], [...wrappers.values()]));
    tracked = followTree(tracked, rows, keep, [...wrappers.values()]);
    return true;
  };
  /** Before anything but the agent is signalled: a gateway below it is found
   *  and left out of `tracked`, which is read again last, since the command
   *  lines may take seconds. False when either cannot be read. */
  const leaveGateways = async (): Promise<boolean> => {
    let known = false;
    for (let round = 0; round < COMMAND_ROUNDS; round++) {
      // All of them each time: a process keeps its PID and start time when it
      // turns into a gateway (exec).
      const below = tracked.filter((r) => r.pid !== pid);
      if (below.length === 0) return true;
      let commands: ReadonlyMap<number, string> | null = null;
      for (let i = 0; i < TABLE_TRIES && !commands; i++) {
        if (i > 0) await sleep(poll);
        commands = await (deps.commands ?? readCommands)(below.map((r) => r.pid));
      }
      if (!commands) return (await update()) && !tracked.some((r) => r.pid !== pid);
      for (const r of below) if (GATEWAY_COMMAND.test(commands.get(r.pid) ?? '')) gateways.add(r.pid);
      if (!(await update())) return false;
      // One that still runs and was not in the answer may be a gateway.
      const read = new Set(below.filter((r) => commands.has(r.pid)).map((r) => `${r.pid} ${r.start}`));
      const asked = new Set(below.map((r) => `${r.pid} ${r.start}`));
      const open = tracked.filter((r) => r.pid !== pid && !read.has(`${r.pid} ${r.start}`));
      if (open.length === 0) return true;
      known = !open.some((r) => asked.has(`${r.pid} ${r.start}`));
      if (!known) await sleep(poll);
    }
    return known;
  };

  // 1. Hermes's own cleanup first. The table was read just above, with no
  //    wait in between: the agent's PID and start time match it now.
  send(agent.pid, 'SIGINT');
  const until = Date.now() + (deps.interruptWaitMs ?? INTERRUPT_WAIT_MS);
  while (Date.now() < until) {
    await sleep(poll);
    const seen = agentLive();
    if (!(await update())) return agentOnly(seen, 'while waiting for the agent');
    if (!agentLive()) break;
  }
  // 2. What is left, with whatever it started meanwhile.
  {
    const seen = agentLive();
    if (!(await update())) return agentOnly(seen, 'before SIGTERM');
    // The command lines may have taken seconds: whether the agent is there is read again.
    if (!(await leaveGateways())) return agentOnly((await update()) && agentLive(), 'before SIGTERM');
  }
  if (tracked.length === 0) return;
  for (const r of tracked) send(r.pid, 'SIGTERM');
  const graceUntil = Date.now() + termGraceMs;
  while (tracked.length > 0 && Date.now() < graceUntil) {
    await sleep(poll);
    const seen = agentLive();
    if (!(await update())) return agentOnly(seen, 'after SIGTERM');
  }
  {
    const seen = agentLive();
    if (!(await update())) return agentOnly(seen, 'before SIGKILL');
    // The command lines may have taken seconds: whether the agent is there is read again.
    if (!(await leaveGateways())) return agentOnly((await update()) && agentLive(), 'before SIGKILL');
  }
  for (const r of tracked) send(r.pid, 'SIGKILL');
}
