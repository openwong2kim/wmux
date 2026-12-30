// A running pane moved between processes on the real core (Windows, `pane-handover-v1`): the
// process that opened it hands it over and ends, and this one goes on with the same program.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadNativeTerminalCore, nativeCorePath, type HandedPane, type NativePaneHolder, type PanesHeld } from '../nativeTerminalCore';
import { bindViewerHold } from '../../daemon/viewerHold';
import { deliberateSleep } from '../../test-utils/waitFor';
import { adoptTerminalPty, bundledConptyPath, spawnTerminalPty, type TerminalPty } from '../terminalPty';

const native = (() => {
  try { return loadNativeTerminalCore('pane-handover-v1'); } catch { return null; }
})();
it.runIf(process.env.WMUX_REQUIRE_PANE_HANDOVER === '1')('the core can hand panes over here (else every case below is skipped)', () => {
  expect(native).not.toBeNull();
});
const core = process.platform === 'win32' && native ? nativeCorePath() : '';
/** The built `wmux-native` (native-hooks.yml names it); the reaper's cases skip without it. */
const helper = process.env.WMUX_NATIVE_HOOKS_BIN ?? '';
const conpty = bundledConptyPath(path.resolve('node_modules/node-pty/package.json'), process.arch);

/** Prints one line per number for as long as it runs, each with characters of several bytes. */
const COUNTER = `let n = 0; setInterval(() => { for (let i = 0; i < 20; i++) console.log('줄 ' + n++ + ' 끝'); }, 5);
process.stdin.on('data', (d) => { if (String(d).includes('q')) process.exit(7); });`;

/** Opens the pane, reads it for a while, hands it over and is gone: to the process argv[4], or to
 *  a pane reaper of its own (the program argv[4]) that holds it for argv[5] ms. */
const OPENER = `
const [core, conpty, counter, holder, ms] = process.argv.slice(2);
const { NativeTransport, startPaneReaper, holdPanes } = require(core);
const reaper = ms ? startPaneReaper(holder).pid : Number(holder);
const env = Object.fromEntries(Object.entries(process.env));
let text = '', leaving = false, left = false;
const pane = new NativeTransport(process.execPath, [counter], process.cwd(), env, 100, 30, () => pump(), conpty);
function pump() {
  if (left) return;
  const read = pane.readChunk(false);
  text += read.chunk.text;
  read.chunk.dispose();
  if (read.more) setImmediate(pump);
  // ConPTY holds its first output for up to 3 s until a terminal answers its query, so wait for lines, not for a time.
  if (!leaving && text.split('끝').length > 30) { leaving = true; pane.leaveOutput(); }
  if (!read.eof) return;
  left = true;
  process.stdout.write(JSON.stringify({ pid: pane.pid, text, pane: pane.handOver(reaper), held: ms ? holdPanes(Number(ms)) : null }), () => process.exit(0));
}
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-handover-'));
const counter = path.join(dir, 'counter.cjs');
fs.writeFileSync(counter, COUNTER);
const open: TerminalPty[] = [];
afterEach(() => { for (const pty of open.splice(0)) pty.dispose?.(); });

interface Handed { pid: number; text: string; pane: HandedPane; held: PanesHeld | null }
async function openerHands(...holder: string[]): Promise<Handed> {
  const opener = path.join(dir, 'opener.cjs');
  fs.writeFileSync(opener, OPENER);
  const child = spawn(process.execPath, [opener, core, conpty, counter, ...holder], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  await new Promise((r) => child.once('close', r));
  const handed = JSON.parse(out) as Omit<Handed, 'pane'> & { pane: { handles: string[]; partial: { data: number[] } } };
  expect(numbers(handed.text).length).toBeGreaterThan(20);
  return { ...handed, pane: { handles: handed.pane.handles, partial: Buffer.from(handed.pane.partial.data) } };
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The terminals this process holds a master of, by index (Linux): read from its own descriptors,
 *  not from what the `tty` of the machine prints. */
const terminals = (): string[] => fs.readdirSync('/proc/self/fdinfo').flatMap((fd) => {
  try { return /^tty-index:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1] ?? []; } catch { return []; }
});
/** The program ended, with output nobody read. macOS keeps it in its exit until that is read. */
async function exitedUnread(pid: number): Promise<void> {
  if (process.platform !== 'darwin') await until(() => !alive(pid));
  await deliberateSleep(300, 'the exit must have reached the pane, which tells nobody yet');
}
const numbers = (text: string): number[] => [...text.matchAll(/줄 (\d+) 끝/g)].map((m) => Number(m[1]));
async function until(met: () => boolean, ms = 20_000): Promise<void> {
  const by = Date.now() + ms;
  while (!met()) {
    if (Date.now() > by) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const anyCore = (() => { try { loadNativeTerminalCore('pty-v1'); return nativeCorePath(); } catch { return ''; } })();
it.skipIf(!anyCore)('a closed pane does not keep its process running', async () => {
  const script = path.join(dir, 'closes.cjs');
  fs.writeFileSync(script, `
