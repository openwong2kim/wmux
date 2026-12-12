// Real-process check of a pane close's stop (CapturedTree.terminate) on macOS
// and Linux: a shell with job control running a plain background job, a nohup
// job, a loop that ignores SIGTERM, and a program that started a detached
// child (a dev server's worker, an MCP server). After the shell gets its
// hangup and the stop runs, only the nohup job is left.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { SPARED_REASON, captureProcessTree } from '../verifiedTreeKill';

const posix = process.platform === 'darwin' || process.platform === 'linux';

/** Only processes this file started; each is killed by pid in afterEach. */
const started = new Set<number>();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The descendants of `root` whose command line contains `marker`. */
function findUnder(root: number, marker: string): number[] {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
  const under = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (under.has(r.ppid) && !under.has(r.pid)) { under.add(r.pid); grew = true; }
  }
  return rows.filter((r) => r.pid !== root && under.has(r.pid) && r.command.includes(marker)).map((r) => r.pid);
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

afterEach(() => {
  for (const pid of started) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  started.clear();
});

describe.skipIf(!posix)('pane close stop on real processes', () => {
  it('stops a plain job, a TERM-ignoring loop and a detached grandchild; leaves the nohup job', async () => {
    const detached = `require('child_process').spawn('sleep', ['41.4'], { detached: true, stdio: 'ignore' }).unref(); setInterval(() => {}, 1e6)`;
    const script = [
      'set -m',
      'sleep 41.1 &',
      'nohup sleep 41.2 >/dev/null 2>&1 &',
      `sh -c 'trap "" TERM; while :; do sleep 41.3; done' &`,
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(detached)} &`,
      'wait',
    ].join('\n');
    const shell = spawn('bash', ['-c', script], { detached: true, stdio: 'ignore' });
    const root = shell.pid!;
    started.add(root);
    const markers = ['sleep 41.1', 'sleep 41.2', 'sleep 41.3', 'sleep 41.4'];
    expect(await waitFor(() => markers.every((m) => findUnder(root, m).length > 0), 5000)).toBe(true);
    const pids = Object.fromEntries(markers.map((m) => [m, findUnder(root, m)]));
    for (const list of Object.values(pids)) for (const pid of list) started.add(pid);
    const loop = findUnder(root, "trap");
    for (const pid of loop) started.add(pid);

    const tree = await captureProcessTree(root, { rootIsOurs: () => true });
    expect(tree).not.toBeNull();
    // The PTY destroy's hangup to the shell, then the stop.
    process.kill(root, 'SIGHUP');
    const stop = await tree!.terminate({ graceMs: 500 });
    const result = await stop.finish();

    for (const pid of [...pids['sleep 41.1'], ...pids['sleep 41.3'], ...pids['sleep 41.4'], ...loop]) {
      expect(await waitFor(() => !isAlive(pid), 3000), `pid ${pid}`).toBe(true);
    }
    for (const pid of pids['sleep 41.2']) expect(isAlive(pid), `nohup pid ${pid}`).toBe(true);
    expect(stop.spared).toEqual(expect.arrayContaining(pids['sleep 41.2']));
    // Only the nohup job is reported, as left running.
    expect(result.ok ? [] : result.survivors.map((s) => s.reason)).toEqual(pids['sleep 41.2'].map(() => SPARED_REASON));
  }, 20_000);
});
