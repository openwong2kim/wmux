// @wmux-lane unit
// The platform is an injected string and every process is a fake: Windows cannot change the result.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileStore, PaneTreePauses, type PausedPane, type PausedTreeStore } from '../paneTreePauses';
import type { PausedRecord, SignalDeps } from '../paneTreeSignal';
import type { ProcessRunState } from '../processState';

interface Proc { ppid: number; tty: string | null; start: number; state: ProcessRunState }

function setup(opts: { platform?: NodeJS.Platform; pane?: Partial<PausedPane> | null; stored?: PausedRecord[]; save?: (records: PausedRecord[]) => Promise<void> } = {}) {
  const procs: Record<number, Proc> = {
    1000: { ppid: 1, tty: null, start: 1, state: 'running' },
    10: { ppid: 1000, tty: 't', start: 5, state: 'running' },
    11: { ppid: 10, tty: 't', start: 6, state: 'running' },
  };
  const log: Array<[number, string]> = [];
  let clock = 0;
  const signal: SignalDeps = {
    readTable: async () => Object.entries(procs).map(([pid, p]) => ({ pid: Number(pid), ppid: p.ppid, tty: p.tty, uid: 501, stopped: p.state === 'stopped' })),
    startOf: (pid) => (procs[pid] ? `b:${procs[pid].start}` : null),
    state: (pid) => procs[pid]?.state ?? null,
    kill: (pid, sig) => {
      const p = procs[pid];
      if (!p) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      if (sig === 0) return;
      log.push([pid, String(sig)]);
      if (sig === 'SIGSTOP') p.state = 'stopped';
      if (sig === 'SIGCONT' && p.state === 'stopped') p.state = 'running';
      if (sig === 'SIGKILL' || sig === 'SIGTERM') p.state = 'zombie';
    },
    selfPid: 1000,
    ownUid: 501,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  };
  const saved: PausedRecord[][] = [];
  const store: PausedTreeStore = {
    load: () => opts.stored ?? [],
    save: async (records) => { saved.push(records); await opts.save?.(records); },
    saveSync: (records) => { saved.push(records); },
  };
  const changes: Array<[string, unknown, unknown]> = [];
  const pauses = new PaneTreePauses({
    signal,
    pane: (id) => (opts.pane === null || id !== 's' ? undefined
      : { sessionId: 's', pid: 10, startKernel: 'b:5', unsupported: false, ...opts.pane }),
    store,
    platform: opts.platform ?? 'darwin',
    onChange: (id, paused, reason) => changes.push([id, paused, reason]),
  });
  return { pauses, procs, log, saved, changes };
}

