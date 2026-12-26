#!/usr/bin/env node
// A packaged wmux started again and again in the real home of a disposable
// machine: does it start, does a later start use the compiled code an earlier
// one kept, does damage to those files do harm, do other versions' go away?
//
//   node starts.mjs --exe <wmux executable> --resources <its resources folder> --version 4.21.0 --out <dir> [--starts 2]
//
// OK or UNEXPECTED per finding; any UNEXPECTED ends with exit code 1.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const flag = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : null; };
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const HOME = os.homedir();
const EXE = path.resolve(flag('exe'));
const CLI = path.join(path.resolve(flag('resources')), 'cli-bundle', 'index.js');
const VERSION = flag('version');
const out = path.resolve(flag('out'));
const DATA = path.join(HOME, '.wmux');
const USER_DATA = WIN ? path.join(process.env.APPDATA, 'wmux') : MAC ? path.join(HOME, 'Library', 'Application Support', 'wmux') : path.join(HOME, '.config', 'wmux');
const CACHES = ['main-compile-cache', 'daemon-compile-cache'];
fs.mkdirSync(out, { recursive: true });

const began = Date.now();
const lines = [];
const log = (m) => { const l = `[+${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s] ${m}`; lines.push(l); console.log(l); };
const checks = [];
const expect = (what, ok, detail = '') => { checks.push({ what, ok: !!ok, detail }); log(`${ok ? 'OK        ' : 'UNEXPECTED'} ${what}${detail ? `: ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, every = 100) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { /* not yet */ }
    if (v || Date.now() - t0 >= ms) return v;
    await sleep(every);
  }
}