const [core, conpty] = process.argv.slice(2);
const { NativeTransport } = require(core);
const pane = new NativeTransport(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], process.cwd(), { ...process.env }, 80, 24, () => {}, process.platform === 'win32' ? conpty : undefined);
globalThis.pane = pane;
setTimeout(() => { pane.close(); console.log('closed'); }, 500);
`);
  const child = spawn(process.execPath, [script, anyCore, conpty], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  try {
    await until(() => child.exitCode !== null, 20_000);
    expect(out).toContain('closed');
    expect(child.exitCode).toBe(0);
  } finally { child.kill(); }
}, 40_000);

describe.skipIf(!core)('a pane moved to another process', () => {
  /** Goes on with a handed pane: the same program, every line once and in order, and its exit. */
  async function goesOn(handed: Handed, holder: NativePaneHolder, whenRunning: () => Promise<void> = async () => undefined): Promise<void> {
    const pty = adoptTerminalPty(holder, handed.pane, process.execPath, { cols: 100, rows: 30 }) as TerminalPty;
    open.push(pty);
    expect(pty.pid).toBe(handed.pid);
    let text = handed.text;
    let exit: number | undefined;
    pty.onData((d) => { text += d; });
    pty.onExit((e) => { exit = e.exitCode; });
    const more = async (): Promise<void> => { const n = numbers(text).length; await until(() => numbers(text).length > n + 200); };
    await more();
    await whenRunning();
    await more();
    const seen = numbers(text);
    const last = seen[seen.length - 1];
    expect(text).not.toContain('\uFFFD');
    expect(seen.filter((n, i) => i === 0 || n !== seen[i - 1])).toEqual(Array.from({ length: last + 1 }, (_, i) => i));
    pty.write('q\r');
    await until(() => exit !== undefined);
    expect(exit).toBe(7);
  }

  it('goes on with the same program, no output lost, and reports its exit', async () => {
    const handed = await openerHands(String(process.pid));
    await goesOn(handed, new native!.PaneHolder!(process.pid));
  }, 60_000);

  it.skipIf(!helper)('waits in the pane reaper, which ends once it was taken', async () => {
    const handed = await openerHands(helper, '60000');
    const { pid, created, event } = handed.held!;
    expect(() => new native!.PaneHolder!(pid, '1')).toThrow(/PANE_HOLDER_GONE/);
    await goesOn(handed, new native!.PaneHolder!(pid, created), async () => {
      expect(new native!.PaneHolder!(pid, created).taken(event)).toBe(true);
      await until(() => !alive(pid));
    });
  }, 60_000);

  it.skipIf(!helper)('is stopped when nobody takes it in time', async () => {
    const handed = await openerHands(helper, '3000');
    expect(alive(handed.pid)).toBe(true);
    await until(() => !alive(handed.pid));
    await until(() => !alive(handed.held!.pid));
  }, 60_000);

  it('goes on here when the move is called off', async () => {
    const pty = spawnTerminalPty(process.execPath, [counter], { cols: 100, rows: 30, useConptyDll: true }) as TerminalPty;
    open.push(pty);
    let text = '';
    pty.onData((d) => { text += d; });
    await until(() => numbers(text).length > 20);
    await pty.handover!.leaveOutput();
    const left = text;
    await deliberateSleep(300, 'nothing may arrive while the output is left alone');
    expect(text).toBe(left);
    pty.handover!.resumeOutput();
    await until(() => numbers(text).length > numbers(left).length + 200);
    expect(text).not.toContain('\uFFFD');
  }, 60_000);
});

describe.runIf(native)('a pane whose move is called off', () => {
  it.each(['before', 'while', 'after'])('stays paused when the move is called off: paused %s its output was left', async (when) => {
    const pty = spawnTerminalPty(process.execPath, [counter], { cols: 100, rows: 30, useConptyDll: true }) as TerminalPty;
    open.push(pty);
    let text = '';
    pty.onData((d) => { text += d; });
    await until(() => numbers(text).length > 20);
    if (when === 'before') pty.pause();
    const leaving = pty.handover!.leaveOutput();
    if (when === 'while') pty.pause();
    await leaving;
    if (when === 'after') pty.pause();
    pty.handover!.resumeOutput();
    expect(pty.outputHeld).toBe(true);
    const left = text;
    await deliberateSleep(300, 'nothing may arrive while the pane is paused');
    expect(text).toBe(left);
    pty.resume();
    await until(() => numbers(text).length > numbers(left).length + 20);
  }, 60_000);

  it('goes on when only a viewer asked to hold it while its output was left', async () => {
    const pty = spawnTerminalPty(process.execPath, [counter], { cols: 100, rows: 30, useConptyDll: true }) as TerminalPty;
    open.push(pty);
    let text = '';
    pty.onData((d) => { text += d; });
    await until(() => numbers(text).length > 20);
    const pipe: { onHoldChange?: (held: boolean) => boolean } = {};
    bindViewerHold(pipe, () => pty, () => true);
    const leaving = pty.handover!.leaveOutput();
    expect(pipe.onHoldChange?.(true)).toBe(false);
    await leaving;
    pty.handover!.resumeOutput();
    expect(pty.outputHeld).toBe(false);
    const left = numbers(text).length;
    await until(() => numbers(text).length > left + 20);
    // From here on the viewer's hold counts again, and its release lets the pane go on.
    expect(pipe.onHoldChange?.(true)).toBe(true);
    pipe.onHoldChange?.(false);
    expect(pty.outputHeld).toBe(false);
  }, 60_000);

  it('gives what its program printed last when that exited while its output was left', async () => {
    const script = path.join(dir, 'last.cjs');
    fs.writeFileSync(script, `console.log('up');
