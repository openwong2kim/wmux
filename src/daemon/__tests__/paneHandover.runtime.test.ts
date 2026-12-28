// Panes that move between two REAL bundled daemons (Windows, docs/internal/pane-handover.md): the
// first leaves its pane for the second, and the program in it never stops. Needs the daemon
// bundle, the terminal core and wmux-native in dist/, as the packaged app has them side by side.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deliberateSleep } from '../../test-utils/waitFor';

const SUFFIX = '-handover-test';
const home = path.join(os.homedir(), `.wmux${SUFFIX}`);
const dist = path.join(process.cwd(), 'dist');
const bundle = path.join(dist, 'daemon-bundle', 'index.js');
const ready = process.platform === 'win32'
  && [bundle, path.join(dist, 'wmux-native', 'index.cjs'), path.join(dist, 'native-hooks', 'wmux-native.exe')].every((f) => fs.existsSync(f));

const PROGRAM = `
require('fs').appendFileSync(process.argv[2], process.pid + '\\n');
let n = 0;
setInterval(() => console.log('줄 ' + n++), 50);
process.stdin.on('data', (d) => { if (String(d).includes('ping')) console.log('pong ' + process.pid); });
`;

const daemons: ChildProcess[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await Promise.all(daemons.splice(0).filter((d) => d.exitCode === null && d.signalCode === null)
    .map((d) => new Promise((resolve) => { d.once('exit', resolve); d.kill('SIGKILL'); })));
  try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* a handle is still open */ }
});