/** What a sign-in gives a program, and nothing of the CI. */
const env = {};
for (const [k, v] of Object.entries(process.env)) if (WIN ? !/^(GITHUB_|RUNNER_|ACTIONS_|WMUX_|NODE_|npm_|CI$)/i.test(k) : ['HOME', 'USER', 'LOGNAME', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'TMPDIR'].includes(k)) env[k] = v;
if (!WIN) Object.assign(env, { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', SHELL: MAC ? '/bin/zsh' : '/bin/bash', LANG: 'en_US.UTF-8' });
const run = (file, args, ms = 30_000) => new Promise((resolve) => execFile(file, args, { env, timeout: ms, windowsHide: true, maxBuffer: 64e6 }, (err, so, se) => resolve({ ok: !err, out: String(so), err: String(se) + (err && !se ? err.message : '') })));
const cli = (...args) => run(process.execPath, [CLI, ...args]);
const json = async (...args) => { try { return JSON.parse((await cli(...args, '--json')).out); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ---- the window
function port() {
  const dir = path.join(HOME, '.cache', 'wmux-cdp');
  for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = /^wmux-cdp-(\d+)\.lock$/.exec(n);
    const pid = m && Number.parseInt(fs.readFileSync(path.join(dir, n), 'utf8'), 10);
    if (pid && alive(pid)) return { port: +m[1], pid };
  }
  return null;
}
async function cdp(method, params) {
  const p = port();
  if (!p) throw new Error('no window');
  const targets = await (await fetch(`http://127.0.0.1:${p.port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const page = targets.find((t) => t.type === 'page' && /\/index\.html([?#]|$)/.test(t.url));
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
const evaluate = async (expression) => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
const shot = async (name) => { try { fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch (e) { log(`no picture ${name}: ${e.message}`); } };

const daemon = async () => { const s = await json('daemon', 'status'); return s?.running ? s : null; };
const firstPty = async () => ((await json('list-panes'))?.panes ?? []).flatMap((p) => p.surfacePtyIds ?? [])[0];

// ---- the kept code
/** Every kept file: "cache/folder/file" → size, time and digest. */
function kept() {
  const files = {};
  const walk = (dir) => { for (const d of fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? fs.readdirSync(dir, { withFileTypes: true }) : []) { const f = path.join(dir, d.name); if (d.isDirectory()) walk(f); else { const s = fs.statSync(f); files[path.relative(DATA, f)] = { size: s.size, mtime: s.mtimeMs, sha: crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 12) }; } } };
  for (const c of CACHES) walk(path.join(DATA, c));
  return files;
}
const of = (files, cache) => Object.entries(files).filter(([f]) => f.startsWith(cache + path.sep));
const say = (files) => CACHES.map((c) => `${c.split('-')[0]} ${of(files, c).length} files ${(of(files, c).reduce((n, [, v]) => n + v.size, 0) / 1e6).toFixed(2)} MB`).join(', ');

// ---- one start
let count = 0;
async function start(name, extra = {}) {
  const n = String(++count).padStart(2, '0');
  const file = path.join(out, `app-${n}-${name}.log`);
  const fd = fs.openSync(file, 'w');
  const t0 = Date.now();
  spawn(EXE, [], { env: { ...env, ...extra }, detached: true, stdio: ['ignore', fd, fd] }).unref();
  const ok = await waitFor(() => evaluate("!!document.querySelector('#root > *')"), 60_000);
  if (!ok && /Cannot start http server for devtools/.test(fs.readFileSync(file, 'utf8'))) { log('its debugging port was still taken: once more'); await stop(); return start(name, extra); }
  const window = Date.now() - t0;
  if (name === 'first') await waitFor(() => evaluate(`(() => { const b = document.querySelector('[data-testid="first-run-wizard-skip"]'); if (b) b.click(); return !!b; })()`), 40_000, 300);
  const probe = path.join(HOME, `key-${n}`);
  const pty = await waitFor(firstPty, 60_000, 200);
  const took = pty && await waitFor(async () => { await cli('send', `echo x > "${probe}"`, '--submit', '--to', pty); await sleep(300); return fs.existsSync(probe); }, 60_000, 200);
  const key = Date.now() - t0;
  const d = await daemon();
  expect(`${n} ${name}: the window, the daemon and a pane work`, ok && took && d, `window ${ok ? `${window} ms` : 'none'}, a pane takes a key ${took ? `after ${key} ms` : 'NOT'}, daemon ${d ? `${d.pid} of ${d.spawnedByVersion}` : 'none'}`);
  await shot(`${n}-${name}`);
  return { pty, window, key };
}
/** Quit as a person does, then end the daemon, so that the next start is one of both. */
async function stop() {
  const app = port();
  const d = await daemon();
  if (app) {
    if (WIN) {
      const r = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, '..', 'windows-installer', 'tray.ps1'), '-AppPid', String(app.pid), '-Item', 'Quit (keep sessions running)'], 90_000);
      if (!/"ok":true/.test(r.out)) log(`tray: ${(r.out + r.err).trim().slice(0, 400)}`);
    } else process.kill(app.pid, 'SIGTERM');
    if (!await waitFor(() => !alive(app.pid), 30_000)) { log(`the app ${app.pid} did not end on a quit; ended hard`); process.kill(app.pid, 'SIGKILL'); await sleep(1000); }
  }
  if (d) { await cli('daemon', 'stop'); if (!await waitFor(() => !alive(d.pid), 20_000)) expect('the daemon ends', false, String(d.pid)); }
  await sleep(1000);
}
/** Past the write 10 s after a start; the daemon's own start came a little later. */
const settle = () => sleep(18_000);

const DAMAGE = {
  'half of each file': (b) => b.subarray(0, Math.floor(b.length / 2)),
  'bytes changed in the middle': (b) => { const c = Buffer.from(b); for (let i = Math.floor(c.length / 2); i < Math.min(c.length, Math.floor(c.length / 2) + 4096); i++) c[i] ^= 0x5a; return c; },
  'empty files': () => Buffer.alloc(0),
  'other text': () => Buffer.from('this is not compiled code\n'.repeat(40)),
};

async function more(one, two) {
  const three = await start('third');
  log(`           to a pane that takes a key: ${one.key}, ${two.key}, ${three.key} ms; to the window: ${one.window}, ${two.window}, ${three.window} ms`);
  await settle(); await stop();

  for (const [what, damage] of Object.entries(DAMAGE)) {
    const before = kept();
    for (const f of Object.keys(before)) fs.writeFileSync(path.join(DATA, f), damage(fs.readFileSync(path.join(DATA, f))));
    const damaged = kept();
    await start(`damaged-${what.replaceAll(' ', '-')}`);
    await settle();
    const now = kept();
    const left = Object.keys(damaged).filter((f) => now[f] && now[f].sha === damaged[f].sha);
    expect(`${what}: the next start wrote them anew`, Object.keys(damaged).length > 0 && left.length === 0, `${say(damaged)} → ${say(now)}; still damaged ${left.length}`);
    await stop();
  }

  for (const c of CACHES) { fs.rmSync(path.join(DATA, c), { recursive: true, force: true }); fs.writeFileSync(path.join(DATA, c), 'a file where the folder should be'); }
  await start('a-file-in-its-place');
  await settle(); await stop();
  for (const c of CACHES) fs.rmSync(path.join(DATA, c), { force: true });

  for (const c of CACHES) { fs.mkdirSync(path.join(DATA, c, '4.20.9', 'v24-x64'), { recursive: true }); fs.writeFileSync(path.join(DATA, c, '4.20.9', 'v24-x64', 'old'), 'x'); }
  await start('beside-another-version');
  await settle();
  const folders = CACHES.map((c) => fs.readdirSync(path.join(DATA, c)).join(' '));
  expect('only this version\'s folder is left', folders.every((f) => f === VERSION), JSON.stringify(folders));
  await stop();

  // Node's own words about each file, where Electron lets them through.
  const last = path.join(out, `app-${String(count + 1).padStart(2, '0')}-told.log`);
  await start('told', { NODE_DEBUG_NATIVE: 'COMPILE_CACHE' });
  await settle(); await stop();
  const told = fs.readFileSync(last, 'utf8').split('\n').filter((l) => /cache/i.test(l) && /accepted|rejected|hash mismatch|success/i.test(l));
  log(`           Node about the app's: ${told.length} lines${told.length ? `; ${told.slice(0, 4).join(' | ').slice(0, 500)}` : ' (it says nothing in this build)'}`);
}

let failed = false;
try {
  log(`${process.platform} ${os.release()}, ${EXE}`);
  const one = await start('first');
  const envFile = path.join(HOME, 'pane-env');
  await cli('send', WIN ? `(Get-ChildItem env:).Name > "${envFile}"` : `env > "${envFile}"`, '--submit', '--to', one.pty);
  await settle();
  const paneEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'latin1').replaceAll('\0', '') : '';
  expect('a pane inherits nothing of it', paneEnv.length > 50 && !/COMPILE_CACHE/i.test(paneEnv), `${paneEnv.split('\n').length} variables`);
  const a = kept();
  // On a new machine the app keeps none at its very first start: there is no wmux home yet.
  expect('the first start kept the daemon\'s compiled code, all of this version', of(a, CACHES[1]).length > 0 && CACHES.every((c) => of(a, c).every(([f]) => f.startsWith(path.join(c, VERSION) + path.sep))), say(a));
  await stop();

  const two = await start('second');
  await settle();
  const b = kept();
  // Node writes an entry again only when it could not use it.
  const again = Object.keys(a).filter((f) => !b[f] || b[f].mtime !== a[f].mtime);
  expect('the second start used it', again.length === 0, `${say(b)}; written again: ${again.length}`);
  await stop();
  if (flag('starts') !== '2') await more(one, two);
} catch (err) { failed = true; log(`could not go on: ${err.stack}`); await shot('stopped-here'); }
finally {
  for (const [name, dir] of [['daemon', path.join(DATA, 'logs')], ['main', path.join(USER_DATA, 'logs')]]) for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (/\.log/.test(n)) { fs.mkdirSync(path.join(out, 'logs', name), { recursive: true }); fs.copyFileSync(path.join(dir, n), path.join(out, 'logs', name, n)); }
  const bad = checks.filter((c) => !c.ok);
  log(`===== ${checks.length - bad.length} of ${checks.length} as expected${bad.length ? `; UNEXPECTED: ${bad.map((c) => c.what).join('; ')}` : ''}`);
  fs.writeFileSync(path.join(out, 'log.txt'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify(checks, null, 2));
  process.exit(failed || bad.length ? 1 : 0);
}
