// A real shell under a real terminal: after pause and resume its job is
// still the terminal's foreground (the order paneTreeSignal.ts uses), and a
// paused tree force-ended leaves nothing stopped. Only processes this test
// spawns are signalled.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliberateSleep } from '../../../test-utils/waitFor';
import * as pty from 'node-pty';
import { kernelStartOf } from '../../../shared/processStartTime';
import { killRecorded, pauseTree, resumeTree, type SignalDeps } from '../paneTreeSignal';
import { readTreeTable } from '../paneTreeHealth';
import { processState } from '../processState';

/** A persist that keeps nothing. */
const noPersist = async (): Promise<void> => undefined;

const posix = process.platform === 'darwin' || process.platform === 'linux';
const shells = ['/bin/bash', '/bin/zsh', '/usr/bin/zsh'].filter((s) => posix && fs.existsSync(s));

const deps: SignalDeps = {
  readTable: async () => (await readTreeTable())?.rows ?? null,
  startOf: kernelStartOf,
  state: processState,
  kill: (pid, signal) => { process.kill(pid, signal); },
  selfPid: process.pid,
  ownUid: typeof process.getuid === 'function' ? process.getuid() : null,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: Date.now,
};

const ps = (pid: number, field: string): string => {
  try {
    return execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};
const childOf = (pid: number): number | null => {
  try {
    const out = execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).trim().split('\n')[0];
    return out ? Number(out) : null;
  } catch {
    return null;
  }
};
async function until<T>(read: () => T | null, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== null) return v;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.runIf(shells.length > 0)('pane tree pause on a real terminal', () => {
  const spawned: pty.IPty[] = [];
  afterEach(() => {
    for (const p of spawned.splice(0)) {
      const kid = childOf(p.pid);
      if (kid) { try { process.kill(kid, 'SIGKILL'); } catch { /* gone */ } }
      try { process.kill(p.pid, 'SIGCONT'); } catch { /* gone */ }
      try { p.kill('SIGKILL'); } catch { /* gone */ }
    }
  });

  async function shellWithJob(shell: string): Promise<{ term: pty.IPty; job: number; out: () => string }> {
    let output = '';
    const term = pty.spawn(shell, shell.endsWith('zsh') ? ['-f', '-i'] : ['--norc', '--noprofile', '-i'], {
      cols: 80, rows: 24, cwd: process.cwd(), env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TERM: 'xterm' },
    });
    spawned.push(term);
    term.onData((d) => { output += d; });
    // The shell prints its prompt once it reads input.
    await vi.waitFor(() => expect(output.length).toBeGreaterThan(0), { timeout: 10_000 });
    // Quoted, so the echoed command line never reads as the marker itself.
    term.write('sleep 300; echo AFTER-"JOB"\r');
    const job = await until(() => childOf(term.pid));
    return { term, job, out: () => output };
  }

  for (const shell of shells) {
    it(`${shell}: the job is still in the foreground after pause and resume`, async () => {
      const { term, job, out } = await shellWithJob(shell);
      const root = { sessionId: 's', pid: term.pid, startKernel: kernelStartOf(term.pid) ?? '' };
      const paused = await pauseTree('s', root, deps, noPersist);
      if (!paused.ok) throw new Error(paused.code);
      expect(processState(term.pid)).toBe('stopped');
      expect(processState(job)).toBe('stopped');
      // A genuine negative check: the shell, stopped, says nothing while paused.
      await deliberateSleep(300, 'the shell must stay silent while paused');
      expect(out()).not.toMatch(/suspended|Stopped/);
      expect(resumeTree(paused.record, deps)).toEqual({ ok: true });
      await vi.waitFor(() => expect(processState(job)).toBe('running'), { timeout: 10_000 });
      // A genuine negative check: nothing reports the job stopped after the resume.
      await deliberateSleep(300, 'the shell must not report the job after resume');
      // The terminal's foreground group is still the job's, and the shell said nothing.
      expect(ps(term.pid, 'tpgid')).toBe(ps(job, 'pgid'));
      expect(out()).not.toMatch(/suspended|Stopped/);
      expect(out()).not.toContain('AFTER-JOB\r\n');
    }, 20_000);
  }

  it('a paused tree force-ended leaves nothing stopped', async () => {
    const { term, job } = await shellWithJob(shells[0]);
    const root = { sessionId: 's', pid: term.pid, startKernel: kernelStartOf(term.pid) ?? '' };
    const paused = await pauseTree('s', root, deps, noPersist);
    if (!paused.ok) throw new Error(paused.code);
    expect(killRecorded(paused.record, deps)).toBeGreaterThanOrEqual(2);
    await until(() => (processState(job) === 'stopped' ? null : true));
    await until(() => (processState(term.pid) === 'stopped' ? null : true));
  }, 20_000);
});