process.stdin.on('data', (d) => { if (String(d).includes('q')) { console.log('the last line'); process.exit(7); } });`);
    const pty = spawnTerminalPty(process.execPath, [script], { cols: 100, rows: 30, useConptyDll: true }) as TerminalPty;
    open.push(pty);
    let text = '';
    let exitCode: number | undefined;
    pty.onData((d) => { text += d; });
    pty.onExit((e) => { exitCode = e.exitCode; });
    await until(() => text.includes('up'));
    await pty.handover!.leaveOutput();
    pty.write('q\r');
    await exitedUnread(pty.pid);
    expect(exitCode).toBeUndefined();
    pty.handover!.resumeOutput();
    await until(() => exitCode !== undefined);
    expect(text).toContain('the last line');
    expect(exitCode).toBe(7);
  }, 60_000);
});

describe.runIf(native && process.platform !== 'win32')('a pane kept across an exec', () => {
  it('stays when its program has not read its input, which it still gets', async () => {
    const pty = spawnTerminalPty('/bin/sh', ['-c', 'stty raw -echo; echo up; sleep 2; head -c 200000 | wc -c; sleep 60'], { cols: 100, rows: 30 }) as TerminalPty;
    open.push(pty);
    let text = '';
    let exited = false;
    pty.onData((d) => { text += d; });
    pty.onExit(() => { exited = true; });
    await until(() => text.includes('up'));
    pty.write('a'.repeat(200_000));
    await pty.handover!.leaveOutput();
    await deliberateSleep(300, 'the writer must see that it was left');
    expect(pty.handover!.handOver(process.pid)).toBeNull();
    pty.handover!.resumeOutput();
    await until(() => text.includes('200000'));
    expect(exited).toBe(false);
  }, 60_000);

  it('goes on after it was asked twice to leave its output, and the move was called off', async () => {
    const pty = spawnTerminalPty('/bin/cat', [], { cols: 100, rows: 30 }) as TerminalPty;
    open.push(pty);
    let text = '';
    let exited = false;
    pty.onData((d) => { text += d; });
    pty.onExit(() => { exited = true; });
    for (const word of ['one', 'two', 'three']) {
      void pty.handover!.leaveOutput();
      await pty.handover!.leaveOutput();
      pty.handover!.resumeOutput();
      pty.write(`${word}\n`);
      await until(() => exited || text.includes(word), 5_000);
      expect(exited).toBe(false);
    }
  }, 60_000);

  // Out of descriptors, the reader cannot start. The second try waited for ever for a wake the first had taken out.
  it('reads on at the second try when its reader could not start at the first', async () => {
    const script = path.join(dir, 'retry.cjs');
    fs.writeFileSync(script, `
