import { describe, expect, it } from 'vitest';
import { SPARED_REASON, captureTreePosix, captureTreeWin32, type PosixProcRow, type PosixTreeDeps } from '../verifiedTreeKill';
import type { ProcessHandle, ProcessHandleApi, ProcessOpenResult } from '../../../main/pty/winSnapshotNative';

// A pane close's stop (CapturedTree.terminate): SIGHUP and SIGTERM while the
// tree is frozen, everything resumed, a grace, then the rest frozen again
// with what it started, and SIGKILLed.

const noWait = async (): Promise<void> => undefined;

interface Proc extends PosixProcRow {
  /** nohup / trap '' HUP. */
  hupIgnored?: boolean;
  /** Keeps running after SIGTERM. */
  termIgnored?: boolean;
  /** Starts this child when it resumes (SIGCONT). */
  forksOnCont?: PosixProcRow;
  /** Exits on SIGTERM, and its pid goes to an unrelated process at once. */
  reusedAfterTerm?: string;
}

function fakeTree(initial: Proc[], opts: { failRead?: (n: number) => boolean } = {}) {
  const table = new Map(initial.map((p) => [p.pid, { ...p }]));
  const signals: Array<[number, NodeJS.Signals]> = [];
  let reads = 0;
  const deps: PosixTreeDeps = {
    listProcesses: async () => {
      reads++;
      if (opts.failRead?.(reads)) throw new Error('ps failed');
      return [...table.values()].map(({ pid, ppid, stat, start }) => ({ pid, ppid, stat, start }));
    },
    signal: (pid, sig) => {
      signals.push([pid, sig]);
      const p = table.get(pid);
      if (!p) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      if (sig === 'SIGSTOP') p.stat = 'T';
      if (sig === 'SIGCONT') {
        p.stat = 'S';
        if (p.forksOnCont && !table.has(p.forksOnCont.pid)) table.set(p.forksOnCont.pid, { ...p.forksOnCont });
      }
      if (sig === 'SIGTERM' && p.stat !== 'T' && !p.termIgnored) table.delete(pid);
      if (sig === 'SIGKILL') table.delete(pid);
    },
    ignoresHup: (pid) => table.get(pid)?.hupIgnored ?? null,
    exists: (pid) => table.has(pid),
  };
  /** A frozen process takes SIGTERM when it resumes: applied at CONT. */
  const send = deps.signal;
  deps.signal = (pid, sig) => {
    const p = table.get(pid);
    const pendingTerm = sig === 'SIGCONT' && p && signals.some(([q, s]) => q === pid && s === 'SIGTERM');
    send(pid, sig);
    if (pendingTerm && p && !p.termIgnored) {
      table.delete(pid);
      if (p.reusedAfterTerm) table.set(pid, { pid, ppid: 1, stat: 'S', start: p.reusedAfterTerm });
    }
  };
  return { deps, signals, table };
}

const proc = (pid: number, ppid: number, extra: Partial<Proc> = {}): Proc => ({ pid, ppid, stat: 'S', start: `t${pid}`, ...extra });
const sent = (signals: Array<[number, NodeJS.Signals]>, sig: NodeJS.Signals) => signals.filter(([, s]) => s === sig).map(([p]) => p);

