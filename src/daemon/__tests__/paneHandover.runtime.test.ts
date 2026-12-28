// Panes that move between two REAL bundled daemons (docs/internal/pane-handover.md): the first
// leaves its pane for the second, and the program in it never stops. On macOS and Linux the
// second is the same process, after an exec. Needs the daemon bundle and the terminal core in
// dist/, on Windows wmux-native too, as the packaged app has them side by side.
// WMUX_PANE_HANDOVER_APP names a packaged app's program: then its daemon runs, on its Electron.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deliberateSleep } from '../../test-utils/waitFor';
import { daemonProcessArgs } from '../../shared/daemon/daemonLauncherCore';

const SUFFIX = '-handover-test';
const home = path.join(os.homedir(), `.wmux${SUFFIX}`);
const win = process.platform === 'win32';
const app = process.env.WMUX_PANE_HANDOVER_APP ? path.resolve(process.env.WMUX_PANE_HANDOVER_APP) : null;
const dist = app ? path.join(path.dirname(app), ...(process.platform === 'darwin' ? ['..', 'Resources'] : ['resources'])) : path.join(process.cwd(), 'dist');
const bundle = path.join(dist, 'daemon-bundle', 'index.js');
/** What runs a daemon, and as the app has it run. */
const runtime = app ?? process.execPath;
const asNode = app ? { ELECTRON_RUN_AS_NODE: '1' } : {};
const ready = [bundle, path.join(dist, 'wmux-native', 'index.cjs'), ...(win ? [path.join(dist, 'native-hooks', 'wmux-native.exe')] : [])].every((f) => fs.existsSync(f));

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

