// The packaged wmux of a disposable machine (macOS, Linux), driven as a person
// does: the helpers of run.mjs, for rows.mjs.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const flag = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : null; };
export const MAC = process.platform === 'darwin';
export const HOME = os.homedir();
export const out = path.resolve(flag('out'));
export const APP = MAC ? '/Applications/wmux.app' : '/usr/lib/wmux';
export const EXE = MAC ? `${APP}/Contents/MacOS/wmux` : `${APP}/wmux`;
export const CLI = path.join(APP, ...(MAC ? ['Contents', 'Resources'] : ['resources']), 'cli-bundle', 'index.js');
export const DATA = path.join(HOME, '.wmux');
export const USER_DATA = MAC ? path.join(HOME, 'Library', 'Application Support', 'wmux') : path.join(HOME, '.config', 'wmux');
export const STAND_IN = path.join(HOME, 'stand-in');
export const OTHER = path.join(HOME, 'other-folder');
fs.mkdirSync(out, { recursive: true });

export const began = Date.now();
export const lines = [];
export const log = (m) => { const l = `[+${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s] ${m}`; lines.push(l); console.log(l); };
export const checks = [];
export const expect = (what, ok, detail = '') => { checks.push({ what, ok: !!ok, detail }); log(`${ok ? 'OK        ' : 'UNEXPECTED'} ${what}${detail ? `: ${detail}` : ''}`); };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(what, fn, ms = 60_000, every = 500) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { /* not yet */ }
    if (v) { log(`${what}: after ${((Date.now() - t0) / 1000).toFixed(1)} s`); return v; }
    if (Date.now() - t0 >= ms) { log(`${what}: NOT within ${ms / 1000} s`); return null; }
    await sleep(every);
  }
}
/** What a login gives a program, and nothing of the CI. */
export const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'LANG', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'TMPDIR'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
env.PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
env.SHELL = MAC ? '/bin/zsh' : '/bin/bash';
env.LANG ??= 'en_US.UTF-8';
export const run = (file, args, ms = 60_000) => new Promise((resolve) => execFile(file, args, { env, timeout: ms, maxBuffer: 64e6 }, (err, so, se) => resolve({ ok: !err, out: String(so), err: String(se) + (err && !se ? err.message : '') })));
export const cli = (...args) => run(process.execPath, [CLI, ...args], 30_000);
export const json = async (...args) => { try { return JSON.parse((await cli(...args, '--json')).out); } catch { return null; } };