describe('CapturedTree.terminate (POSIX)', () => {
  it('stops a grandchild: HUP and TERM while frozen, then CONT, leaves first', async () => {
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100), proc(102, 101), proc(200, 1)]);
    const tree = (await captureTreePosix(100, f.deps, { sleep: noWait }))!;
    const stop = await tree.terminate({ graceMs: 0 });
    expect(stop.signalled).toEqual([100, 101, 102]);
    expect(sent(f.signals, 'SIGTERM')).toEqual([102, 101, 100]);
    expect(sent(f.signals, 'SIGHUP')).toEqual([102, 101, 100]);
    const lastTerm = f.signals.map(([, s]) => s).lastIndexOf('SIGTERM');
    const firstCont = f.signals.findIndex(([, s]) => s === 'SIGCONT');
    expect(firstCont).toBeGreaterThan(lastTerm);
    const result = await stop.finish();
    expect(result).toEqual({ ok: true, killed: [100, 101, 102] });
    expect(f.table.has(102)).toBe(false);
    expect(f.signals.some(([p]) => p === 200)).toBe(false);
  });

  it('SIGKILLs one that keeps running after SIGTERM, once the grace ends', async () => {
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100, { termIgnored: true })]);
    const stop = await (await captureTreePosix(100, f.deps, { sleep: noWait }))!.terminate({ graceMs: 0 });
    expect(f.table.has(101)).toBe(true);
    const result = await stop.finish();
    expect(sent(f.signals, 'SIGKILL')).toEqual([101]);
    expect(result.ok).toBe(true);
  });

  it('leaves a nohup process and its subtree running: resumed, never signalled otherwise', async () => {
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100, { hupIgnored: true }), proc(103, 101), proc(102, 100)]);
    const stop = await (await captureTreePosix(100, f.deps, { sleep: noWait }))!.terminate({ graceMs: 0 });
    expect(stop.spared.sort()).toEqual([101, 103]);
    const result = await stop.finish();
    for (const pid of [101, 103]) {
      expect(f.signals.filter(([p]) => p === pid).map(([, s]) => s)).toEqual(['SIGSTOP', 'SIGCONT']);
      expect(f.table.get(pid)?.stat).toBe('S');
    }
    expect(f.table.has(102)).toBe(false);
    // Still running, so a caller about to delete the folder must hear of them.
    expect(result).toMatchObject({ ok: false, survivors: [{ pid: 101, reason: SPARED_REASON }, { pid: 103, reason: SPARED_REASON }] });
  });

  it('never SIGKILLs a pid another process took during the grace', async () => {
    // 101 ignores TERM, so the grace runs out; 102 exits on TERM and its pid is
    // handed straight to a stranger.
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100, { termIgnored: true }), proc(102, 100, { reusedAfterTerm: 'stranger' })]);
    const stop = await (await captureTreePosix(100, f.deps, { sleep: noWait }))!.terminate({ graceMs: 0 });
    expect(f.table.get(102)?.start).toBe('stranger');
    const result = await stop.finish();
    expect(sent(f.signals, 'SIGKILL')).toEqual([101]);
    expect(f.signals.filter(([p, s]) => p === 102 && s === 'SIGSTOP')).toHaveLength(1);
    expect(f.table.get(102)?.start).toBe('stranger');
    expect(result.ok).toBe(true);
  });

  it('finds and kills a child started during the grace', async () => {
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100, { termIgnored: true, forksOnCont: proc(104, 101) })]);
    const stop = await (await captureTreePosix(100, f.deps, { sleep: noWait }))!.terminate({ graceMs: 0 });
    expect(f.table.has(104)).toBe(true);
    const result = await stop.finish();
    expect(sent(f.signals, 'SIGKILL').sort()).toEqual([101, 104]);
    expect(f.table.has(104)).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('resumes everything it froze even when the table cannot be read at the stop', async () => {
    let failing = false;
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100)], { failRead: () => failing });
    const tree = (await captureTreePosix(100, f.deps, { sleep: noWait }))!;
    failing = true;
    const stop = await tree.terminate({ graceMs: 0 });
    expect(sent(f.signals, 'SIGCONT').sort()).toEqual([100, 101]);
    expect([...f.table.values()].some((p) => p.stat === 'T')).toBe(false);
    // Nothing confirms who holds the pids: no stop signal goes out.
    expect(sent(f.signals, 'SIGTERM')).toEqual([]);
    expect((await stop.finish()).ok).toBe(false);
  });

  it('never walks into a spared subtree: a nohup child\'s new worker under a doomed parent is left alone', async () => {
    // 101 outlives the grace (ignores TERM); its nohup child 105 starts a
    // worker 106 (which does not ignore HUP) when it resumes.
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100, { termIgnored: true }), proc(105, 101, { hupIgnored: true, forksOnCont: proc(106, 105) })]);
    const stop = await (await captureTreePosix(100, f.deps, { sleep: noWait }))!.terminate({ graceMs: 0 });
    expect(f.table.has(106)).toBe(true);
    await stop.finish();
    expect(sent(f.signals, 'SIGKILL')).toEqual([101]);
    expect(f.signals.some(([p]) => p === 106)).toBe(false);
    expect(f.table.has(106)).toBe(true);
  });

  it('kills nothing frozen in a round whose confirming read fails, and resumes it', async () => {
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100, { termIgnored: true })]);
    const stop = await (await captureTreePosix(100, f.deps, { sleep: noWait }))!.terminate({ graceMs: 0, timeoutMs: 0 });
    // finish reads: the round, the one right before the stop, then the one after it fails.
    let n = 0;
    const list = f.deps.listProcesses;
    f.deps.listProcesses = async () => { if (++n === 3) throw new Error('ps failed'); return list(); };
    await stop.finish();
    expect(sent(f.signals, 'SIGKILL')).toEqual([]);
    expect(f.table.get(101)?.stat).toBe('S');
  });

  it('sends no SIGKILL to anything it could not confirm after the grace', async () => {
    const f = fakeTree([proc(1, 0), proc(100, 1), proc(101, 100, { termIgnored: true })]);
    const tree = (await captureTreePosix(100, f.deps, { sleep: noWait }))!;
    const stop = await tree.terminate({ graceMs: 0, timeoutMs: 0 });
    f.deps.listProcesses = async () => { throw new Error('ps failed'); };
    const result = await stop.finish();
    expect(sent(f.signals, 'SIGKILL')).toEqual([]);
    expect(result.ok).toBe(false);
  });
});

