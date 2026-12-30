import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandedPane } from '../../shared/nativeTerminalCore';
import type { PtyHandover } from '../../shared/terminalPty';
import { keptShellPids, leavePanes, paneHolding, parseNextDaemon, CRASH_LOOP_MS, standByForCrash, takePanes, type LeavingPane } from '../paneHandover';

/** For a handover, which names its sessions: nothing is looked up. */
const NOBODY = { sessions: [], createdAt: () => { throw new Error('not asked'); } };
const HOLDER = { pid: 77, created: '133', event: '412' };
let dir: string;
let file: string;
let calls: string[];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-pane-handover-')); file = path.join(dir, 'pane-handover.json'); calls = []; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function pane(id: string, pid: number, over: Partial<PtyHandover> = {}): LeavingPane {
  return {
    id, pid,
    handover: {
      leaveOutput: async () => { calls.push(`leave ${id}`); },
      handOver: () => { calls.push(`give ${id}`); return { handles: [`${pid}`, '2'], partial: Buffer.from([0xed]) }; },
      takeBack: (holder, handed) => { calls.push(`back ${id} ${holder} ${handed.handles[0]}`); },
      resumeOutput: () => { calls.push(`resume ${id}`); },
      letGo: () => { calls.push(`let go ${id}`); },
      isLeft: () => false,
      ...over,
    },
  };
}
const native = (over = {}) => ({
  paneReaperPid: () => 77,
  holdPanes: (ms: number) => { calls.push(`hold ${ms}`); return HOLDER; },
  unholdPanes: () => { calls.push('unhold'); },
  ...over,
});