// ---- processes
export async function processes() {
  const { out: text } = await run('ps', ['-ww', '-A', '-o', 'pid=,ppid=,lstart=,args=']);
  return text.split('\n').flatMap((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(l); return m ? [{ pid: +m[1], ppid: +m[2], created: m[3], cmd: m[4] }] : []; });
}
export const keyOf = (p) => `${p.pid}@${p.created}`;
export const isDaemon = (p) => p.cmd.startsWith(APP) && /daemon-bundle\/index\.js/.test(p.cmd);
export const isOurs = (p) => p.cmd.startsWith(APP) || /^wmux( |$)/.test(p.cmd);
export function family(rows) {
  const keep = new Map(rows.filter(isOurs).map((p) => [p.pid, p]));
  for (let more = true; more;) { more = false; for (const p of rows) if (!keep.has(p.pid) && keep.has(p.ppid)) { keep.set(p.pid, p); more = true; } }
  return [...keep.values()];
}
// ---- window
export function port() {
  const dir = path.join(HOME, '.cache', 'wmux-cdp');
  for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = /^wmux-cdp-(\d+)\.lock$/.exec(n);
    if (!m) continue;
    const pid = Number.parseInt(fs.readFileSync(path.join(dir, n), 'utf8'), 10);
    try { process.kill(pid, 0); return { port: +m[1], pid }; } catch { /* a dead one's */ }
  }
  return null;
}
export async function cdp(method, params) {
  const p = port();
  if (!p) throw new Error('no window');
  const targets = await (await fetch(`http://127.0.0.1:${p.port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith('file:') && new URL(t.url).pathname.endsWith('/index.html'));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 15_000);
      ws.onerror = () => reject(new Error('socket'));
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
      ws.onmessage = (e) => { const r = JSON.parse(e.data); if (r.id !== 1) return; clearTimeout(timer); if (r.error) reject(new Error(r.error.message)); else resolve(r.result); };
    });
  } finally { ws.close(); }
}
export const evaluate = async (expression) => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
export let shots = 0;
export async function shot(name) {
  // On a Mac the whole screen as well: a question of the system lies outside the window.
  if (MAC) await run('screencapture', ['-x', path.join(out, `${String(shots + 1).padStart(2, '0')}-${name}-screen.png`)]);
  try { fs.writeFileSync(path.join(out, `${String(++shots).padStart(2, '0')}-${name}.png`), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch (e) { log(`no picture ${name}: ${e.message}`); }
}
/** One line of JSON to the daemon. */
export const rpc = (sock, tokenFile, method, params) => new Promise((resolve, reject) => {
  const s = net.connect(sock); let text = '';
  s.setTimeout(15_000, () => s.destroy(new Error('timed out')));
  s.on('error', reject);
  s.on('connect', () => s.write(`${JSON.stringify({ id: 'u', method, params, token: fs.readFileSync(tokenFile, 'utf8').trim() })}\n`));
  s.on('data', (c) => { text += c; for (const l of text.split('\n').slice(0, -1)) { try { const r = JSON.parse(l); if (r.id === 'u') { s.destroy(); resolve(r); } } catch { /* half a line */ } } });
});
export const sessions = async () => { const r = await rpc(path.join(DATA, 'daemon.sock'), path.join(DATA, 'daemon-auth-token'), 'daemon.listSessions', {}); return r.result?.sessions ?? r.result ?? []; };

// ---- what the app has
export const daemon = async () => { const s = await json('daemon', 'status'); return s?.running ? s : null; };
export const panes = async () => (await json('list-panes'))?.panes ?? [];
export const ptys = async () => (await panes()).flatMap((p) => p.surfacePtyIds ?? []);
export const screen = async (pty) => { const r = await cli('read-screen', '--to', pty, '--tail', '60'); return (r.ok ? r.out : `(${r.err.trim()})`).split('\n').map((l) => l.trimEnd()).filter(Boolean); };
/** Every workspace's terminals from the app's own session file, the stashed ones by themselves. */
export function layout() {
  const saved = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'session.json'), 'utf8'));
  const walk = (node, into) => { if (Array.isArray(node)) node.forEach((n) => walk(n, into)); else if (node && typeof node === 'object') { if (typeof node.ptyId === 'string' && node.ptyId) into.add(node.ptyId); Object.values(node).forEach((n) => walk(n, into)); } return into; };
  return (saved.workspaces ?? []).map((w) => {
    const stashed = walk(Object.entries(w).filter(([k]) => /stash/i.test(k)).map(([, v]) => v), new Set());
    return { name: w.name, stashed: [...stashed].sort(), shown: [...walk(w, new Set())].filter((p) => !stashed.has(p)).sort() };
  });
}
export const settings = async () => { const r = await json('settings', 'list'); const list = r?.settings ?? r?.result?.settings ?? r; return Array.isArray(list) ? Object.fromEntries(list.map((s) => [s.key, s.value])) : list; };
export const jsonl = (f) => { try { return fs.readFileSync(path.join(STAND_IN, 'beats', f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
export const starts = () => { try { return fs.readdirSync(path.join(STAND_IN, 'beats')).filter((n) => /^claude-\d+-\d+\.json$/.test(n)).map((n) => JSON.parse(fs.readFileSync(path.join(STAND_IN, 'beats', n), 'utf8'))).sort((a, b) => a.startedAt - b.startedAt); } catch { return []; } };

// ---- what a person does
export function install(file) {
  log(`----- installing ${path.basename(file)}`);
  if (!MAC) { execFileSync('sudo', ['apt-get', 'install', '-y', '--allow-downgrades', file], { stdio: 'ignore' }); return; }
  if (fs.existsSync(APP)) fs.renameSync(APP, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'old-app-')), 'wmux.app'));
  if (file.endsWith('.zip')) execFileSync('ditto', ['-xk', file, '/Applications']); else execFileSync('ditto', [file, APP]);
}
export function start(name) {
  log('----- starting the app');
  const fd = fs.openSync(path.join(out, `app-${name}.log`), 'w');
  spawn(EXE, [], { env, detached: true, stdio: ['ignore', fd, fd] }).unref();
  return Date.now();
}
export async function quit() {
  const p = port();
  log(`----- quitting the app (pid ${p?.pid})`);
  if (!p) return;
  process.kill(p.pid, 'SIGTERM');
  const gone = await waitFor('the app has ended', () => { try { process.kill(p.pid, 0); return false; } catch { return true; } }, 30_000);
  expect('the app ends on a quit', gone);
  await sleep(3000);
}
export const appears = (ms) => waitFor('the window is up', () => evaluate("!!document.querySelector('#root > *')"), ms, 200);
/** The app draws its debugging port at random; one that is still taken leaves the app fine and this script blind. */
export async function up(name) {
  if (await appears(30_000)) return true;
  if (!/Cannot start http server for devtools/.test(fs.readFileSync(path.join(out, `app-${name}.log`), 'utf8'))) return appears(90_000);
  log('           its debugging port was still taken: started once more, so the time to the first key is not measured');
  await quit(); start(`${name}-again`);
  return appears(90_000);
}
export async function type(pty, text) { const r = await cli('send', text, '--submit', '--to', pty); if (!r.ok) log(`could not type into ${pty}: ${r.err.trim()}`); return r.ok; }
export async function split(direction) {
  const known = new Set(await ptys());
  await cli('split', '--direction', direction);
  const pty = await waitFor('the new pane has a shell', async () => (await ptys()).find((p) => !known.has(p)), 45_000);
  await sleep(1500);
  return pty;
}

