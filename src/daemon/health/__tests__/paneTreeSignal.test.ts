import { describe, expect, it } from 'vitest';
import type { ProcessRunState } from '../processState';
import {
  endOrphanedRecord,
  killRecorded,
  pauseTree,
  resumeTree,
  stopTree,
  type PausedRecord,
  type SignalDeps,
} from '../paneTreeSignal';

/** A persist that keeps nothing. */
const noPersist = async (): Promise<void> => undefined;

interface Proc { ppid: number; tty: string | null; start: number; state: ProcessRunState; uid?: number }

/** A fake process table: signals change states and are logged in order. */
function world(procs: Record<number, Proc>, opts: { selfPid?: number; shellIgnoresStop?: boolean; onKill?: (pid: number, sig: string) => void; refuse?: (pid: number, sig: string) => boolean; unreadable?: Set<number> } = {}) {
  const log: Array<[number, string]> = [];
  let clock = 0;
  const deps: SignalDeps = {
    readTable: async () => Object.entries(procs).map(([pid, p]) => ({ pid: Number(pid), ppid: p.ppid, tty: p.tty, uid: p.uid ?? 501, stopped: p.state === 'stopped' })),
    startOf: (pid) => (procs[pid] && !opts.unreadable?.has(pid) ? `b:${procs[pid].start}` : null),
    state: (pid) => procs[pid]?.state ?? null,
    kill: (pid, sig) => {
      const p = procs[pid];
      if (!p) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      if (sig === 0) return;
      if (opts.refuse?.(pid, String(sig))) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      log.push([pid, String(sig)]);
      opts.onKill?.(pid, String(sig));
      if (sig === 'SIGSTOP' && !(opts.shellIgnoresStop && pid === 10)) p.state = 'stopped';
      if (sig === 'SIGCONT' && p.state === 'stopped') p.state = 'running';
      if (sig === 'SIGKILL') p.state = 'zombie';
    },
    selfPid: opts.selfPid ?? 1000,
    ownUid: 501,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  };
  return { deps, log, procs };
}

const tree = (): Record<number, Proc> => ({
  1000: { ppid: 1, tty: null, start: 1, state: 'running' }, // the daemon
  10: { ppid: 1000, tty: 't', start: 5, state: 'running' }, // shell
  11: { ppid: 10, tty: 't', start: 6, state: 'running' }, // claude
  12: { ppid: 11, tty: 't', start: 7, state: 'running' }, // mcp
  13: { ppid: 12, tty: 't', start: 8, state: 'running' }, // test runner
  20: { ppid: 1, tty: 't', start: 9, state: 'running' }, // detached on the pane's terminal
  30: { ppid: 1, tty: 'u', start: 9, state: 'running' }, // another pane's
});
const root = { sessionId: 's', pid: 10, startKernel: 'b:5' };

describe('pauseTree', () => {
  it('records first, then stops the shell, then the tree top-down, detached last', async () => {
    const { deps, log } = world(tree());
    let persistedBeforeSignal = false;
    const r = await pauseTree('s', root, deps, async () => { persistedBeforeSignal ||= log.length === 0; });
    expect(r.ok).toBe(true);
    expect(persistedBeforeSignal).toBe(true);
    expect(log).toEqual([[10, 'SIGSTOP'], [11, 'SIGSTOP'], [12, 'SIGSTOP'], [13, 'SIGSTOP'], [20, 'SIGSTOP']]);
    if (r.ok) expect(r.record.entries.map((e) => [e.pid, e.role])).toEqual([[10, 'root'], [11, 'child'], [12, 'child'], [13, 'child'], [20, 'detached']]);
  });

  it('refuses without a stamp, on a changed shell, or with an unreadable table, signalling nothing', async () => {
    const { deps, log } = world(tree());
    expect(await pauseTree('s', { sessionId: 's', pid: 10 }, deps, noPersist)).toEqual({ ok: false, code: 'unverified_root' });
    expect(await pauseTree('s', { ...root, startKernel: 'b:4' }, deps, noPersist)).toEqual({ ok: false, code: 'root_changed' });
    expect(await pauseTree('s', root, { ...deps, readTable: async () => null }, noPersist)).toEqual({ ok: false, code: 'unverified' });
    expect(log).toEqual([]);
  });

  it('refuses a tree with this daemon inside it', async () => {
    const procs = tree();
    procs[1000].ppid = 12; // the daemon below the shell: a table that cannot be trusted
    procs[10].ppid = 1;
    const { deps, log } = world(procs);
    expect(await pauseTree('s', root, deps, noPersist)).toEqual({ ok: false, code: 'protected_in_tree' });
    expect(log).toEqual([]);
  });

  it('touches nothing else and continues the shell when it never reads as stopped', async () => {
    const { deps, log } = world(tree(), { shellIgnoresStop: true });
    expect(await pauseTree('s', root, deps, noPersist)).toEqual({ ok: false, code: 'shell_not_stopped' });
    expect(log).toEqual([[10, 'SIGSTOP'], [10, 'SIGCONT']]);
  });

  it('skips a pid that names another process by the time it is signalled', async () => {
    const { deps, log, procs } = world(tree(), {
      onKill: (pid, sig) => { if (pid === 10 && sig === 'SIGSTOP') procs[12].start = 99; },
    });
    await pauseTree('s', root, deps, noPersist);
    expect(log.map(([pid]) => pid)).not.toContain(12);
  });

  it('leaves a job the user had already stopped alone, through pause and resume', async () => {
    const procs = tree();
    procs[13].state = 'stopped';
    const { deps, log } = world(procs);
    const r = await pauseTree('s', root, deps, noPersist);
    if (!r.ok) throw new Error(r.code);
    expect(r.record.entries.find((e) => e.pid === 13)?.preStopped).toBe(true);
    resumeTree(r.record, deps);
    expect(log.filter(([pid]) => pid === 13)).toEqual([]);
    expect(procs[13].state).toBe('stopped');
  });

  it('finds a child forked after the first table, and records it before stopping it', async () => {
    const procs = tree();
    const { deps, log } = world(procs, {
      onKill: (pid) => { if (pid === 11 && !procs[14]) procs[14] = { ppid: 11, tty: 't', start: 10, state: 'running' }; },
    });
    const saved: number[][] = [];
    const r = await pauseTree('s', root, deps, async (rec) => { saved.push(rec.entries.map((e) => e.pid)); });
    if (!r.ok) throw new Error(r.code);
    expect(log).toContainEqual([14, 'SIGSTOP']);
    expect(saved.at(-1)).toContain(14);
  });
});

