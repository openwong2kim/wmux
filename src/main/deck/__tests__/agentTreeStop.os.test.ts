// Stopping a My Hermes agent with what it started (POSIX): Hermes's own
// cleanup first, then the snapshot's survivors, and never a process outside
// the snapshot or one whose PID was reused.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseProcTable, stopAgentTree, treeOf, type ProcRow } from '../agentTreeStop';

const posix = process.platform !== 'win32';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A fake agent: starts a grandchild in a session of its own (as Hermes
 *  starts a tool command) and writes its PID to `pidFile`. */
function fakeAgent(dir: string, opts: { onSigint: 'cleanup' | 'ignore' | 'spawn'; grandchildIgnoresTerm: boolean }): { agent: ChildProcess; pidFile: string; latePidFile: string } {
  const pidFile = path.join(dir, 'grandchild.pid');
  const latePidFile = path.join(dir, 'late.pid');
  const grandchild = `${opts.grandchildIgnoresTerm ? "process.on('SIGTERM', () => {});" : ''} setInterval(() => {}, 1000);`;
  const script = path.join(dir, 'agent.js');
  fs.writeFileSync(script, `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { detached: true, stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
${opts.onSigint === 'cleanup'
    ? "process.on('SIGINT', () => { try { process.kill(g.pid, 'SIGKILL'); } catch {} process.exit(0); });"
    : opts.onSigint === 'spawn'
      // A tool command started after the stop began, in a session of its own, ignoring SIGTERM.
      ? `process.on('SIGINT', () => { const l = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { detached: true, stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(latePidFile)}, String(l.pid)); });`
      : "process.on('SIGINT', () => {});"}
setInterval(() => {}, 1000);
`);
  const agent = spawn(process.execPath, [script], { stdio: 'ignore' });
  return { agent, pidFile, latePidFile };
}

const spawned: number[] = [];
afterEach(() => {
  // Whatever a failed test left behind (its own processes only).
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
});

