// A running pane moved between processes on the real core (Windows, `pane-handover-v1`): the
// process that opened it hands it over and ends, and this one goes on with the same program.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadNativeTerminalCore, nativeCorePath, type HandedPane } from '../nativeTerminalCore';
import { deliberateSleep } from '../../test-utils/waitFor';
import { adoptTerminalPty, bundledConptyPath, spawnTerminalPty, type TerminalPty } from '../terminalPty';

const native = (() => {
  try { return loadNativeTerminalCore('pane-handover-v1'); } catch { return null; }
})();
const core = process.platform === 'win32' && native ? nativeCorePath() : '';
const conpty = bundledConptyPath(path.resolve('node_modules/node-pty/package.json'), process.arch);

/** Prints one line per number for as long as it runs, each with characters of several bytes. */
const COUNTER = `let n = 0; setInterval(() => { for (let i = 0; i < 20; i++) console.log('줄 ' + n++ + ' 끝'); }, 5);
process.stdin.on('data', (d) => { if (String(d).includes('q')) process.exit(7); });`;

/** Opens the pane, reads it for a while, hands it to the process argv[4] and is gone. */
const OPENER = `
const [core, conpty, counter, holder] = process.argv.slice(2);
const { NativeTransport } = require(core);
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
  process.stdout.write(JSON.stringify({ pid: pane.pid, text, pane: pane.handOver(Number(holder)) }), () => process.exit(0));
}
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-handover-'));
const counter = path.join(dir, 'counter.cjs');
fs.writeFileSync(counter, COUNTER);
const open: TerminalPty[] = [];
afterEach(() => { for (const pty of open.splice(0)) pty.dispose?.(); });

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
  it('goes on with the same program, no output lost, and reports its exit', async () => {
    const opener = path.join(dir, 'opener.cjs');
    fs.writeFileSync(opener, OPENER);
    const child = spawn(process.execPath, [opener, core, conpty, counter, String(process.pid)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    await new Promise((r) => child.once('close', r));
    const handed = JSON.parse(out) as { pid: number; text: string; pane: { handles: string[]; partial: { data: number[] } } };
    expect(numbers(handed.text).length).toBeGreaterThan(20);

    const pane: HandedPane = { handles: handed.pane.handles, partial: Buffer.from(handed.pane.partial.data) };
    const pty = adoptTerminalPty(process.pid, pane, process.execPath, { cols: 100, rows: 30 }) as TerminalPty;
    open.push(pty);
    expect(pty.pid).toBe(handed.pid);
    let text = handed.text;
    let exit: number | undefined;
    pty.onData((d) => { text += d; });
    pty.onExit((e) => { exit = e.exitCode; });
    const before = numbers(handed.text).length;
    await until(() => numbers(text).length > before + 200);
    const seen = numbers(text);
    const last = seen[seen.length - 1];
    expect(text).not.toContain('\uFFFD');
    // Every number once and in order, across the two processes.
    expect(seen.filter((n, i) => i === 0 || n !== seen[i - 1])).toEqual(Array.from({ length: last + 1 }, (_, i) => i));
    pty.write('q\r');
    await until(() => exit !== undefined);
    expect(exit).toBe(7);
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