describe('pauseTree refusals after a stop', () => {
  it('fails when a live child refuses its stop, so the caller can undo', async () => {
    const { deps } = world(tree(), { refuse: (pid, sig) => pid === 12 && sig === 'SIGSTOP' });
    expect(await pauseTree('s', root, deps, noPersist)).toEqual({ ok: false, code: 'stop_refused' });
  });

  it('records the shell with its spawn stamp, not a later read', async () => {
    const { deps } = world(tree());
    const reads = { ...deps, startOf: (pid: number) => (pid === 10 ? 'b:5' : deps.startOf(pid)) };
    const r = await pauseTree('s', root, reads, noPersist);
    if (!r.ok) throw new Error(r.code);
    expect(r.record.entries[0]).toEqual({ pid: 10, startKernel: 'b:5', role: 'root' });
  });
});

describe('resumeTree', () => {
  it('continues the rest first and the shell last', async () => {
    const { deps, log } = world(tree());
    const r = await pauseTree('s', root, deps, noPersist);
    if (!r.ok) throw new Error(r.code);
    log.length = 0;
    expect(resumeTree(r.record, deps)).toEqual({ ok: true });
    expect(log).toEqual([[20, 'SIGCONT'], [13, 'SIGCONT'], [12, 'SIGCONT'], [11, 'SIGCONT'], [10, 'SIGCONT']]);
  });

  it('continues a process that still reads as running (its stop pending in a kernel wait)', async () => {
    const { deps, log, procs } = world(tree());
    const r = await pauseTree('s', root, deps, noPersist);
    if (!r.ok) throw new Error(r.code);
    procs[12].state = 'running';
    log.length = 0;
    resumeTree(r.record, deps);
    expect(log).toContainEqual([12, 'SIGCONT']);
  });

  it('is partial when the shell itself refuses its continue', async () => {
    const procs = tree();
    const refusing = new Set<string>();
    const { deps } = world(procs, { refuse: (pid, sig) => refusing.has(`${pid}:${sig}`) });
    const r = await pauseTree('s', root, deps, noPersist);
    if (!r.ok) throw new Error(r.code);
    refusing.add('10:SIGCONT');
    expect(resumeTree(r.record, deps)).toEqual({ ok: false, code: 'resume_partial' });
  });

  it('keeps the shell stopped when another continue failed', async () => {
    const { deps, log } = world(tree());
    const r = await pauseTree('s', root, deps, noPersist);
    if (!r.ok) throw new Error(r.code);
    log.length = 0;
    const failing = { ...deps, kill: (pid: number, sig: NodeJS.Signals | 0) => {
      if (pid === 12) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      deps.kill(pid, sig);
    } };
    expect(resumeTree(r.record, failing)).toEqual({ ok: false, code: 'resume_partial' });
    expect(log.map(([pid]) => pid)).not.toContain(10);
  });
});

describe('stopTree', () => {
  it('ends everything under the shell, never the shell or another pane, and continues a paused shell last', async () => {
    const { deps, log, procs } = world(tree());
    const paused = await pauseTree('s', root, deps, noPersist);
    if (!paused.ok) throw new Error(paused.code);
    log.length = 0;
    // SIGTERM ends 11 and 20; 12 and 13 ignore it and need SIGKILL.
    const termed = new Set([11, 20]);
    const stopDeps = { ...deps, kill: (pid: number, sig: NodeJS.Signals | 0) => {
      deps.kill(pid, sig);
      if (sig === 'SIGTERM' && termed.has(pid)) procs[pid].state = 'zombie';
    } };
    const r = await stopTree(root, paused.record, stopDeps, 100);
    expect(r).toEqual({ ok: true, stopped: 4, shellContinued: true });
    const pids = new Set(log.map(([pid]) => pid));
    expect(pids.has(30)).toBe(false);
    expect(log.filter(([pid]) => pid === 10)).toEqual([[10, 'SIGCONT']]);
    expect(log.at(-1)).toEqual([10, 'SIGCONT']);
    expect(log).toContainEqual([12, 'SIGKILL']);
    expect(log.findIndex(([, s]) => s === 'SIGCONT')).toBeGreaterThan(log.findIndex(([, s]) => s === 'SIGTERM'));
  });
});