describe('PaneTreePauses', () => {
  it('refuses every act on Windows, signalling nothing', async () => {
    const { pauses, log } = setup({ platform: 'win32' });
    for (const act of [pauses.pause('s'), pauses.resume('s'), pauses.stop('s')]) {
      expect(await act).toEqual({ ok: false, code: 'unsupported_platform' });
    }
    expect(log).toEqual([]);
  });

  it('refuses a missing pane and an exec run or WSL pane', async () => {
    expect(await setup({ pane: null }).pauses.pause('s')).toEqual({ ok: false, code: 'no_session' });
    expect(await setup({ pane: { unsupported: true } }).pauses.pause('s')).toEqual({ ok: false, code: 'unsupported' });
  });

  it('pauses and resumes once each, telling who listens, and persists each state', async () => {
    const { pauses, procs, changes, saved } = setup();
    expect(await pauses.pause('s')).toEqual({ ok: true });
    expect(pauses.isPaused('s')).toBe(true);
    expect(procs[11].state).toBe('stopped');
    expect(await pauses.pause('s')).toEqual({ ok: false, code: 'already_paused' });
    expect(saved.at(-1)?.map((r) => r.sessionId)).toEqual(['s']);
    expect(await pauses.resume('s')).toEqual({ ok: true });
    expect(pauses.isPaused('s')).toBe(false);
    expect(procs[10].state).toBe('running');
    expect(await pauses.resume('s')).toEqual({ ok: false, code: 'not_paused' });
    expect(saved.at(-1)).toEqual([]);
    expect(changes.map(([, p, r]) => (p ? 'paused' : r))).toEqual(['paused', 'resumed']);
  });

  it('lists a paused pane with who paused it, and nothing once resumed', async () => {
    const { pauses } = setup();
    expect(pauses.list()).toEqual([]);
    expect(await pauses.pause('s', 'auto')).toEqual({ ok: true });
    expect(pauses.list()).toEqual([{ sessionId: 's', at: expect.any(Number), by: 'auto' }]);
    await pauses.resume('s');
    expect(pauses.list()).toEqual([]);
  });

  it('never lists a pause still writing its record, nor one whose write failed', async () => {
    const seen: unknown[] = [];
    const box: { pauses?: PaneTreePauses } = {};
    const { pauses, changes } = setup({ save: async () => { seen.push(box.pauses?.list()); throw new Error('disk full'); } });
    box.pauses = pauses;
    expect((await pauses.pause('s')).ok).toBe(false);
    expect(seen[0]).toEqual([]);
    expect(pauses.list()).toEqual([]);
    expect(changes).toEqual([]);
  });

  it('answers busy to a second act while one runs', async () => {
    const { pauses } = setup();
    const first = pauses.pause('s');
    expect(await pauses.stop('s')).toEqual({ ok: false, code: 'busy' });
    await first;
  });

  it('ends what a pause stopped when the pane closed while it ran', async () => {
    const { pauses, procs } = setup();
    const pausing = pauses.pause('s');
    pauses.forceEnd('s');
    expect(await pausing).toEqual({ ok: false, code: 'no_session' });
    expect(pauses.isPaused('s')).toBe(false);
    expect(procs[11].state).toBe('zombie');
  });

  it('fails a pause whose record cannot be written, signalling nothing', async () => {
    const { pauses, log } = setup();
    (pauses as unknown as { deps: { store: PausedTreeStore } }).deps.store.save = async () => { throw new Error('disk full'); };
    expect(await pauses.pause('s')).toEqual({ ok: false, code: 'unverified' });
    expect(log.filter(([, sig]) => sig === 'SIGSTOP')).toEqual([]);
    expect(pauses.isPaused('s')).toBe(false);
  });

  it('undoes a pause still running when the daemon exits', async () => {
    const { pauses, procs } = setup();
    const pausing = pauses.pause('s');
    pauses.resumeAllForShutdown();
    expect((await pausing).ok).toBe(false);
    expect(pauses.isPaused('s')).toBe(false);
    expect(procs[10].state).toBe('running');
    expect(procs[11].state).toBe('running');
  });

  it('keeps nothing paused when a pause is refused', async () => {
    const { pauses, saved } = setup({ pane: { startKernel: 'b:4' } });
    expect(await pauses.pause('s')).toEqual({ ok: false, code: 'root_changed' });
    expect(pauses.isPaused('s')).toBe(false);
    expect(saved.at(-1) ?? []).toEqual([]);
  });

  it('kills what a pause stopped when the pane closes', async () => {
    const { pauses, procs, changes } = setup();
    await pauses.pause('s');
    pauses.forceEnd('s');
    expect(procs[10].state).toBe('zombie');
    expect(procs[11].state).toBe('zombie');
    expect(pauses.isPaused('s')).toBe(false);
    expect(changes.at(-1)).toEqual(['s', null, 'ended']);
  });

  it('continues every paused tree on a clean exit', async () => {
    const { pauses, procs, saved } = setup();
    await pauses.pause('s');
    const writes = saved.length;
    pauses.resumeAllForShutdown();
    expect(procs[10].state).toBe('running');
    expect(procs[11].state).toBe('running');
    expect(pauses.isPaused('s')).toBe(false);
    // Emptied before returning, so the next start ends nothing that lives on.
    expect(saved.length).toBe(writes + 1);
    expect(saved.at(-1)).toEqual([]);
  });

  it('stops the tree under a paused shell and clears the pause', async () => {
    const { pauses, procs, changes } = setup();
    await pauses.pause('s');
    expect(await pauses.stop('s')).toEqual({ ok: true });
    expect(procs[11].state).toBe('zombie');
    expect(procs[10].state).toBe('running');
    expect(changes.at(-1)).toEqual(['s', null, 'stopped']);
  });

  it('ends at start what an earlier daemon left paused, and clears the file', async () => {
    const stored: PausedRecord[] = [{
      sessionId: 'old', rootPid: 10, rootStartKernel: 'b:5', at: 0,
      entries: [{ pid: 10, startKernel: 'b:5', role: 'root' }, { pid: 11, startKernel: 'b:6', role: 'child' }],
    }];
    const { pauses, procs, saved } = setup({ stored });
    procs[10].state = 'stopped';
    procs[11].state = 'stopped';
    await pauses.endLeftovers();
    expect(procs[10].state).toBe('zombie');
    expect(procs[11].state).toBe('zombie');
    expect(saved.at(-1)).toEqual([]);
  });
});

describe('PaneTreePauses rollback and leftovers', () => {
  it('keeps a pane paused, and recorded, when undoing a failed pause cannot continue it', async () => {
    const { pauses, procs } = setup();
    const signal = (pauses as unknown as { deps: { signal: SignalDeps } }).deps.signal;
    const kill = signal.kill;
    // 11 refuses its stop (the pause fails) and then its continue (the undo fails).
    signal.kill = (pid, sig) => {
      if (pid === 11 && (sig === 'SIGSTOP' || sig === 'SIGCONT')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      kill(pid, sig);
    };
    expect(await pauses.pause('s')).toEqual({ ok: false, code: 'resume_partial' });
    expect(pauses.isPaused('s')).toBe(true);
    expect(procs[10].state).toBe('stopped');
  });

  it('keeps for the next start what it could not end at this one', async () => {
    const stored: PausedRecord[] = [{
      sessionId: 'old', rootPid: 11, rootStartKernel: 'b:6', at: 0,
      entries: [{ pid: 11, startKernel: 'b:6', role: 'root' }],
    }];
    const { pauses, procs, saved } = setup({ stored });
    procs[11].state = 'stopped';
    const signal = (pauses as unknown as { deps: { signal: SignalDeps } }).deps.signal;
    const kill = signal.kill;
    // It takes no signal that ends it.
    signal.kill = (pid, sig) => { if (sig === 'SIGKILL' || sig === 'SIGTERM') return; kill(pid, sig); };
    procs[11].state = 'stopped';
    await pauses.endLeftovers();
    expect(saved.at(-1)?.map((r) => r.entries.map((e) => e.pid))).toEqual([[11]]);
    pauses.resumeAllForShutdown();
    expect(saved.at(-1)?.map((r) => r.sessionId)).toEqual(['old']);
  });
});

describe('fileStore', () => {
  let dir: string;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('round-trips records, drops malformed ones, and reads an empty set without a file', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paused-trees-'));
    const store = fileStore(dir);
    expect(store.load()).toEqual([]);
    const good: PausedRecord = { sessionId: 's', rootPid: 10, rootStartKernel: 'b:5', at: 1, entries: [{ pid: 10, startKernel: 'b:5', role: 'root' }] };
    await store.save([good]);
    expect(store.load()).toEqual([good]);
    fs.writeFileSync(path.join(dir, 'paused-trees.json'), JSON.stringify({ records: [good, { sessionId: 1 }] }));
    expect(store.load()).toEqual([good]);
  });
});