describe('CapturedTree.terminate (Windows)', () => {
  function fakeWin(procs: Array<{ pid: number; ppid: number; createdAt: bigint; exited?: boolean }>) {
    const table = new Map(procs.map((p) => [p.pid, { ...p }]));
    const handles = new Map<ProcessHandle, { pid: number; exited?: boolean }>();
    const terminated: number[] = [];
    const api: ProcessHandleApi = {
      processTable: () => [...table.values()].filter((p) => !p.exited).map(({ pid, ppid }) => ({ pid, ppid })),
      open: (pid): ProcessOpenResult => {
        const p = table.get(pid);
        if (!p || p.exited) return { gone: true };
        const handle = { pid } as unknown as ProcessHandle;
        handles.set(handle, p);
        return { handle, createdAt: p.createdAt, canTerminate: true };
      },
      terminate: (h) => { const p = handles.get(h)!; terminated.push(p.pid); p.exited = true; return true; },
      hasExited: (h) => handles.get(h)!.exited === true,
      close: () => undefined,
      now: () => 1_000n,
    };
    return { api, table, terminated };
  }

  it('sends nothing at the stop; finish terminates only what did not exit in the grace', async () => {
    const f = fakeWin([{ pid: 10, ppid: 1, createdAt: 100n }, { pid: 11, ppid: 10, createdAt: 110n }, { pid: 12, ppid: 10, createdAt: 120n }]);
    const tree = captureTreeWin32(10, f.api, { sleep: noWait })!;
    const stop = await tree.terminate({ graceMs: 0 });
    expect(f.terminated).toEqual([]);
    expect(stop.signalled).toEqual([10, 11, 12]);
    // 12 closed on the ConPTY close (CTRL_CLOSE_EVENT) on its own.
    f.table.get(12)!.exited = true;
    const result = await stop.finish();
    expect(f.terminated.sort()).toEqual([10, 11]);
    expect(result.ok).toBe(true);
  });
});