describe('stopTree verification', () => {
  it('never kills a process whose start cannot be read, and does not call it gone', async () => {
    const procs = tree();
    const unreadable = new Set<number>();
    const { deps, log } = world(procs, { unreadable });
    const stopDeps = { ...deps, kill: (pid: number, sig: NodeJS.Signals | 0) => {
      deps.kill(pid, sig);
      if (sig === 'SIGCONT' && pid === 13) unreadable.add(13);
      if (sig === 'SIGTERM' && pid !== 13) procs[pid].state = 'zombie';
    } };
    expect(await stopTree(root, null, stopDeps, 50)).toEqual({ ok: false, code: 'still_running', shellContinued: true });
    expect(log).not.toContainEqual([13, 'SIGKILL']);
  });

  it('reports a stop it could not verify when the last table cannot be read', async () => {
    const procs = tree();
    let reads = 0;
    const { deps } = world(procs);
    const stopDeps = { ...deps,
      readTable: async () => (++reads > 1 ? null : deps.readTable()),
      kill: (pid: number, sig: NodeJS.Signals | 0) => { deps.kill(pid, sig); if (sig === 'SIGTERM') procs[pid].state = 'zombie'; } };
    expect(await stopTree(root, null, stopDeps, 50)).toEqual({ ok: false, code: 'unverified', shellContinued: true });
  });

  it('keeps a paused shell recorded when it refuses its continue', async () => {
    const procs = tree();
    const refusing = new Set<string>();
    const { deps } = world(procs, { refuse: (pid, sig) => refusing.has(`${pid}:${sig}`) });
    const paused = await pauseTree('s', root, deps, noPersist);
    if (!paused.ok) throw new Error(paused.code);
    refusing.add('10:SIGCONT');
    const stopDeps = { ...deps, kill: (pid: number, sig: NodeJS.Signals | 0) => { deps.kill(pid, sig); if (sig === 'SIGKILL' || sig === 'SIGTERM') procs[pid].state = 'zombie'; } };
    expect(await stopTree(root, paused.record, stopDeps, 50)).toEqual({ ok: false, code: 'resume_partial', shellContinued: false });
  });
});

describe('stopTree on a running shell', () => {
  it('also ends a child the shell started during the grace', async () => {
    const procs = tree();
    let forked = false;
    const { deps, log } = world(procs);
    const stopDeps = { ...deps, sleep: async (ms: number) => {
      if (!forked) { forked = true; procs[15] = { ppid: 10, tty: 't', start: 20, state: 'running' }; }
      await deps.sleep(ms);
    } };
    const r = await stopTree(root, null, stopDeps, 50);
    expect(r.ok).toBe(true);
    expect(log).toContainEqual([15, 'SIGKILL']);
    expect(log.map(([pid]) => pid)).not.toContain(10);
    expect(log.map(([pid]) => pid)).not.toContain(30);
  });
});

describe('killRecorded and endOrphanedRecord', () => {
  const record = (): PausedRecord => ({
    sessionId: 's', rootPid: 10, rootStartKernel: 'b:5', at: 0,
    entries: [
      { pid: 10, startKernel: 'b:5', role: 'root' },
      { pid: 11, startKernel: 'b:6', role: 'child' },
      { pid: 12, startKernel: 'b:1', role: 'child' }, // pid reused since
    ],
  });

  it('kills only processes still the same', () => {
    const { deps, log } = world(tree());
    expect(killRecorded(record(), deps)).toBe(2);
    expect(log.map(([pid]) => pid).sort()).toEqual([10, 11]);
  });

  it('leaves alone what a crashed daemon left that runs again (a resume whose record stayed)', async () => {
    const { deps, log } = world(tree());
    expect(await endOrphanedRecord(record(), deps, 50)).toEqual([]);
    expect(log).toEqual([]);
  });

  it('continues, then ends, what a crashed daemon left stopped', async () => {
    const procs = tree();
    procs[10].state = 'stopped';
    procs[11].state = 'stopped';
    const { deps, log } = world(procs);
    expect(await endOrphanedRecord(record(), deps, 50)).toEqual([]);
    // The end is queued before anything runs again.
    expect(log.slice(0, 4)).toEqual([[10, 'SIGTERM'], [11, 'SIGTERM'], [11, 'SIGCONT'], [10, 'SIGCONT']]);
    expect(log.map(([pid]) => pid)).not.toContain(12);
  });
});
