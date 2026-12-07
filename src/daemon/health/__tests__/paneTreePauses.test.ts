import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileStore, PaneTreePauses, type PausedPane, type PausedTreeStore } from '../paneTreePauses';
import type { PausedRecord, SignalDeps } from '../paneTreeSignal';
import type { ProcessRunState } from '../processState';

interface Proc { ppid: number; tty: string | null; start: number; state: ProcessRunState }

function setup(opts: { platform?: NodeJS.Platform; pane?: Partial<PausedPane> | null; stored?: PausedRecord[] } = {}) {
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
  const store: PausedTreeStore = { load: () => opts.stored ?? [], save: async (records) => { saved.push(records); } };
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
    const { pauses, procs } = setup();
    await pauses.pause('s');
    pauses.resumeAllForShutdown();
    expect(procs[10].state).toBe('running');
    expect(procs[11].state).toBe('running');
    expect(pauses.isPaused('s')).toBe(false);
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