const fs = require('fs');
const { NativeTransport } = require(process.argv[2]);
let text = '', left = false;
const pane = new NativeTransport('/bin/cat', [], process.cwd(), { ...process.env }, 80, 24, () => pump());
function pump() {
  if (left) return;
  const read = pane.readChunk(false);
  text += read.chunk.text;
  read.chunk.dispose();
  if (read.more) setImmediate(pump);
  if (read.eof) { left = true; again(); }
  if (text.includes('again')) { console.log('reads on'); process.exit(0); }
}
function again() {
  const taken = [];
  try { for (;;) taken.push(fs.openSync('/dev/null')); } catch { /* none left */ }
  let failed = false;
  try { pane.resumeOutput(); } catch { failed = true; }
  for (const fd of taken) fs.closeSync(fd);
  if (failed) console.log('failed once');
  pane.leaveOutput();
  pane.resumeOutput();
  left = false;
  pane.write(Buffer.from('again\\n'));
}
setTimeout(() => pane.leaveOutput(), 300);
`);
    const child = spawn('/bin/sh', ['-c', 'ulimit -n 256; exec "$@"', 'sh', process.execPath, script, nativeCorePath()], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    try {
      await until(() => child.exitCode !== null, 20_000);
      expect(out).toBe('failed once\nreads on\n');
    } finally { child.kill('SIGKILL'); }
  }, 40_000);

  it('ends after a called-off move although a background job keeps its terminal open', async () => {
    const before = process.platform === 'linux' ? terminals() : [];
    const pty = spawnTerminalPty('/bin/sh', ['-c', "trap '' HUP; sleep 30 & echo job $! up; read x; echo the last line"], { cols: 100, rows: 30 }) as TerminalPty;
    open.push(pty);
    let text = '';
    let exited = false;
    pty.onData((d) => { text += d; });
    pty.onExit(() => { exited = true; });
    await until(() => text.includes('up'));
    const job = Number(/job (\d+)/.exec(text)![1]);
    try {
      await pty.handover!.leaveOutput();
      pty.write('\n');
      await exitedUnread(pty.pid);
      pty.handover!.resumeOutput();
      await until(() => exited, 5_000);
      expect(text).toContain('the last line');
      expect(alive(job)).toBe(true);
      // And this process lets go of it, so that it hangs up.
      if (process.platform === 'linux') await until(() => terminals().every((i) => before.includes(i)), 5_000);
    } finally { try { process.kill(job, 'SIGKILL'); } catch { /* it ended */ } }
  }, 60_000);

  it('keeps the exit behind the last output while its reader cannot start', async () => {
    const script = path.join(dir, 'late.cjs');
    fs.writeFileSync(script, `
