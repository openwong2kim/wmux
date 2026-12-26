// The packaged wmux as a person has it: the real home of a disposable machine,
// no suffix, driven through its own window and command line.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const MAC = process.platform === 'darwin';
export const HOME = os.homedir();
export const DATA = path.join(HOME, '.wmux');
export const USER_DATA = MAC ? path.join(HOME, 'Library', 'Application Support', 'wmux') : path.join(HOME, '.config', 'wmux');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const began = Date.now();
export const lines = [];
export const log = (m) => { const l = `[+${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s] ${m}`; lines.push(l); console.log(l); };
export const checks = [];
let row = '';
export const setRow = (r) => { row = r; };
export const expect = (what, ok, detail = '') => { checks.push({ row, what, ok: !!ok, detail }); log(`${ok ? 'OK        ' : 'UNEXPECTED'} ${what}${detail ? `: ${detail}` : ''}`); return !!ok; };
export async function waitFor(what, fn, ms = 30_000, every = 300) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { /* not yet */ }
    if (v) return v;
    if (Date.now() - t0 >= ms) { log(`           ${what}: NOT within ${ms / 1000} s`); return null; }
    await sleep(every);
  }
}

/** What a sign-in gives a program, and nothing of the CI. */
export const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'TMPDIR'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
Object.assign(env, { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', SHELL: MAC ? '/bin/zsh' : '/bin/bash', LANG: 'en_US.UTF-8' });
export const run = (file, args, { ms = 60_000, cwd } = {}) => new Promise((resolve) => execFile(file, args, { env, timeout: ms, cwd, maxBuffer: 64e6 }, (err, so, se) => resolve({ ok: !err, code: err ? err.code : 0, out: String(so), err: String(se) + (err && !se ? err.message : '') })));
/** git as the person, for the repositories a row makes. */
export async function git(cwd, ...args) { const r = await run('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd }); if (!r.ok) throw new Error(`git ${args.join(' ')}: ${r.err}`); return r.out.trim(); }
/** Puts a program of this name on every pane's PATH: `file` run by this Node. */
export function command(name, file, extra = {}) {
  const tmp = path.join(os.tmpdir(), `cmd-${name}`);
  fs.writeFileSync(tmp, `#!/bin/sh\n${Object.entries(extra).map(([k, v]) => `export ${k}='${v}'\n`).join('')}exec '${process.execPath}' '${file}' "$@"\n`);
  execFileSync('sudo', ['install', '-d', '/usr/local/bin']);
  execFileSync('sudo', ['install', '-m', '755', tmp, `/usr/local/bin/${name}`]);
}

export function openApp({ app, out }) {
  const exe = MAC ? `${app}/Contents/MacOS/wmux` : `${app}/wmux`;
  const resources = MAC ? `${app}/Contents/Resources` : `${app}/resources`;
  const cli = (...args) => run(process.execPath, [path.join(resources, 'cli-bundle', 'index.js'), ...args], { ms: 30_000 });
  const json = async (...args) => { try { const v = JSON.parse((await cli(...args, '--json')).out); return v?.result ?? v; } catch { return null; } };

  // ---- the window
  function port() {
    const dir = path.join(HOME, '.cache', 'wmux-cdp');
    for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const m = /^wmux-cdp-(\d+)\.lock$/.exec(n);
      if (!m) continue;
      const pid = Number.parseInt(fs.readFileSync(path.join(dir, n), 'utf8'), 10);
      try { process.kill(pid, 0); return { port: +m[1], pid }; } catch { /* a dead one's */ }
    }
    return null;
  }
  /** A DevTools command to the main window alone; never to a tab. */
  async function send(method, params = {}) {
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
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`in the window: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result?.value;
  };
  let shots = 0;
  async function shot(name) {
    try { fs.writeFileSync(path.join(out, `${String(++shots).padStart(3, '0')}-${name}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch (e) { log(`           no picture ${name}: ${e.message}`); }
  }
  /** A real press on the first visible element `js` gives (an expression for one element or a list). False without one. */
  async function press(js, { count = 1, button = 'left' } = {}) {
    const at = await evaluate(`(() => { const v = ${js}; const all = v ? (v instanceof Element ? [v] : [...v]) : []; const e = all.find((x) => x.checkVisibility() && x.getBoundingClientRect().width); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!at) return false;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    for (let i = 1; i <= count; i++) for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...at, button, clickCount: i, buttons: type === 'mousePressed' ? 1 : 0 });
    await sleep(250);
    return true;
  }
  /** `q('button', /^commit$/i)`: elements whose text or label matches, as an expression for `press`. */
  const q = (selector, words) => `[...document.querySelectorAll(${JSON.stringify(selector)})]${words ? `.filter((e) => ${words}.test((e.textContent || '').trim()) || ${words}.test(e.getAttribute('aria-label') || '') || ${words}.test(e.title || ''))` : ''}`;
  const KEYS = { Enter: [13, '\r'], Escape: [27], Tab: [9], Backspace: [8], ' ': [32, ' '], ArrowDown: [40], ArrowUp: [38] };
  /** A key press. `repeat`: that many further keydowns of a held key before it is let go. */
  async function key(name, { repeat = 0, everyMs = 40, modifiers = 0 } = {}) {
    const [vk, text] = KEYS[name] ?? [name.toUpperCase().charCodeAt(0), name];
    const down = { type: 'keyDown', key: name, code: KEYS[name] ? (name === ' ' ? 'Space' : name) : `Key${name.toUpperCase()}`, windowsVirtualKeyCode: vk, modifiers, ...(text && !modifiers && { text }) };
    await send('Input.dispatchKeyEvent', down);
    for (let i = 0; i < repeat; i++) { await sleep(everyMs); await send('Input.dispatchKeyEvent', { ...down, autoRepeat: true }); }
    await send('Input.dispatchKeyEvent', { ...down, type: 'keyUp', text: undefined });
    await sleep(150);
  }
  const insert = (text) => send('Input.insertText', { text });

  // ---- panes
  const panes = async () => (await json('list-panes'))?.panes ?? [];
  const ptys = async () => (await panes()).flatMap((p) => p.surfacePtyIds ?? []);
  const type = async (pty, text) => { const r = await cli('send', text, '--submit', '--to', pty); if (!r.ok) log(`           could not type into ${pty}: ${r.err.trim()}`); return r.ok; };
  const screen = async (pty, tail = 60) => { const r = await cli('read-screen', '--to', pty, '--tail', String(tail)); return (r.ok ? r.out : `(${r.err.trim()})`).split('\n').map((l) => l.trimEnd()).filter(Boolean); };
  const workspaces = async () => { const v = await json('list-workspaces'); return Array.isArray(v) ? v : v?.workspaces ?? []; };
  /** Every terminal there is now. There is always one: an empty list could not be read. */
  const knownPtys = async () => { const v = await waitFor('the list of panes', async () => { const p = await ptys(); return p.length && p; }); if (!v) throw new Error('the panes could not be listed'); return new Set(v); };
  let made = 0;
  /** A new workspace on the screen, its shell in `cwd`. */
  async function workspace(name, cwd) {
    const known = await knownPtys();
    await cli('new-workspace', '--name', name);
    const ws = await waitFor(`the workspace ${name}`, async () => (await workspaces()).find((w) => w.name === name));
    await cli('focus-workspace', ws.id);
    const pty = await waitFor(`the shell of ${name}`, async () => (await ptys()).find((p) => !known.has(p)), 45_000);
    if (!pty) throw new Error(`no shell in ${name}`);
    const ready = path.join(os.tmpdir(), `ready-${process.pid}-${++made}`);
    await waitFor('its prompt', async () => { if (fs.existsSync(ready)) return true; await type(pty, `${cwd ? `cd '${cwd}' && ` : ''}echo x > '${ready}'`); await sleep(500); return fs.existsSync(ready); }, 45_000, 500);
    return { id: ws.id, pty };
  }
  /** Splits the pane on the screen that is active; the new terminal's id. */
  async function split(_pty, direction = 'right') {
    const known = await knownPtys();
    await cli('split', '--direction', direction);
    const pty = await waitFor('the new pane has a shell', async () => (await ptys()).find((p) => !known.has(p)), 45_000);
    await sleep(1500);
    return pty;
  }
  /** One line of JSON to the background process. */
  const daemon = (method, params = {}) => new Promise((resolve, reject) => {
    const s = net.connect(path.join(DATA, 'daemon.sock')); let text = '';
    s.setTimeout(15_000, () => s.destroy(new Error('timed out')));
    s.on('error', reject);
    s.on('connect', () => s.write(`${JSON.stringify({ id: 'u', method, params, token: fs.readFileSync(path.join(DATA, 'daemon-auth-token'), 'utf8').trim() })}\n`));
    s.on('data', (c) => { text += c; for (const l of text.split('\n').slice(0, -1)) { try { const r = JSON.parse(l); if (r.id === 'u') { s.destroy(); resolve(r); } } catch { /* half a line */ } } });
  });

  // ---- starting and quitting
  let starts = 0;
  async function start() {
    const file = path.join(out, `app-${++starts}.log`);
    const fd = fs.openSync(file, 'w');
    spawn(exe, [], { env, detached: true, stdio: ['ignore', fd, fd] }).unref();
    const up = await waitFor('the window', () => evaluate("!!document.querySelector('#root > *')"), 90_000);
    if (!up && /Cannot start http server for devtools/.test(fs.readFileSync(file, 'utf8')) && starts < 5) { log('           its debugging port was still taken: once more'); await quit(); return start(); }
    if (starts === 1) await waitFor('the first-run window', () => evaluate(`(() => { const b = document.querySelector('[data-testid="first-run-wizard-skip"]'); if (b) b.click(); return !!b; })()`), 30_000);
    return up && waitFor('a shell', async () => (await ptys()).length, 60_000);
  }
  async function quit() {
    const p = port();
    if (!p) return;
    process.kill(p.pid, 'SIGTERM');
    await waitFor('the app has ended', () => { try { process.kill(p.pid, 0); return false; } catch { return true; } }, 30_000);
    await sleep(2000);
  }
  return { app, out, resources, node: `"${process.execPath}"`, cli, json, send, evaluate, shot, press, q, key, insert, panes, ptys, type, screen, workspaces, workspace, split, daemon, start, quit, port, HOME, DATA, USER_DATA, MAC, env, run, git, command, sleep, waitFor, expect, log };
}
