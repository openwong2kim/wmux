#!/usr/bin/env node
// An update of the released wmux with panes running, on Linux and macOS, as a
// person does it: the real home of a disposable machine, no suffix.
//
//   node run.mjs --old <.deb|.zip> --new <.deb|.app> --new-version 4.21.0 --way a|b --out <dir>
//
// a: quit, put the new one in the same place, start. b (Linux): install over
// the open app, then quit and start. Afterwards the way back to the old one.
// Findings are printed as OK or UNEXPECTED; any UNEXPECTED ends with exit code 1.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const flag = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : null; };
const MAC = process.platform === 'darwin';
const HOME = os.homedir();
const out = path.resolve(flag('out'));
const oldFile = path.resolve(flag('old'));
const newFile = path.resolve(flag('new'));
const way = flag('way');
const APP = MAC ? '/Applications/wmux.app' : '/usr/lib/wmux';
const EXE = MAC ? `${APP}/Contents/MacOS/wmux` : `${APP}/wmux`;
const CLI = path.join(APP, ...(MAC ? ['Contents', 'Resources'] : ['resources']), 'cli-bundle', 'index.js');
const DATA = path.join(HOME, '.wmux');
const USER_DATA = MAC ? path.join(HOME, 'Library', 'Application Support', 'wmux') : path.join(HOME, '.config', 'wmux');
const STAND_IN = path.join(HOME, 'stand-in');
const OTHER = path.join(HOME, 'other-folder');
fs.mkdirSync(out, { recursive: true });