describe.skipIf(!posix)('stopAgentTree (POSIX, real processes)', () => {
  async function start(opts: Parameters<typeof fakeAgent>[1]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tree-'));
    const { agent, pidFile, latePidFile } = fakeAgent(dir, opts);
    await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').length > 0).toBe(true), { timeout: 10_000 });
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
    spawned.push(agent.pid as number, grandchild);
    const sent: Array<[number, NodeJS.Signals]> = [];
    const signal = (pid: number, sig: NodeJS.Signals): void => {
      sent.push([pid, sig]);
      process.kill(pid, sig);
    };
    return { agent: agent.pid as number, grandchild, sent, signal, dir, latePidFile };
  }

  it('an agent that cleans up on SIGINT is sent SIGINT only, and its tool command goes with its cleanup', async () => {
    const t = await start({ onSigint: 'cleanup', grandchildIgnoresTerm: false });
    await stopAgentTree(t.agent, { signal: t.signal, interruptWaitMs: 5_000, termGraceMs: 500, pollMs: 50 });
    expect(t.sent).toEqual([[t.agent, 'SIGINT']]);
    await vi.waitFor(() => expect([alive(t.agent), alive(t.grandchild)]).toEqual([false, false]), { timeout: 5_000 });
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it('an agent that ignores SIGINT, with a tool command in its own session that ignores SIGTERM: both are gone', async () => {
    const t = await start({ onSigint: 'ignore', grandchildIgnoresTerm: true });
    await stopAgentTree(t.agent, { signal: t.signal, interruptWaitMs: 300, termGraceMs: 300, pollMs: 50 });
    expect(t.sent[0]).toEqual([t.agent, 'SIGINT']);
    expect(t.sent).toContainEqual([t.grandchild, 'SIGTERM']);
    expect(t.sent).toContainEqual([t.grandchild, 'SIGKILL']);
    // Nothing outside the agent's tree was signalled.
    expect(new Set(t.sent.map(([pid]) => pid))).toEqual(new Set([t.agent, t.grandchild]));
    await vi.waitFor(() => expect([alive(t.agent), alive(t.grandchild)]).toEqual([false, false]), { timeout: 5_000 });
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

describe.skipIf(!posix)('stopAgentTree (POSIX, a command started during the stop)', () => {
  it('a tool command the agent starts after SIGINT is followed and gone at the end', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tree-'));
    const { agent, pidFile, latePidFile } = fakeAgent(dir, { onSigint: 'spawn', grandchildIgnoresTerm: true });
    await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').length > 0).toBe(true), { timeout: 10_000 });
    spawned.push(agent.pid as number, Number(fs.readFileSync(pidFile, 'utf8')));
    await stopAgentTree(agent.pid as number, { interruptWaitMs: 600, termGraceMs: 300, pollMs: 50 });
    const late = Number(fs.readFileSync(latePidFile, 'utf8'));
    spawned.push(late);
    await vi.waitFor(() => expect([alive(agent.pid as number), alive(late)]).toEqual([false, false]), { timeout: 5_000 });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('stopAgentTree (the snapshot)', () => {
  const AGENT: ProcRow = { pid: 10, ppid: 1, start: 'Thu Oct 29 10:00:00 2026' };
  const TOOL: ProcRow = { pid: 11, ppid: 10, start: 'Thu Oct 29 10:00:01 2026' };

  it('a process table that fails once is read again: the survivors are still signalled', async () => {
    const reads: Array<ProcRow[] | null> = [[AGENT, TOOL], [AGENT, TOOL], null, [{ ...TOOL, ppid: 1 }]];
    const sent: Array<[number, NodeJS.Signals]> = [];
    await stopAgentTree(10, {
      table: async () => (reads.length > 1 ? reads.shift() as ProcRow[] | null : reads[0]),
      commands: async (pids) => new Map(pids.map((p) => [p, 'sleep 60'])),
      signal: (pid, sig) => { sent.push([pid, sig]); },
      interruptWaitMs: 30, termGraceMs: 30, pollMs: 10,
    });
    expect(sent).toContainEqual([11, 'SIGTERM']);
    expect(sent).toContainEqual([11, 'SIGKILL']);
  });

  it('a table that stays unreadable stops the agent alone, while it lives, and says so', async () => {
    let reads = 0;
    const sent: Array<[number, NodeJS.Signals]> = [];
    const lines: string[] = [];
    await stopAgentTree(10, {
      table: async () => (reads++ === 0 ? [AGENT, TOOL] : null),
      signal: (pid, sig) => { sent.push([pid, sig]); },
      alive: (pid) => pid === 10,
      log: (l) => lines.push(l),
      interruptWaitMs: 30, termGraceMs: 30, pollMs: 10,
    });
    expect(sent).toEqual([[10, 'SIGINT'], [10, 'SIGTERM'], [10, 'SIGKILL']]);
    expect(lines.join('\n')).toMatch(/could not be read.*only the agent/);
  });

  it('an agent PID not in the table (gone, or reused) is not signalled at all', async () => {
    const sent: Array<[number, NodeJS.Signals]> = [];
    await stopAgentTree(10, { table: async () => [{ ...TOOL, ppid: 1 }], signal: (pid, sig) => { sent.push([pid, sig]); }, pollMs: 10 });
    expect(sent).toEqual([]);
  });

  it('skips a PID whose start time changed (reused), and signals nothing outside the tree', async () => {
    const before: ProcRow[] = [
      { pid: 10, ppid: 1, start: 'Thu Oct 29 10:00:00 2026' },
      { pid: 11, ppid: 10, start: 'Thu Oct 29 10:00:01 2026' },
      { pid: 12, ppid: 1, start: 'Thu Oct 29 09:00:00 2026' },
    ];
    // The agent is gone; PID 11 now belongs to another process, and 12 was never in the tree.
    const after: ProcRow[] = [
      { pid: 11, ppid: 1, start: 'Thu Oct 29 10:00:05 2026' },
      { pid: 12, ppid: 1, start: 'Thu Oct 29 09:00:00 2026' },
    ];
    let reads = 0;
    const sent: Array<[number, NodeJS.Signals]> = [];
    await stopAgentTree(10, {
      table: async () => (reads++ === 0 ? before : after),
      signal: (pid, sig) => { sent.push([pid, sig]); },
      interruptWaitMs: 200, termGraceMs: 50, pollMs: 10,
    });
    expect(sent).toEqual([[10, 'SIGINT']]);
  });

  it('leaves the gateway the agent started, and what runs below it, also when it is known only later', async () => {
    // Hermes 1.0 runs it below a small process of its own.
    const WRAPPER: ProcRow = { pid: 19, ppid: 10, start: 'Thu Oct 29 10:00:02 2026' };
    const GATEWAY: ProcRow = { pid: 20, ppid: 19, start: 'Thu Oct 29 10:00:02 2026' };
    const JOB: ProcRow = { pid: 21, ppid: 20, start: 'Thu Oct 29 10:00:03 2026' };
    for (const knownAt of [0, 2]) {
      let asked = 0;
      const sent: Array<[number, NodeJS.Signals]> = [];
      await stopAgentTree(10, {
        table: async () => [AGENT, TOOL, WRAPPER, GATEWAY, JOB],
        keep: () => (asked++ >= knownAt ? [20] : []),
        commands: async (pids) => new Map(pids.map((p) => [p, 'sleep 60'])),
        signal: (pid, sig) => { sent.push([pid, sig]); },
        interruptWaitMs: 30, termGraceMs: 30, pollMs: 10,
      });
      expect(new Set(sent.map(([pid]) => pid))).toEqual(new Set([10, 11]));
    }
  });

  it('stops what else the gateway\'s wrapper had started, not the wrapper or what it starts later', async () => {
    const at = 'Thu Oct 29 10:00:02 2026';
    const WRAPPER: ProcRow = { pid: 19, ppid: 10, start: at };
    const GATEWAY: ProcRow = { pid: 20, ppid: 19, start: at };
    const SIBLING: ProcRow = { pid: 22, ppid: 19, start: at };
    const LATER: ProcRow = { pid: 23, ppid: 19, start: 'Thu Oct 29 10:00:09 2026' };
    let reads = 0;
    const sent: number[] = [];
    await stopAgentTree(10, {
      // The agent goes at once; its wrapper then belongs to init.
      table: async () => (reads++ < 2 ? [AGENT, WRAPPER, GATEWAY, SIBLING] : [{ ...WRAPPER, ppid: 1 }, GATEWAY, SIBLING, LATER]),
      keep: () => [20],
      commands: async (pids) => new Map(pids.map((p) => [p, 'sleep 60'])),
      signal: (pid) => { sent.push(pid); },
      interruptWaitMs: 20, termGraceMs: 20, pollMs: 5,
    });
    expect(sent).toContain(22);
    // The later one may be the gateway again.
    for (const p of [19, 20, 23]) expect(sent).not.toContain(p);
  });

  it('a kept gateway outside the agent\'s tree does not shield what shares its parent', async () => {
    // Both under the login session's service manager (`systemd --user`).
    const MANAGER: ProcRow = { pid: 5, ppid: 1, start: 'Thu Oct 29 09:00:00 2026' };
    const OTHER: ProcRow = { pid: 30, ppid: 5, start: 'Thu Oct 29 09:30:00 2026' };
    const sent: number[] = [];
    await stopAgentTree(10, {
      table: async () => [MANAGER, OTHER, { ...AGENT, ppid: 5 }, TOOL],
      keep: () => [30],
      commands: async (pids) => new Map(pids.map((p) => [p, 'sleep 60'])),
      signal: (pid) => { sent.push(pid); },
      interruptWaitMs: 20, termGraceMs: 20, pollMs: 5,
    });
    expect(new Set(sent)).toEqual(new Set([10, 11]));
  });

  it('leaves a gateway that is still starting, known only by its command line', async () => {
    const WRAPPER: ProcRow = { pid: 19, ppid: 10, start: 'Thu Oct 29 10:00:02 2026' };
    const GATEWAY: ProcRow = { pid: 20, ppid: 19, start: 'Thu Oct 29 10:00:02 2026' };
    const JOB: ProcRow = { pid: 21, ppid: 20, start: 'Thu Oct 29 10:00:03 2026' };
    for (const gateway of ['/h/bin/python3 -m hermes_cli.main --profile default gateway run --quiet --idle-exit', '/h/python3 /h/hermes_cli/main.py gateway run']) {
      const sent: Array<[number, NodeJS.Signals]> = [];
      await stopAgentTree(10, {
        table: async () => [AGENT, TOOL, WRAPPER, GATEWAY, JOB],
        commands: async (pids) => new Map(pids.map((p) => [p, p === 20 ? gateway : 'sh -c "hermes gateway status"'])),
        signal: (pid, sig) => { sent.push([pid, sig]); },
        interruptWaitMs: 30, termGraceMs: 30, pollMs: 10,
      });
      expect(new Set(sent.map(([pid]) => pid))).toEqual(new Set([10, 11]));
    }
  });

  it('signals only the agent when the command lines below it cannot be read', async () => {
    const sent: Array<[number, NodeJS.Signals]> = [];
    const commands = vi.fn(async () => null);
    await stopAgentTree(10, { table: async () => [AGENT, TOOL], commands, signal: (pid, sig) => { sent.push([pid, sig]); }, alive: () => false, log: () => undefined, interruptWaitMs: 20, termGraceMs: 20, pollMs: 5 });
    expect(commands.mock.calls.length).toBeGreaterThan(1);
    expect(new Set(sent.map(([pid]) => pid))).toEqual(new Set([10]));
  });

  it('does not signal a live process that the command lines leave out', async () => {
    const sent: Array<[number, NodeJS.Signals]> = [];
    const NEXT: ProcRow = { pid: 20, ppid: 10, start: 'Thu Oct 29 10:00:02 2026' };
    await stopAgentTree(10, {
      table: async () => [AGENT, TOOL, NEXT],
      commands: async () => new Map([[11, 'sleep 60']]),
      signal: (pid, sig) => { sent.push([pid, sig]); },
      alive: () => false, log: () => undefined, interruptWaitMs: 20, termGraceMs: 20, pollMs: 5,
    });
    expect(new Set(sent.map(([pid]) => pid))).toEqual(new Set([10]));
  });

  it('leaves a process that turned into a gateway after its first look', async () => {
    const NEXT: ProcRow = { pid: 20, ppid: 10, start: 'Thu Oct 29 10:00:02 2026' };
    const sent: Array<[number, NodeJS.Signals]> = [];
    let looks = 0;
    await stopAgentTree(10, {
      table: async () => [AGENT, TOOL, NEXT],
      commands: async (pids) => { looks++; return new Map(pids.map((p) => [p, p === 20 && looks > 1 ? 'python3 -m hermes_cli.main gateway run' : 'hermes -p coder acp'])); },
      signal: (pid, sig) => { sent.push([pid, sig]); },
      interruptWaitMs: 20, termGraceMs: 20, pollMs: 5,
    });
    expect(sent.filter(([, sig]) => sig === 'SIGKILL').map(([pid]) => pid).sort()).toEqual([10, 11]);
  });

  it('signals nothing when the agent went away while the command lines could not be read', async () => {
    let gone = false;
    const sent: Array<[number, NodeJS.Signals]> = [];
    await stopAgentTree(10, {
      table: async () => (gone ? [TOOL] : [AGENT, TOOL]),
      commands: async () => { gone = true; return null; },
      signal: (pid, sig) => { sent.push([pid, sig]); },
      alive: () => true, log: () => undefined, interruptWaitMs: 20, termGraceMs: 20, pollMs: 5,
    });
    expect(sent).toEqual([[10, 'SIGINT']]);
  });

  it('reads the table again after the command lines: a PID that was reused meanwhile is not signalled', async () => {
    let reused = false;
    const sent: number[] = [];
    await stopAgentTree(10, {
      table: async () => [AGENT, reused ? { ...TOOL, ppid: 1, start: 'Fri Oct 30 09:00:00 2026' } : TOOL],
      commands: async (pids) => { reused = true; return new Map(pids.map((p) => [p, 'sleep 60'])); },
      signal: (pid) => { sent.push(pid); },
      interruptWaitMs: 20, termGraceMs: 20, pollMs: 5,
    });
    expect(new Set(sent)).toEqual(new Set([10]));
  });

  it('reads the table and its tree by parent PID', () => {
    const rows = parseProcTable('  10     1 Ss   Thu Oct 29 10:00:00 2026\n  11    10 S    Thu Oct 29 10:00:01 2026\n  13    11 Z+   Thu Oct 29 10:00:02 2026\n  12     1 R    Thu Oct 29 09:00:00 2026\n');
    expect(rows[1]).toEqual({ pid: 11, ppid: 10, start: 'Thu Oct 29 10:00:01 2026' });
    expect(rows[2].zombie).toBe(true);
    expect(treeOf(10, rows).map((r) => r.pid).sort()).toEqual([10, 11, 13]);
    expect(treeOf(99, rows)).toEqual([]);
  });
});