async function until<T>(read: () => T | Promise<T>, met: (v: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const by = Date.now() + ms;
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
/** A pane whose root runs the program. PowerShell on Windows, since cmd.exe does not take a line of several quoted paths from an exec session. */
const running = (...args: string[]) => win ? {
  cmd: 'powershell.exe',
  exec: { command: `& ${[process.execPath, ...args].map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')}` },
} : { cmd: '/bin/sh', exec: { command: [process.execPath, ...args].map((a) => `"${a}"`).join(' ') } };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const read = (name: string): string => fs.readFileSync(path.join(home, name), 'utf8').trim();

/** `asApp`: over a connection that said it is the app, which some calls are kept for. */
async function rpc<T>(method: string, params: Record<string, unknown> = {}, asApp = false): Promise<T> {
  const socket = net.connect(read('daemon-pipe'));
  try {
    return await new Promise<T>((resolve, reject) => {
      let text = '';
      socket.on('error', reject);
      socket.on('close', () => reject(new Error(`${method}: closed`)));
      socket.on('data', (d) => {
        text += d.toString();
        // Whole lines only: the last one may still be arriving.
        const line = text.split('\n').slice(0, -1).find((l) => l.includes('"id":"t"'));
        if (!line) return;
        const reply = JSON.parse(line) as { ok: boolean; result: T; error?: unknown };
        if (reply.ok) resolve(reply.result); else reject(new Error(`${method}: ${JSON.stringify(reply.error)}`));
      });
      if (asApp) socket.write(`${JSON.stringify({ id: 'app', method: 'daemon.client.identify', params: { role: 'main' }, token: read('daemon-auth-token') })}\n`);
      socket.write(`${JSON.stringify({ id: 't', method, params, token: read('daemon-auth-token') })}\n`);
    });
  } finally { socket.destroy(); }
}

async function startDaemon(): Promise<ChildProcess> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...asNode, WMUX_DATA_SUFFIX: SUFFIX };
  // As the app starts it: everything is found beside the bundle.
  delete env.WMUX_TERMINAL_CORE_MODULE;
  const child = spawn(runtime, daemonProcessArgs(bundle), { env, stdio: 'ignore' });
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
describe.runIf(process.env.WMUX_REQUIRE_PANE_HANDOVER === '1')('pane handover prerequisites', () => {
  it('has the daemon, the terminal core and, on Windows, wmux-native', () => { expect(ready).toBe(true); });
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

    const next = { file: runtime, args: daemonProcessArgs(bundle), env: { ...asNode, WMUX_SPAWNED_BY_VERSION: '99.0.0' } };
    expect(await rpc('daemon.handOver', win ? {} : { next })).toMatchObject({ status: 'ok', stateSaved: true, panes: 1 });
    let second = first;
    if (win) {
      await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
      expect(alive(pid)).toBe(true);
      expect(fs.existsSync(path.join(home, 'pane-handover.json'))).toBe(true);
      second = await startDaemon();
      expect(second.pid).not.toBe(first.pid);
    } else {
      await until(() => rpc<{ pid: number; spawnedByVersion: string }>('daemon.ping'), (p) => p.spawnedByVersion === '99.0.0' && p.pid === first.pid, 'the next daemon answers');
      expect(first.exitCode).toBeNull();
    }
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
    const pane = net.connect(win ? `\\\\.\\pipe\\wmux-session-${id}` : path.join(home, `session-${id}.sock`));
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

  // The crash case is Windows only: elsewhere a pane is its daemon's child.
  it.runIf(win)('a crash leaves the pane to the next daemon, but not twice in a row', async () => {
    fs.mkdirSync(home, { recursive: true });
    const program = path.join(home, 'program.cjs');
    const started = path.join(home, 'started-crash');
    fs.writeFileSync(program, PROGRAM);
    const first = await startDaemon();
    const id = 'crash-pane';
    await rpc('daemon.createSession', { id, cwd: home, cols: 100, rows: 30, ...running(program, started) });
    const pid = Number(await until(() => fs.readFileSync(started, 'utf8').trim(), (s) => /^\d+$/.test(s), 'the program starts'));
    await until(() => text(id), (s) => ticks(s).length > 5, 'its output');
    // TerminateProcess: the daemon runs nothing more.
    first.kill();
    await until(() => fs.existsSync(path.join(home, 'pane-handover.json')), (there) => there, 'the reaper says where the pane is');
    expect(alive(pid)).toBe(true);

    const second = await startDaemon();
    const now = ticks(await until(() => text(id), (s) => ticks(s).length > 0, 'the pane goes on')).pop()!;
    await until(() => text(id), (s) => (ticks(s).pop() ?? 0) > now + 20, 'its output goes on');
    expect(alive(pid)).toBe(true);
    expect(fs.readFileSync(started, 'utf8')).toBe(`${pid}\n`);
    expect(await rpc('daemon.listSessions')).toEqual([expect.objectContaining({ id, state: 'detached' })]);

    second.kill();
    await until(() => alive(pid), (up) => !up, 'a second crash soon after ends the pane');
    expect(fs.existsSync(path.join(home, 'pane-handover.json'))).toBe(false);
  }, 120_000);

  // The console host of a pane that moved is the first daemon's child, not the second's. If the second
  // does not know it, the pane's programs look like ones a terminal took over, which a close leaves running.
  // Windows itself ends the first program seconds after the console closed, and Node's job then ends what it
  // started. So the second one is detached: nothing but the pane's stop ends that.
  it.runIf(win)('closing a pane that moved ends a program that ignores it, and a detached one it started', async () => {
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

  // ConPTY passes on what its screen looks like, not every byte, so 8 MB of it would say nothing on Windows.
  it.skipIf(win)('keeps what a long-running program set before the saved text began, and is asked twice at once without harm', async () => {
    fs.mkdirSync(home, { recursive: true });
    const program = path.join(home, 'long.cjs');
    fs.writeFileSync(program, `
process.stdout.write('\\x1b[?1049h\\x1b[?2004h');
let n = 0;
const row = 'x'.repeat(99) + '\\r\\n';
(function more() { if (n++ < 95) process.stdout.write(row.repeat(1000), more); else console.log('long done'); })();
process.stdin.on('data', (d) => { if (String(d).includes('ping')) console.log('pong ' + process.pid); });
`);
    await startDaemon();
    const id = 'long-pane';
    await rpc('daemon.createSession', { id, cwd: home, cols: 100, rows: 30, ...running(program) });
    await until(() => text(id), (s) => s.includes('long done'), 'more than a ring of output');
    const next = { file: runtime, args: daemonProcessArgs(bundle), env: { ...asNode, WMUX_SPAWNED_BY_VERSION: '99.0.0' } };
    const answers = await Promise.all([1, 2].map(() => rpc('daemon.handOver', { next })));
    expect(answers).toEqual([1, 2].map(() => expect.objectContaining({ status: 'ok', panes: 1 })));
    await until(() => rpc<{ spawnedByVersion: string }>('daemon.ping'), (p) => p.spawnedByVersion === '99.0.0', 'the next daemon answers');

    await rpc('daemon.attachSession', { id });
    const pane = net.connect(path.join(home, `session-${id}.sock`));
    sockets.push(pane);
    let live = '';
    pane.on('data', (d) => { live += d.toString(); });
    await new Promise<void>((resolve, reject) => { pane.once('connect', resolve); pane.once('error', reject); });
    pane.write(`${read('daemon-auth-token')}\n`);
    await until(() => live, (s) => s.includes('long done'), 'the pane is attached');
    expect(['\x1b[?1049h', '\x1b[?2004h'].filter((mode) => !live.includes(mode))).toEqual([]);
    pane.write('ping\r');
    await until(() => live, (s) => s.includes('pong'), 'the program answers');
    await rpc('daemon.shutdown');
    await until(() => daemons.at(-1)!.exitCode, (code) => code !== null, 'the last daemon ends');
  }, 120_000);

  it.skipIf(win)('a paused pane stays paused, and goes on in the next daemon only when it is resumed', async () => {
    fs.mkdirSync(home, { recursive: true });
    const count = path.join(home, 'count');
    await startDaemon();
    const id = 'paused-pane';
    await rpc('daemon.createSession', { id, cmd: '/bin/sh', cwd: home, cols: 100, rows: 30 });
    await rpc('daemon.attachSession', { id });
    const pane = net.connect(path.join(home, `session-${id}.sock`));
    sockets.push(pane);
    await new Promise<void>((resolve, reject) => { pane.once('connect', resolve); pane.once('error', reject); });
    pane.write(`${read('daemon-auth-token')}\n`);
    const ticksNow = (): number => fs.statSync(count).size;
    await until(() => { pane.write(`(while :; do printf . >> '${count}'; sleep 0.05; done)\r`); return ticksNow(); }, (n) => n > 5, 'the program runs');
    expect(await rpc('session.treePause', { sessionId: id }, true)).toEqual({ ok: true });
    const before = ticksNow();
    const next = { file: runtime, args: daemonProcessArgs(bundle), env: { ...asNode, WMUX_SPAWNED_BY_VERSION: '99.0.0' } };
    expect(await rpc('daemon.handOver', { next })).toMatchObject({ status: 'ok', panes: 1 });
    await until(() => rpc<{ spawnedByVersion: string }>('daemon.ping'), (p) => p.spawnedByVersion === '99.0.0', 'the next daemon answers');
    await until(() => rpc('session.treePausedList', {}, true), (list) => JSON.stringify(list).includes(id), 'the next daemon lists it as paused');
    expect(ticksNow()).toBe(before);
    expect(await rpc('session.treeResume', { sessionId: id }, true)).toEqual({ ok: true });
    await until(ticksNow, (n) => n > before + 5, 'it goes on');
    await rpc('daemon.shutdown');
    await until(() => daemons.at(-1)!.exitCode, (code) => code !== null, 'the last daemon ends');
  }, 120_000);

  // An agent that sits at its limit prints nothing and sends no hook: the next daemon has to look for it.
  it('sends the continue armed for the end of a usage limit, to an agent that has said nothing since the move', async () => {
    fs.mkdirSync(home, { recursive: true });
    const agentLog = path.join(home, 'agent.log');
    const agent = path.join(process.cwd(), 'scripts', 'fixtures', 'fake-agents', 'claude.mjs');
    const events = (): Array<{ event: string; text?: string }> => fs.readFileSync(agentLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; text?: string });
    const first = await startDaemon();
    const id = 'limit-pane';
    await rpc('daemon.createSession', { id, cmd: win ? 'powershell.exe' : '/bin/sh', cwd: home, cols: 100, rows: 30 });
    await rpc('daemon.attachSession', { id });
    const pane = net.connect(win ? `\\\\.\\pipe\\wmux-session-${id}` : path.join(home, `session-${id}.sock`));
    sockets.push(pane);
    pane.on('data', () => undefined);
    await new Promise<void>((resolve, reject) => { pane.once('connect', resolve); pane.once('error', reject); });
    pane.write(`${read('daemon-auth-token')}\n`);
    await until(() => text(id), (s) => s.trim() !== '', 'the shell prints');
    pane.write(win ? `$env:FAKE_AGENT_LOG='${agentLog}'; & '${process.execPath}' '${agent}'\r` : `FAKE_AGENT_LOG='${agentLog}' '${process.execPath}' '${agent}'\r`);
    await until(events, (all) => all.some((e) => e.event === 'start'), 'the agent starts');
    const named = () => rpc<{ agentName: string | null; agentVerified: boolean }>('daemon.getAgentName', { id });
    await until(named, (a) => a.agentVerified && a.agentName === 'Claude Code', 'the agent is named');

    await rpc('daemon.hooks.signal', { kind: 'agent.stop_failure', agent: 'claude', ptyId: id, cwd: home, ts: Date.now(), payload: { error: 'rate_limit', last_assistant_message: "You've hit your limit" } });
    // Due 30 s after the reset, and so only in the next daemon.
    expect(await rpc('daemon.usageLimit.update', { id, patch: { autoResume: true, resetsAt: Date.now() + 3_000 } }, true)).toEqual({ ok: true });
    pane.destroy();

    if (win) {
      expect(await rpc('daemon.handOver')).toMatchObject({ status: 'ok', panes: 1 });
      await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
      await startDaemon();
    } else {
      const next = { file: runtime, args: daemonProcessArgs(bundle), env: { ...asNode, WMUX_SPAWNED_BY_VERSION: '99.0.0' } };
      expect(await rpc('daemon.handOver', { next })).toMatchObject({ status: 'ok', panes: 1 });
      await until(() => rpc<{ spawnedByVersion: string }>('daemon.ping'), (p) => p.spawnedByVersion === '99.0.0', 'the next daemon answers');
    }
    expect(events().filter((e) => e.event === 'prompt')).toEqual([]);
    await until(named, (a) => a.agentVerified && a.agentName === 'Claude Code', 'the next daemon names the agent');
    expect(await rpc('daemon.usageLimit.list')).toMatchObject({ limits: [{ ptyId: id, autoResume: true }] });
    const sent = () => events().filter((e) => e.event === 'prompt').map((e) => e.text);
    await until(sent, (all) => all.length > 0, 'the continue', 100_000);
    expect(sent()).toEqual(['Continue from where you left off.']);
    await rpc('daemon.shutdown');
    await until(() => daemons.at(-1)!.exitCode, (code) => code !== null, 'the last daemon ends');
  }, 240_000);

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
    if (win) {
      expect(await rpc('daemon.handOver')).toMatchObject({ status: 'ok', panes: 1 });
      await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
      await startDaemon();
    } else {
      const next = { file: runtime, args: daemonProcessArgs(bundle), env: { ...asNode, WMUX_SPAWNED_BY_VERSION: '99.0.0' } };
      expect(await rpc('daemon.handOver', { next })).toMatchObject({ status: 'ok', panes: 1 });
      await until(() => rpc<{ spawnedByVersion: string }>('daemon.ping'), (p) => p.spawnedByVersion === '99.0.0', 'the next daemon answers');
    }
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
    const shell = win ? 'powershell.exe' : '/bin/sh';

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
    if (win) {
      expect(await rpc('daemon.handOver')).toMatchObject({ status: 'ok', panes: 2 });
      await until(() => first.exitCode, (code) => code === 0, 'the first daemon ends');
      ranClaude('runs-on', true);
      await startDaemon();
    } else {
      // Here the next daemon starts at once, so it writes the record itself, first of all.
      const file = path.join(home, 'next.cjs');
      fs.writeFileSync(file, `
const fs = require('fs');
const saved = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const record = saved.sessions.find((s) => s.id === 'runs-on');
record.lastDetectedAgent = 'claude';
delete record.bufferDumpPath;
fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(saved));
process.argv[1] = ${JSON.stringify(bundle)};
require(process.argv[1]);
`);
      // And a helper of the daemon is still running then, which the next one has to collect.
      const left = 'sleep 2 & echo $! > helper; echo "$WMUX_DAEMON_LEFT_CHILDREN" > children; export WMUX_DAEMON_LEFT_CHILDREN="$WMUX_DAEMON_LEFT_CHILDREN,$!"; exec "$@"';
      const next = { file: '/bin/sh', args: ['-c', `cd '${home}'; ${left}`, 'sh', runtime, ...daemonProcessArgs(file)], env: { ...asNode, WMUX_SPAWNED_BY_VERSION: '99.0.0' } };
      expect(await rpc('daemon.handOver', { next })).toMatchObject({ status: 'ok', panes: 2 });
      await until(() => rpc<{ spawnedByVersion: string }>('daemon.ping'), (p) => p.spawnedByVersion === '99.0.0', 'the next daemon answers');
    }
    expect(await panes()).toEqual(before);
    expect(await text('runs-on')).toContain(printed);
    if (!win) {
      // An exited child nobody collected still counts as alive.
      await until(() => alive(Number(read('helper'))), (up) => !up, 'the helper is collected');
      // The shells were its children too, and their exits are still the panes' to report.
      const shells = before.map(([, pid]) => pid);
      expect(read('children').split(',').map(Number)).toEqual(expect.arrayContaining(shells));
      process.kill(shells[0], 'SIGKILL');
      await until(() => rpc<Array<{ id: string; state: string; exitCode?: number | null }>>('daemon.listSessions'), (all) => all.find((x) => x.id === 'offered')?.state !== 'detached', 'its exit is reported');
    }
    // A killed daemon leaves its panes for a minute, and their shells stand in the folder that goes next.
    await rpc('daemon.shutdown');
    await until(() => daemons.at(-1)!.exitCode, (code) => code !== null, 'the last daemon ends');
  }, 120_000);
});