describe('leavePanes', () => {
  it('leaves every pane with the reaper, then says where, and lets go only when told', async () => {
    const panes = [pane('a', 10), pane('b', 20)];
    const left = await leavePanes({ panes: () => panes, native: native(), file, graceMs: 5 });
    expect(left).toMatchObject({ ok: true, panes: 2 });
    expect(calls).toEqual(['leave a', 'leave b', 'give a', 'give b', 'hold 5']);
    if (left.ok) left.letGo();
    expect(calls.slice(-2)).toEqual(['let go a', 'let go b']);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const taken = vi.fn(() => true);
    const open = vi.fn(() => ({ taken }));
    const next = takePanes({ file, open, log: () => undefined, ...NOBODY })!;
    expect(open).toHaveBeenCalledWith(77, '133');
    expect(next).toMatchObject({ crashed: false, panes: { size: 2 } });
    expect(next.of({ id: 'b' })).toEqual({ pid: 20, pane: { handles: ['20', '2'], partial: Buffer.from([0xed]) } satisfies HandedPane });
    expect(next.done()).toBe(true);
    expect(taken).toHaveBeenCalledWith('412');
    // Read once.
    expect(takePanes({ file, open, log: () => undefined, ...NOBODY })).toBeNull();
  });

  it.each([
    ['a pane that cannot move', () => [pane('a', 10), { id: 'b', pid: 20 }], native(), 'pane b cannot move', []],
    ['no reaper', () => [pane('a', 10)], native({ paneReaperPid: () => null }), 'no pane reaper runs', []],
  ] as const)('touches nothing with %s', async (_name, panes, core, reason, expected) => {
    const all = panes();
    expect(await leavePanes({ panes: () => all, native: core, file })).toEqual({ ok: false, reason });
    expect(calls).toEqual(expected);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('goes on with every pane when one cannot be given', async () => {
    const panes = [pane('a', 10), pane('b', 20, { handOver: () => null })];
    expect(await leavePanes({ panes: () => panes, native: native(), file })).toEqual({ ok: false, reason: 'pane b cannot move now', again: true });
    expect(calls).toEqual(['leave a', 'leave b', 'give a', 'back a 77 10', 'resume a', 'resume b']);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('leaves nothing when something came up during the wait that keeps the panes here', async () => {
    let working = false;
    const panes = [pane('a', 10, { leaveOutput: async () => { working = true; } })];
    expect(await leavePanes({ panes: () => panes, native: native(), file, blocker: () => (working ? 'a chat is working' : null) })).toEqual({ ok: false, reason: 'a chat is working' });
    expect(calls).toEqual(['resume a']);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('goes on with every pane when one cannot be told to stop reading', async () => {
    const panes = [pane('a', 10), pane('b', 20, { leaveOutput: async () => { throw new Error('native fault'); } })];
    expect(await leavePanes({ panes: () => panes, native: native(), file })).toEqual({ ok: false, reason: 'native fault' });
    expect(calls).toEqual(['leave a', 'resume a', 'resume b']);
  });

  it('goes on when a pane does not stop reading, or the panes changed while it waited', async () => {
    const stuck = [pane('a', 10), pane('b', 20, { leaveOutput: () => new Promise(() => undefined) })];
    expect(await leavePanes({ panes: () => stuck, native: native(), file, leaveTimeoutMs: 5 })).toMatchObject({ ok: false });
    expect(calls).toEqual(['leave a', 'resume a', 'resume b']);
    calls = [];
    const lists = [[pane('a', 10)], [pane('a', 10), pane('c', 30)]];
    expect(await leavePanes({ panes: () => lists.shift()!, native: native(), file })).toEqual({ ok: false, reason: 'the panes changed meanwhile', again: true });
    expect(calls).toEqual(['leave a', 'resume a']);
  });

  it('says which pane is not read on when the move is off', async () => {
    const panes = [pane('a', 10, { resumeOutput: () => { throw new Error('no thread'); } }), pane('b', 20)];
    expect(await leavePanes({ panes: () => panes, native: native(), file, blocker: () => 'a chat works' }))
      .toEqual({ ok: false, reason: 'a chat works; pane a is not read on: no thread' });
    expect(calls).toEqual(['leave a', 'leave b', 'resume b']);
  });

  it('calls the reaper off too when it cannot be written down', async () => {
    const panes = [pane('a', 10)];
    const left = await leavePanes({ panes: () => panes, native: native(), file: path.join(dir, 'gone', 'x.json') });
    expect(left.ok).toBe(false);
    expect(calls).toEqual(['leave a', 'give a', 'hold 60000', 'unhold', 'back a 77 10', 'resume a']);
  });
});

describe('takePanes', () => {
  it('leaves the panes to the ordinary recovery when the file or its holder is no good', () => {
    const log = vi.fn();
    for (const text of ['', '{', '{"version":2}', '{"version":1,"holder":{"pid":1},"panes":[]}', JSON.stringify({ version: 1, holder: HOLDER, panes: [{ id: 'a' }] })]) {
      fs.writeFileSync(file, text);
      expect(takePanes({ file, open: () => ({ taken: () => true }), log, ...NOBODY })).toBeNull();
      expect(fs.existsSync(file)).toBe(false);
    }
    fs.writeFileSync(file, JSON.stringify({ version: 1, holder: HOLDER, panes: [] }));
    expect(takePanes({ file, open: () => { throw new Error('PANE_HOLDER_GONE'); }, log, ...NOBODY })).toBeNull();
    expect(log).toHaveBeenLastCalledWith('warn', expect.stringContaining('PANE_HOLDER_GONE'));
  });

  it.each(['ENOENT', 'EPERM'])('takes nothing when it cannot remove the file itself (%s): then the reaper may have, and stops the panes', (code) => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, holder: HOLDER, panes: [] }));
    const open = vi.fn(() => ({ taken: () => true }));
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }); });
    try {
      expect(takePanes({ file, open, log: () => undefined, ...NOBODY })).toBeNull();
    } finally { unlink.mockRestore(); }
    expect(open).not.toHaveBeenCalled();
  });
});