async function until<T>(read: () => T | Promise<T>, met: (v: T) => boolean, what: string): Promise<T> {
  const by = Date.now() + 30_000;
  for (;;) {
    let value: T | undefined;
    try { value = await read(); if (met(value)) return value; } catch { /* not yet */ }
    if (Date.now() > by) {
      let log = '';
      try { log = fs.readFileSync(path.join(home, 'daemon.log'), 'utf8').split('\n').slice(-30).join('\n'); } catch { /* none */ }
      throw new Error(`timed out: ${what} (last: ${JSON.stringify(value)?.slice(0, 400)})\n${log}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** A pane whose root runs the program. PowerShell, since cmd.exe does not take a line of several quoted paths from an exec session. */
const running = (...args: string[]) => ({
  cmd: 'powershell.exe',
  exec: { command: `& ${[process.execPath, ...args].map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')}` },
});
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const read = (name: string): string => fs.readFileSync(path.join(home, name), 'utf8').trim();

async function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const socket = net.connect(read('daemon-pipe'));
  try {
    return await new Promise<T>((resolve, reject) => {
      let text = '';
      socket.on('error', reject);
      socket.on('close', () => reject(new Error(`${method}: closed`)));
      socket.on('data', (d) => {
        text += d.toString();
        const line = text.split('\n').find((l) => l.includes('"id":"t"'));
        if (!line || !text.includes('\n')) return;
        const reply = JSON.parse(line) as { ok: boolean; result: T; error?: unknown };
        if (reply.ok) resolve(reply.result); else reject(new Error(`${method}: ${JSON.stringify(reply.error)}`));
      });
      socket.write(`${JSON.stringify({ id: 't', method, params, token: read('daemon-auth-token') })}\n`);
    });
  } finally { socket.destroy(); }
}

async function startDaemon(): Promise<ChildProcess> {
  const env: NodeJS.ProcessEnv = { ...process.env, WMUX_DATA_SUFFIX: SUFFIX };
  // As the app starts it: everything is found beside the bundle.
  delete env.WMUX_TERMINAL_CORE_MODULE;
  const child = spawn(process.execPath, [bundle], { env, stdio: 'ignore' });
  daemons.push(child);
  await until(() => rpc<{ pid: number }>('daemon.ping'), (p) => p.pid === child.pid, 'the daemon answers');
  return child;
}
const text = async (id: string): Promise<string> => {
  const r = await rpc<{ rows?: Array<string | { text: string }> }>('daemon.readSessionText', { id, scrollback: 9000, tail: false });
  return (r.rows ?? []).map((row) => (typeof row === 'string' ? row : row.text)).join('\n');
};
const ticks = (screen: string): number[] => [...screen.matchAll(/줄 (\d+)/g)].map((m) => Number(m[1]));

// A workflow that builds all three says so, and then nothing here may skip.
describe.runIf(process.platform === 'win32' && process.env.WMUX_REQUIRE_PANE_HANDOVER === '1')('pane handover prerequisites', () => {
  it('has the daemon, the terminal core and wmux-native', () => { expect(ready).toBe(true); });
});

describe.skipIf(!ready)('two daemons, one pane', () => {
  it('the second goes on with the program the first started', async () => {
    fs.mkdirSync(home, { recursive: true });
    const program = path.join(home, 'program.cjs');
    const started = path.join(home, 'started');
    fs.writeFileSync(program, PROGRAM);
    const first = await startDaemon();
    const id = 'handover-pane';
    await rpc('daemon.createSession', { id, cwd: home, cols: 100, rows: 30, ...running(program, started) });
    const pid = Number(await until(() => fs.readFileSync(started, 'utf8').trim(), (s) => /^\d+$/.test(s), 'the program starts'));
    const before = await until(() => text(id), (s) => ticks(s).length > 30, 'its output');

    expect(await rpc('daemon.handOver')).toMatchObject({ status: 'ok', stateSaved: true, panes: 1 });
    await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
    expect(alive(pid)).toBe(true);
    expect(fs.existsSync(path.join(home, 'pane-handover.json'))).toBe(true);

    const second = await startDaemon();
    expect(second.pid).not.toBe(first.pid);
    const last = ticks(before).pop()!;
    const after = await until(() => text(id), (s) => (ticks(s).pop() ?? 0) > last + 40, 'its output goes on');
    // One run of numbers across both daemons, none missing.
    const all = ticks(after);
    expect(all).toEqual(Array.from({ length: all.length }, (_, i) => all[0] + i));
    expect(all[0]).toBeLessThan(last);
    const sessions = await rpc<Array<{ id: string; state: string; recoveredAgent?: unknown }>>('daemon.listSessions');
    expect(sessions).toEqual([expect.objectContaining({ id, state: 'detached' })]);
    expect(fs.existsSync(path.join(home, 'pane-handover.json'))).toBe(false);

    // Keys reach it, through the second daemon.
    await rpc('daemon.attachSession', { id });
    const pane = net.connect(`\\\\.\\pipe\\wmux-session-${id}`);
    sockets.push(pane);
    let live = '';
    pane.on('data', (d) => { live += d.toString(); });
    await new Promise<void>((resolve, reject) => { pane.once('connect', resolve); pane.once('error', reject); });
    pane.write(`${read('daemon-auth-token')}\n`);
    await until(() => live, (s) => s.includes('줄'), 'the pane is attached');
    pane.write('ping\r');
    await until(() => live, (s) => s.includes(`pong ${pid}`), 'the program answers');
    // It started once, and closing the pane now ends it.
    expect(fs.readFileSync(started, 'utf8')).toBe(`${pid}\n`);
    await rpc('daemon.destroySession', { id });
    await until(() => alive(pid), (up) => !up, 'the closed pane ends its program');
    await rpc('daemon.shutdown');
    await until(() => second.exitCode, (code) => code !== null, 'the second daemon ends');
  }, 120_000);

  // The console host of a pane that moved is the first daemon's child, not the second's. If the second
  // does not know it, the pane's programs look like ones a terminal took over, which a close leaves running.
  // Windows itself ends the first program seconds after the console closed, and Node's job then ends what it
  // started. So the second one is detached: nothing but the pane's stop ends that.
  it.runIf(process.platform === 'win32')('closing a pane that moved ends a program that ignores it, and a detached one it started', async () => {
    fs.mkdirSync(home, { recursive: true });
    const program = path.join(home, 'stays.cjs');
    const started = path.join(home, 'stays-pids');
    fs.writeFileSync(program, `
process.on('SIGHUP', () => {});
const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, windowsHide: true, stdio: 'ignore' });
require('fs').writeFileSync(process.argv[2], process.pid + ' ' + child.pid + ' .');
setInterval(() => {}, 1000);
`);
    const first = await startDaemon();
    const id = 'moved-pane';
    await rpc('daemon.createSession', { id, cwd: home, cols: 100, rows: 30, ...running(program, started) });
    const pids = (await until(() => fs.readFileSync(started, 'utf8'), (s) => s.endsWith('.'), 'both programs start')).split(' ').slice(0, 2).map(Number);
    // Asked twice at once, it leaves them once.
    for (const answer of await Promise.all([rpc('daemon.handOver'), rpc('daemon.handOver')])) expect(answer).toMatchObject({ status: 'ok', panes: 1 });
    await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
    const second = await startDaemon();
    expect(pids.map(alive)).toEqual([true, true]);
    await rpc('daemon.destroySession', { id });
    await until(() => pids.map(alive), (up) => !up.includes(true), 'the closed pane ends both');
    await rpc('daemon.shutdown');
    await until(() => second.exitCode, (code) => code !== null, 'the second daemon ends');
  }, 120_000);

  it('keeps what a pane has printed that nobody opened since the last start', async () => {
    fs.mkdirSync(home, { recursive: true });
    const program = path.join(home, 'unseen.cjs');
    const started = path.join(home, 'unseen-pids');
    fs.writeFileSync(program, "require('fs').appendFileSync(process.argv[2], process.pid + ' '); console.log('hello ' + process.pid); setInterval(() => {}, 1000);");
    const pids = (): string[] => fs.readFileSync(started, 'utf8').trim().split(' ');
    const stopped = await startDaemon();
    const id = 'unseen-pane';
    await rpc('daemon.createSession', { id, cwd: home, cols: 100, rows: 30, ...running(program, started) });
    await until(pids, (all) => all.length === 1, 'the program starts');
    await rpc('daemon.shutdown');
    await until(() => stopped.exitCode, (code) => code !== null, 'the daemon ends');

    // It starts anew, and its output waits for somebody to open the pane.
    const first = await startDaemon();
    const pid = (await until(pids, (all) => all.length === 2, 'it starts again'))[1];
    await deliberateSleep(1_000, 'the output arrives, but no call shows it while it is held');
    expect(await text(id)).not.toContain(`hello ${pid}`);
    expect(await rpc('daemon.handOver')).toMatchObject({ status: 'ok', panes: 1 });
    await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
    await startDaemon();
    expect(pids()).toHaveLength(2);
    await until(() => text(id), (s) => s.includes(`hello ${pid}`), 'its output is kept');
    await rpc('daemon.shutdown');
    await until(() => daemons.at(-1)!.exitCode, (code) => code !== null, 'the last daemon ends');
  }, 120_000);

  it('keeps a resume offer nobody has used yet, makes none for a pane that never had one, and finds the text of a pane that was not saved in time', async () => {
    fs.mkdirSync(home, { recursive: true });
    const state = path.join(home, 'sessions.json');
    /** What an agent that ran in the pane leaves in its record. */
    const ranClaude = (id: string, notSaved = false): void => {
      const saved = JSON.parse(fs.readFileSync(state, 'utf8')) as { sessions: Array<{ id: string; lastDetectedAgent?: string; bufferDumpPath?: string }> };
      const record = saved.sessions.find((s) => s.id === id)!;
      record.lastDetectedAgent = 'claude';
      // A save cut short leaves the file of the last snapshot, and no word of it in the record.
      if (notSaved) delete record.bufferDumpPath;
      fs.writeFileSync(state, JSON.stringify(saved));
    };
    const panes = async (): Promise<Array<[string, number, string | undefined]>> => (
      await rpc<Array<{ id: string; pid: number; resumeAgent?: string }>>('daemon.listSessions')
    ).map((s): [string, number, string | undefined] => [s.id, s.pid, s.resumeAgent]).sort();
    const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';

    const stopped = await startDaemon();
    await rpc('daemon.createSession', { id: 'offered', cmd: shell, cwd: home, cols: 100, rows: 30 });
    await rpc('daemon.shutdown');
    await until(() => stopped.exitCode, (code) => code !== null, 'the daemon ends');
    ranClaude('offered');

    const first = await startDaemon();
    await rpc('daemon.createSession', { id: 'runs-on', cmd: shell, cwd: home, cols: 100, rows: 30 });
    const before = await panes();
    expect(before).toEqual([['offered', expect.any(Number), 'claude'], ['runs-on', expect.any(Number), undefined]]);
    const printed = (await until(() => text('runs-on'), (s) => s.trim() !== '', 'the shell prints')).trim().split('\n')[0].trim();
    expect(await rpc('daemon.handOver')).toMatchObject({ status: 'ok', panes: 2 });
    await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
    ranClaude('runs-on', true);

    await startDaemon();
    expect(await panes()).toEqual(before);
    expect(await text('runs-on')).toContain(printed);
  }, 120_000);
});