const fs = require('fs');
const { NativeTransport } = require(process.argv[2]);
let text = '', step = 'runs';
const pane = new NativeTransport('/bin/sh', ['-c', 'echo up; read x; echo the last line; exit 7'], process.cwd(), { ...process.env }, 80, 24, () => pump());
function pump() {
  const read = pane.readChunk(false);
  text += read.chunk.text;
  read.chunk.dispose();
  if (read.more) setImmediate(pump);
  if (read.exitCode != null) {
    console.log(step + ' ' + read.exitCode + ' ' + text.includes('the last line'));
    process.exit(0);
  }
  if (step === 'runs' && text.includes('up')) { step = 'leaves'; pane.leaveOutput(); }
  if (step === 'leaves' && read.eof) { step = 'left'; pane.write(Buffer.from('\\n')); setTimeout(fails, 1000); }
}
function fails() {
  const taken = [];
  try { for (;;) taken.push(fs.openSync('/dev/null')); } catch { /* none left */ }
  let failed = false;
  try { pane.resumeOutput(); } catch { failed = true; }
  for (const fd of taken) fs.closeSync(fd);
  if (failed) console.log('failed once');
  pump();
  step = 'read on';
  pane.resumeOutput();
  pump();
}
`);
    const child = spawn('/bin/sh', ['-c', 'ulimit -n 256; exec "$@"', 'sh', process.execPath, script, nativeCorePath()], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    try {
      await until(() => child.exitCode !== null, 20_000);
      expect(out).toBe('failed once\nread on 7 true\n');
    } finally { child.kill('SIGKILL'); }
  }, 40_000);

  it('gives up a pane nobody goes on with: its terminal closes', async () => {
    const pty = spawnTerminalPty('/bin/sh', ['-c', 'echo up; sleep 60'], { cols: 100, rows: 30 }) as TerminalPty;
    let text = '';
    pty.onData((d) => { text += d; });
    await until(() => text.includes('up'));
    const { pid } = pty;
    await pty.handover!.leaveOutput();
    const pane = pty.handover!.handOver(process.pid)!;
    pty.handover!.letGo();
    await deliberateSleep(300, 'letting go must not end it');
    expect(alive(pid)).toBe(true);
    new native!.PaneHolder!(process.pid).giveUp!(pane);
    await until(() => !alive(pid));
  }, 60_000);

  // Node waits for the children it started itself, so after an exec nobody would.
  it('the next image collects the children it was left', async () => {
    const script = path.join(dir, 'children.cjs');
    fs.writeFileSync(script, `
const core = require(process.argv[2]);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
if (!process.env.LEFT) {
  const { pid } = require('child_process').spawn('sleep', ['1']);
  process.execve(process.execPath, process.argv, { ...process.env, LEFT: core.ownChildren().join(), CHILD: String(pid) });
}
const child = Number(process.env.CHILD);
const left = process.env.LEFT.split(',').map(Number);
if (!left.includes(child) || left.includes(process.ppid) || !alive(child)) process.exit(2);
core.collectChildren(left);
const by = Date.now() + 20_000;
setInterval(() => { if (!alive(child)) process.exit(0); if (Date.now() > by) process.exit(3); }, 100);
`);
    const child = spawn(process.execPath, [script, nativeCorePath()], { stdio: 'inherit' });
    expect(await new Promise((resolve) => child.once('close', resolve))).toBe(0);
  }, 60_000);

  // Else the terminal never hangs up, and on macOS its programs cannot finish
  // their exit (paneHangup.engines.os.test.ts sees that there).
  it.runIf(process.platform === 'linux')('a closed pane keeps no descriptor of its terminal', async () => {
    const before = terminals();
    const pty = spawnTerminalPty('/bin/sh', ['-c', 'sleep 60'], { cols: 100, rows: 30 }) as TerminalPty;
    const index = terminals().find((i) => !before.includes(i));
    expect(index).toBeDefined();
    const masters = (): number => terminals().filter((i) => i === index).length;
    pty.kill();
    pty.dispose!();
    await until(() => masters() === 0, 5_000);
    // Still referenced here, so its close did it and not the garbage collector.
    expect(pty.pid).toBeGreaterThan(0);
  }, 60_000);
});