const began = Date.now();
const lines = [];
const log = (m) => { const l = `[+${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s] ${m}`; lines.push(l); console.log(l); };
const checks = [];
const expect = (what, ok, detail = '') => { checks.push({ what, ok: !!ok, detail }); log(`${ok ? 'OK        ' : 'UNEXPECTED'} ${what}${detail ? `: ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, fn, ms = 60_000, every = 500) {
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
const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'LANG', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'TMPDIR'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
env.PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
env.SHELL = MAC ? '/bin/zsh' : '/bin/bash';
env.LANG ??= 'en_US.UTF-8';
const run = (file, args, ms = 60_000) => new Promise((resolve) => execFile(file, args, { env, timeout: ms, maxBuffer: 64e6 }, (err, so, se) => resolve({ ok: !err, out: String(so), err: String(se) + (err && !se ? err.message : '') })));
const cli = (...args) => run(process.execPath, [CLI, ...args], 30_000);
const json = async (...args) => { try { return JSON.parse((await cli(...args, '--json')).out); } catch { return null; } };

// ---- processes
async function processes() {
  const { out: text } = await run('ps', ['-ww', '-A', '-o', 'pid=,ppid=,lstart=,args=']);
  return text.split('\n').flatMap((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(l); return m ? [{ pid: +m[1], ppid: +m[2], created: m[3], cmd: m[4] }] : []; });
}
const keyOf = (p) => `${p.pid}@${p.created}`;
const isDaemon = (p) => p.cmd.startsWith(APP) && /daemon-bundle\/index\.js/.test(p.cmd);
const isOurs = (p) => p.cmd.startsWith(APP) || /^wmux( |$)/.test(p.cmd);
function family(rows) {
  const keep = new Map(rows.filter(isOurs).map((p) => [p.pid, p]));
  for (let more = true; more;) { more = false; for (const p of rows) if (!keep.has(p.pid) && keep.has(p.ppid)) { keep.set(p.pid, p); more = true; } }
  return [...keep.values()];
}
// ---- window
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
async function cdp(method, params) {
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
const evaluate = async (expression) => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
let shots = 0;
async function shot(name) {
  // On a Mac the whole screen as well: a question of the system lies outside the window.
  if (MAC) await run('screencapture', ['-x', path.join(out, `${String(shots + 1).padStart(2, '0')}-${name}-screen.png`)]);
  try { fs.writeFileSync(path.join(out, `${String(++shots).padStart(2, '0')}-${name}.png`), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')); } catch (e) { log(`no picture ${name}: ${e.message}`); }
}
/** One line of JSON to the daemon. */
const rpc = (sock, tokenFile, method, params) => new Promise((resolve, reject) => {
  const s = net.connect(sock); let text = '';
  s.setTimeout(15_000, () => s.destroy(new Error('timed out')));
  s.on('error', reject);
  s.on('connect', () => s.write(`${JSON.stringify({ id: 'u', method, params, token: fs.readFileSync(tokenFile, 'utf8').trim() })}\n`));
  s.on('data', (c) => { text += c; for (const l of text.split('\n').slice(0, -1)) { try { const r = JSON.parse(l); if (r.id === 'u') { s.destroy(); resolve(r); } } catch { /* half a line */ } } });
});
const sessions = async () => { const r = await rpc(path.join(DATA, 'daemon.sock'), path.join(DATA, 'daemon-auth-token'), 'daemon.listSessions', {}); return r.result?.sessions ?? r.result ?? []; };

// ---- what the app has
const daemon = async () => { const s = await json('daemon', 'status'); return s?.running ? s : null; };
const panes = async () => (await json('list-panes'))?.panes ?? [];
const ptys = async () => (await panes()).flatMap((p) => p.surfacePtyIds ?? []);
const screen = async (pty) => { const r = await cli('read-screen', '--to', pty, '--tail', '60'); return (r.ok ? r.out : `(${r.err.trim()})`).split('\n').map((l) => l.trimEnd()).filter(Boolean); };
/** Every workspace's terminals from the app's own session file, the stashed ones by themselves. */
function layout() {
  const saved = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'session.json'), 'utf8'));
  const walk = (node, into) => { if (Array.isArray(node)) node.forEach((n) => walk(n, into)); else if (node && typeof node === 'object') { if (typeof node.ptyId === 'string' && node.ptyId) into.add(node.ptyId); Object.values(node).forEach((n) => walk(n, into)); } return into; };
  return (saved.workspaces ?? []).map((w) => {
    const stashed = walk(Object.entries(w).filter(([k]) => /stash/i.test(k)).map(([, v]) => v), new Set());
    return { name: w.name, stashed: [...stashed].sort(), shown: [...walk(w, new Set())].filter((p) => !stashed.has(p)).sort() };
  });
}
const settings = async () => { const r = await json('settings', 'list'); const list = r?.settings ?? r?.result?.settings ?? r; return Array.isArray(list) ? Object.fromEntries(list.map((s) => [s.key, s.value])) : list; };
const jsonl = (f) => { try { return fs.readFileSync(path.join(STAND_IN, 'beats', f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const starts = () => { try { return fs.readdirSync(path.join(STAND_IN, 'beats')).filter((n) => /^claude-\d+-\d+\.json$/.test(n)).map((n) => JSON.parse(fs.readFileSync(path.join(STAND_IN, 'beats', n), 'utf8'))).sort((a, b) => a.startedAt - b.startedAt); } catch { return []; } };

// ---- what a person does
function install(file) {
  log(`----- installing ${path.basename(file)}`);
  if (!MAC) { execFileSync('sudo', ['apt-get', 'install', '-y', '--allow-downgrades', file], { stdio: 'ignore' }); return; }
  if (fs.existsSync(APP)) fs.renameSync(APP, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'old-app-')), 'wmux.app'));
  if (file.endsWith('.zip')) execFileSync('ditto', ['-xk', file, '/Applications']); else execFileSync('ditto', [file, APP]);
}
function start(name) {
  log('----- starting the app');
  const fd = fs.openSync(path.join(out, `app-${name}.log`), 'w');
  spawn(EXE, [], { env, detached: true, stdio: ['ignore', fd, fd] }).unref();
  return Date.now();
}
async function quit() {
  const p = port();
  log(`----- quitting the app (pid ${p?.pid})`);
  if (!p) return;
  process.kill(p.pid, 'SIGTERM');
  const gone = await waitFor('the app has ended', () => { try { process.kill(p.pid, 0); return false; } catch { return true; } }, 30_000);
  expect('the app ends on a quit', gone);
  await sleep(3000);
}
const appears = (ms) => waitFor('the window is up', () => evaluate("!!document.querySelector('#root > *')"), ms, 200);
/** The app draws its debugging port at random; one that is still taken leaves the app fine and this script blind. */
async function up(name) {
  if (await appears(30_000)) return true;
  if (!/Cannot start http server for devtools/.test(fs.readFileSync(path.join(out, `app-${name}.log`), 'utf8'))) return appears(90_000);
  log('           its debugging port was still taken: started once more, so the time to the first key is not measured');
  await quit(); start(`${name}-again`);
  return appears(90_000);
}
async function type(pty, text) { const r = await cli('send', text, '--submit', '--to', pty); if (!r.ok) log(`could not type into ${pty}: ${r.err.trim()}`); return r.ok; }
async function split(direction) {
  const known = new Set(await ptys());
  await cli('split', '--direction', direction);
  const pty = await waitFor('the new pane has a shell', async () => (await ptys()).find((p) => !known.has(p)), 45_000);
  await sleep(1500);
  return pty;
}

// ---- the state
const text = 'remember-this-line-of-pane-three';
async function setUp() {
  fs.mkdirSync(OTHER, { recursive: true });
  fs.cpSync(import.meta.dirname, STAND_IN, { recursive: true });
  // One finished turn, then it waits at its prompt.
  fs.writeFileSync(path.join(STAND_IN, 'mode.json'), JSON.stringify({ silent: true, raw: true }));
  fs.writeFileSync('/tmp/claude', `#!/bin/sh\nexec '${process.execPath}' '${path.join(STAND_IN, 'claude.mjs')}' "$@"\n`, { mode: 0o755 });
  execFileSync('sudo', ['install', '-d', '/usr/local/bin']); execFileSync('sudo', ['install', '-m', '755', '/tmp/claude', '/usr/local/bin/claude']);
  install(oldFile);
  start('old');
  if (!await up('old')) throw new Error('the old version did not come up');
  await waitFor('the first-run window', () => evaluate(`(() => { const b = document.querySelector('[data-testid="first-run-wizard-skip"]'); if (b) b.click(); return !!b; })()`), 40_000);
  const [ticks] = await waitFor('the first pane has a shell', async () => { const p = await ptys(); return p.length && p; }, 60_000) ?? [];
  if (!ticks) throw new Error('no pane');
  log(`setup-hooks: ${(await cli('setup-hooks')).out.trim().split('\n')[0]}`);
  for (const [k, v] of [['theme', 'paper'], ['terminal.fontSize', '16']]) { const r = await cli('settings', 'set', k, v); expect(`setting ${k} = ${v}`, r.ok, r.err.trim()); }
  const agent = await split('right');
  const plain = await split('down');
  const hidden = await split('down');
  await type(ticks, 'i=0; while true; do i=$((i+1)); echo "tick $i"; sleep 1; done');
  await type(agent, 'claude');
  await type(plain, `cd '${OTHER}' && echo ${text}`);
  await type(hidden, 'echo stashed-pane-text');
  await waitFor('the stand-in agent runs', () => starts().length, 40_000);
  // The last pane opened is the last in the window.
  log(`stash button pressed: ${await evaluate(`(() => { const b = [...document.querySelectorAll('button[aria-label="Stash pane"]')].at(-1); if (b) b.click(); return !!b; })()`)}`);
  await sleep(1500);
  const first = (await json('current-workspace')) ?? {};
  await cli('new-workspace', '--name', 'second');
  await sleep(3000);
  const [second] = await waitFor('the second workspace has a shell', async () => { const p = (await ptys()).filter((x) => ![ticks, agent, plain, hidden].includes(x)); return p.length && p; }, 45_000) ?? [];
  if (second) await type(second, 'echo second-workspace-text');
  await cli('focus-workspace', first.id ?? first.workspace?.id ?? first.result?.id ?? '');
  await sleep(35_000); // the turn's hooks, and the 30 s saves
  return { ticks, agent, plain, hidden, second };
}
async function read(name, ids) {
  const s = { daemon: await daemon(), layout: layout(), settings: await settings(), screens: {}, sessions: (await sessions().catch(() => [])).map((x) => ({ id: x.id, state: x.state, cwd: x.cwd, resumeAgent: x.resumeAgent, resumeBinding: x.resumeBinding?.sessionId })), family: family(await processes()), starts: starts(), keys: jsonl('keys.jsonl') };
  for (const [k, id] of Object.entries(ids)) if (id) s.screens[k] = await screen(id);
  fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(s, null, 2));
  await shot(name);
  log(`${name}: daemon ${s.daemon?.pid} ${s.daemon?.spawnedByVersion}; layout ${JSON.stringify(s.layout)}`);
  return s;
}

/** After a start: what came back, against `before`. */
async function check(label, before, ids, t0, version, name) {
  if (!await up(name)) { expect(`${label}: the app starts`, false); return null; }
  await shot(`${label}-first-sight`);
  const probe = path.join(HOME, `key-${label}`);
  const took = await waitFor('a pane takes a key', async () => { if (fs.existsSync(probe)) return true; await cli('send', `echo x > '${probe}'`, '--submit', '--to', ids.plain); await sleep(400); return fs.existsSync(probe); }, 120_000, 300);
  expect(`${label}: a pane takes a key`, took, `${((Date.now() - t0) / 1000).toFixed(1)} s after the start`);
  await sleep(25_000); // anything that types by itself has done so
  const after = await read(label, ids);
  const daemons = (await processes()).filter(isDaemon);
  expect(`${label}: exactly one daemon, of ${version}`, daemons.length === 1 && after.daemon?.spawnedByVersion === version, `${daemons.length}, ${after.daemon?.spawnedByVersion}`);
  const was = new Map(before.family.map((p) => [keyOf(p), p]));
  const left = after.family.filter((p) => was.has(keyOf(p)));
  const orphans = (await processes()).filter((p) => was.has(keyOf(p)));
  expect(`${label}: no process of the version before is left`, left.length + orphans.length === 0, [...left, ...orphans].map((p) => `${p.pid} ${p.cmd.slice(0, 80)}`).join(' | '));
  expect(`${label}: workspaces, panes and the stashed one are there`, JSON.stringify(after.layout) === JSON.stringify(before.layout), JSON.stringify(after.layout));
  const has = (k, t) => after.screens[k]?.some((l) => l.includes(t));
  expect(`${label}: pane 1 has its text`, has('ticks', 'tick '), after.screens.ticks?.at(-1));
  expect(`${label}: pane 3 has its text`, has('plain', text));
  expect(`${label}: the stashed pane has its text`, has('hidden', 'stashed-pane-text'), after.screens.hidden?.slice(-2).join(' / '));
  if (!has('second', 'second-workspace-text')) log(`           the second workspace, before anybody opened it: ${JSON.stringify(after.screens.second)}`);
  const spaces = (await json('list-workspaces')) ?? {};
  const all = spaces.workspaces ?? spaces.result?.workspaces ?? (Array.isArray(spaces) ? spaces : []);
  const idOf = (n) => all.find((w) => w.name === n)?.id;
  await cli('focus-workspace', idOf('second') ?? '');
  await sleep(4000);
  await shot(`${label}-second-workspace`);
  const opened = await screen(ids.second);
  const dump = [path.join(DATA, 'buffers', `${ids.second}.buf`)].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'latin1').includes('second-workspace-text'));
  // A pane the released version brings back shows less than it holds: there the saved text counts.
  expect(`${label}: the second workspace has its text`, opened.some((l) => l.includes('second-workspace-text')) || (label === 'back' && dump[0]), `opened: ${JSON.stringify(opened)}; in the saved buffer: ${dump}`);
  await cli('focus-workspace', idOf('Workspace 1') ?? '');
  await sleep(3000);
  const pwd = path.join(HOME, `pwd-${label}`);
  await type(ids.plain, `pwd > '${pwd}'`);
  await sleep(1500);
  const folder = fs.existsSync(pwd) ? fs.readFileSync(pwd, 'utf8').trim() : 'nothing';
  expect(`${label}: pane 3 is in its folder`, folder === OTHER, folder);
  expect(`${label}: the settings are kept`, JSON.stringify(after.settings) === JSON.stringify(before.settings) || (after.settings && Object.entries(before.settings ?? {}).every(([k, v]) => !(k in after.settings) || JSON.stringify(after.settings[k]) === JSON.stringify(v))), JSON.stringify(Object.entries(before.settings ?? {}).filter(([k, v]) => JSON.stringify(after.settings?.[k]) !== JSON.stringify(v))));
  expect(`${label}: nothing started the agent by itself`, after.starts.length === before.starts.length, `${before.starts.length} starts before, ${after.starts.length} now; keys ${after.keys.length - before.keys.length}`);
  log(`           pane 2 shows: ${after.screens.agent?.slice(-3).join(' / ')}`);
  const offer = after.sessions.find((s) => s.id === ids.agent);
  expect(`${label}: Resume is offered for the conversation`, offer?.resumeAgent === 'claude' && offer.resumeBinding === before.starts.at(-1)?.session?.id, JSON.stringify(offer));
  return after;
}
async function resume(label, before, agent) {
  const buttons = await evaluate(`[...document.querySelectorAll('button')].map((b, i) => ({ i, text: (b.textContent || '').trim(), label: b.getAttribute('aria-label') || '', id: b.dataset.testid || '' })).filter((b) => /resume/i.test(b.text + b.label + b.id))`) ?? [];
  log(`           buttons: ${JSON.stringify(buttons)}`);
  if (!buttons.length) { expect(`${label}: the Resume button is on the screen`, false); return; }
  // The press types the line; the person looks at it and presses Enter.
  const press = () => evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => /resume claude/i.test(x.textContent || '')); if (b) b.click(); return b ? b.textContent.trim() : null; })()`);
  log(`           pressed: ${await press()}`);
  await sleep(2000);
  await shot(`${label}-resume-first-press`);
  log(`           pane 2 shows: ${(await screen(agent)).slice(-2).join('')}`);
  await cli('send-key', 'enter', '--to', agent);
  const now = await waitFor('the agent starts again', () => starts().length > before.starts.length && starts().at(-1), 20_000);
  expect(`${label}: Resume brings the same conversation back`, now?.argv?.includes(before.starts.at(-1)?.session?.id), JSON.stringify(now?.argv ?? null));
  await shot(`${label}-resumed`);
}

let failed = false;
try {
  const ids = await setUp();
  const before = await read('before', ids);
  const oldVersion = before.daemon?.spawnedByVersion;
  expect('the state is whole before the update', before.layout.length === 2 && before.layout[0].stashed.length === 1 && before.layout[0].shown.length === 3 && before.starts.length === 1, `${oldVersion}`);
  if (way === 'b') { install(newFile); await sleep(5000); expect('the open app goes on after the install', await evaluate('1+1').catch(() => 0) === 2); expect('and takes a key', await type(ids.plain, 'echo still-here')); await shot('installed-over-the-open-app'); await quit(); } else { await quit(); expect('the panes run on after the quit', (await processes()).filter(isDaemon).length === 1); install(newFile); }
  const after = await check('updated', before, ids, start('new'), flag('new-version'), 'new');
  if (after) await resume('updated', before, ids.agent);
  await sleep(5000);
  const full = await read('before-the-way-back', ids);

  log('===== the way back');
  await quit();
  log(`daemon stop: ${(await cli('daemon', 'stop')).out.trim()}`);
  const ended = await waitFor('no process of the new version is left', async () => !(await processes()).some(isOurs), 20_000);
  expect('the new one ends completely', ended);
  install(oldFile);
  await check('back', full, ids, start('back'), oldVersion, 'back');
} catch (err) { failed = true; log(`could not go on: ${err.stack}`); await shot('stopped-here'); }
finally {
  for (const [name, dir] of [['daemon', path.join(DATA, 'logs')], ['main', path.join(USER_DATA, 'logs')]]) for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (/\.log/.test(n)) { fs.mkdirSync(path.join(out, 'logs', name), { recursive: true }); fs.copyFileSync(path.join(dir, n), path.join(out, 'logs', name, n)); }
  if (fs.existsSync(path.join(STAND_IN, 'beats'))) fs.cpSync(path.join(STAND_IN, 'beats'), path.join(out, 'beats'), { recursive: true });
  const bad = checks.filter((c) => !c.ok);
  log(`===== ${checks.length - bad.length} of ${checks.length} as expected${bad.length ? `; UNEXPECTED: ${bad.map((c) => c.what).join('; ')}` : ''}`);
  fs.writeFileSync(path.join(out, 'log.txt'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify(checks, null, 2));
  process.exit(failed || bad.length ? 1 : 0);
}