describe('after a crash', () => {
  type Known = { id: string; pid: number; state: string; pidCreatedAtFt?: string };
  /** Who gets the pane of the shell with pid 10, created at `now`. */
  const owner = (now: string | null, sessions: Known[]): string[] => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, crashed: true, holder: HOLDER, panes: [{ pid: 10, handles: ['1', '2'] }] }));
    const next = takePanes({ file, open: () => ({ taken: () => true }), log: () => undefined, sessions, createdAt: (pid) => (pid === 10 ? now : null) })!;
    expect(next).toMatchObject({ crashed: true, panes: { size: 1 } });
    const owners = sessions.filter((s) => next.of(s));
    for (const s of owners) expect(next.of(s)).toEqual({ pid: 10, pane: { handles: ['1', '2'], partial: Buffer.alloc(0) } });
    return owners.map((s) => s.id);
  };
  const known = (id: string, state: string, pidCreatedAtFt?: string, pid = 10): Known => ({ id, pid, state, ...(pidCreatedAtFt ? { pidCreatedAtFt } : {}) });

  it('keeps every cleanup off the shell of a taken pane, whichever record names it, and off no other', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, crashed: true, holder: HOLDER, panes: [10, 11, 12].map((pid) => ({ pid, handles: ['1', '2'] })) }));
    const sessions = [
      known('a', 'detached', '133'), known('old', 'detached'), known('older', 'dead'), // one shell, three records
      known('lost', 'detached', '134', 11), // its pane is not for it (a scheduled run, a Codex pane)
      known('gone', 'detached', '99', 12), // the shell is another's now
      known('b', 'detached', '135', 13), // left by no daemon
    ];
    const taken = takePanes({ file, open: () => ({ taken: () => true }), log: () => undefined, sessions, createdAt: (pid) => String(123 + pid) })!;
    const left = { of: (s: { id: string }) => (s.id === 'lost' ? undefined : taken.of(s)) };
    expect([...keptShellPids(left, sessions)]).toEqual([10]);
    expect([...keptShellPids(null, sessions)]).toEqual([]);
  });

  it('finds the panes the reaper wrote down by their shells', () => {
    expect(owner('133', [known('other', 'detached', '133', 11), known('a', 'detached', '133')])).toEqual(['a']);
  });

  it.each<[string, string | null, Known[], string[]]>([
    ['a session that ended with the same pid before does not take it', '133', [known('old', 'suspended', '99'), known('a', 'attached', '133')], ['a']],
    ['nor one still marked as running', '133', [known('old', 'detached', '99'), known('a', 'detached', '133')], ['a']],
    ['a running pane marked as suspended keeps its shell', '133', [known('old', 'detached', '99'), known('a', 'suspended', '133')], ['a']],
    ['with no time to read, a running session goes first', null, [known('old', 'suspended', '99'), known('a', 'detached', '133')], ['a']],
    ['a recorded time that matches goes before a session with none', '133', [known('old', 'detached'), known('a', 'suspended', '133')], ['a']],
    ['a session from before times were recorded still gets it', '133', [known('a', 'detached')], ['a']],
    ['it is nobody\'s when the shell is another process now', '133', [known('old', 'detached', '99')], []],
    ['a dead session never gets it', '133', [known('a', 'dead', '133')], []],
  ])('one session takes a pane: %s', (_what, now, sessions, expected) => {
    expect(owner(now, sessions)).toEqual(expected);
  });

  it('a daemon that took panes from a crash must run a while before its own crash leaves them again', () => {
    vi.useFakeTimers();
    try {
      const core = { standByForCrash: vi.fn() };
      const opts = { native: core, file, daemonJob: () => 0x1f4n, log: () => undefined };
      standByForCrash({ ...opts, afterCrash: false });
      expect(core.standByForCrash).toHaveBeenCalledWith(60_000, file, '500');
      core.standByForCrash.mockClear();
      standByForCrash({ ...opts, daemonJob: () => null, afterCrash: true });
      vi.advanceTimersByTime(CRASH_LOOP_MS - 1);
      expect(core.standByForCrash).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(core.standByForCrash).toHaveBeenCalledWith(60_000, file, undefined);
    } finally { vi.useRealTimers(); }
  });

  it('a core without it, or a refusal, leaves the panes to end with a crash', () => {
    const log = vi.fn();
    standByForCrash({ native: {}, file, daemonJob: () => null, afterCrash: false, log });
    expect(log).not.toHaveBeenCalled();
    standByForCrash({ native: { standByForCrash: () => { throw new Error('no'); } }, file, daemonJob: () => null, afterCrash: false, log });
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('no'));
  });
});

describe('macOS and Linux', () => {
  it('this process holds its own panes', () => {
    const holding = paneHolding({}, 'linux');
    expect(holding.paneReaperPid!()).toBe(process.pid);
    expect(holding.holdPanes!(1).pid).toBe(process.pid);
    const core = native();
    expect(paneHolding(core, 'win32')).toBe(core);
  });

  it('takes only a whole description of the next daemon', () => {
    const file = path.resolve('/bin/node');
    const next = { file, args: ['daemon.js'], env: { A: '1' } };
    expect(parseNextDaemon(next)).toEqual(next);
    for (const bad of [undefined, null, {}, { ...next, file: 'node' }, { ...next, args: [1] }, { ...next, args: 'x' }, { ...next, env: { A: 1 } }, { ...next, env: undefined }, { ...next, args: ['a\0b'] }]) {
      expect(parseNextDaemon(bad)).toBeNull();
    }
  });
});
