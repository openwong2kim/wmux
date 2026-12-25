#!/usr/bin/env node
// Opens a wmux build on Linux the way its user does, and says what worked:
// the window comes up, a command typed into a pane runs, and after a quit and
// a second start the same pane still answers and a new pane opens.
//
//   node scripts/linux-open-smoke.mjs --app <executable or AppImage> --cli <cli-bundle/index.js> --out <dir> [--arg <app argument>]...
//
// For builds scripts/control-wmux.mjs cannot drive: it ties the debugging port
// to the pid it started, and an AppImage's own runtime is that pid. A sandbox
// home and a data suffix of its own; at the end only processes whose
// environment carries that suffix are ended.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { envHasSuffix, launchEnv, parseCdpLog, scrubEnv } from './lib/control-wmux-lib.mjs';
import { sandboxEnv } from './lib/e2e-first-run-lib.mjs';

const opts = { arg: [] };
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].replace(/^--/, '');
  if (key === 'arg') opts.arg.push(process.argv[i + 1]); else opts[key] = process.argv[i + 1];
}
const app = path.resolve(opts.app);
const cli = path.resolve(opts.cli);
const out = path.resolve(opts.out);
fs.mkdirSync(out, { recursive: true });
const suffix = `-open-${crypto.randomBytes(3).toString('hex')}`;
const home = fs.mkdtempSync('/tmp/wmux-open-');
const base = sandboxEnv(process.env, { home, fakeBin: path.join(home, 'bin') });
const env = { ...launchEnv(base, suffix, { WMUX_NO_DIALOG: '1' }, { home }).env, ELECTRON_ENABLE_LOGGING: '1' };
const cliEnv = scrubEnv(base, suffix, { home });
const result = { app, suffix, args: opts.arg, extractAndRun: process.env.APPIMAGE_EXTRACT_AND_RUN ?? null, steps: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();

async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    result.steps.push({ name, ok: true, ms: Date.now() - started, ...(detail === undefined ? {} : { detail }) });
    console.log(`ok   ${name} (${Date.now() - started} ms)${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    return true;
  } catch (err) {
    result.steps.push({ name, ok: false, ms: Date.now() - started, reason: err.message });
    console.log(`FAIL ${name}: ${err.message}`);
    return false;
  }
}
async function until(what, ms, fn) {
  const by = Date.now() + ms;
  let last;
  while (Date.now() < by) {
    try { const v = await fn(); if (v) return v; } catch (err) { if (err.fatal) throw err; last = err.message; }
    await sleep(300);
  }
  throw new Error(`${what}: not within ${ms / 1000} s${last ? ` (${last})` : ''}`);
}

const getJson = (url) => new Promise((resolve, reject) => {
  http.get(url, { timeout: 3000 }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => { try { resolve(JSON.parse(text)); } catch (err) { reject(err); } });
  }).on('error', reject);
});
/** One DevTools call to the main window. */
async function cdp(port, method, params) {
  const pages = (await getJson(`http://127.0.0.1:${port}/json/list`)).filter((t) => t.type === 'page' && t.url.startsWith('file:') && new URL(t.url).pathname.endsWith('/index.html'));
  if (!pages.length) throw new Error('no window yet');
  const ws = new WebSocket(pages[0].webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} got no answer`)), 15_000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
      ws.onerror = () => reject(new Error('the debugging connection failed'));
      ws.onmessage = (m) => {
        const reply = JSON.parse(m.data);
        if (reply.id !== 1) return;
        clearTimeout(timer);
        if (reply.error) reject(new Error(reply.error.message)); else resolve(reply.result);
      };
    });
  } finally { ws.close(); }
}
const evaluate = async (port, expression) => (await cdp(port, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
async function shot(port, name) {
  try {
    const { data } = await cdp(port, 'Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(data, 'base64'));
  } catch (err) { console.log(`     no screenshot ${name}: ${err.message}`); }
}
const wmux = (args) => new Promise((resolve) => {
  execFile(process.execPath, [cli, ...args], { env: cliEnv, timeout: 30_000 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}`.trim().slice(0, 800) }));
});
/** Every process that carries this run's suffix. */
function ours() {
  const found = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (!envHasSuffix(fs.readFileSync(`/proc/${name}/environ`, 'utf8'), suffix)) continue;
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      let exe = null;
      try { exe = fs.readlinkSync(`/proc/${name}/exe`); } catch { /* gone */ }
      if (cmd) found.push({ pid: Number(name), exe, cmd: cmd.slice(0, 200) });
    } catch { /* gone */ }
  }
  return found;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const daemonPid = () => { try { return Number(fs.readFileSync(path.join(home, `.wmux${suffix}`, 'daemon.pid'), 'utf8').trim()) || null; } catch { return null; } };

async function start(n) {
  const logFile = path.join(out, `app-${n}.log`);
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(app, opts.arg, { env, detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  let ended = null;
  child.on('error', (err) => { ended = `did not start: ${err.message}`; });
  child.on('exit', (code, signal) => { ended ??= `ended with ${signal ?? `code ${code}`}`; });
  const read = () => fs.readFileSync(logFile, 'utf8');
  const run = { child, port: null };
  const up = await step(`start ${n}: the window is up`, async () => {
    await until('the window', 90_000, async () => {
      if (ended) throw Object.assign(new Error(`the app ${ended}; it said: ${read().trim().split('\n').slice(-12).join(' | ').slice(0, 1500)}`), { fatal: true });
      run.port = parseCdpLog(read()).requested;
      if (!run.port) throw new Error('no debugging port logged');
      return evaluate(run.port, "!!document.querySelector('#root > *')");
    });
  });
  if (up) {
    // The first run's own screen lies over the panes.
    if (n === 1) {
      await until('the first-run screen', 20_000, () => evaluate(run.port, `(() => { const b = document.querySelector('[data-testid="first-run-wizard-skip"]'); if (b) b.click(); return !!b; })()`)).catch((err) => console.log(`     ${err.message}`));
    }
    await sleep(1500);
    await shot(run.port, `start-${n}`);
  }
  return { ...run, up };
}
/** Type into the active pane; resolves the pid of the shell that ran it. */
async function type(name) {
  const file = path.join(home, `${name}.txt`);
  const sent = await until('the pane takes input', 45_000, async () => {
    const r = await wmux(['send', '--active', '--submit', `echo "typed-$((40+2)) $$" > '${file}'`]);
    if (!r.ok) throw new Error(r.out);
    return r;
  });
  const text = await until(`the pane runs the command (the CLI said: ${sent.out})`, 20_000, () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim());
  const m = /^typed-42 (\d+)$/.exec(text);
  if (!m) throw new Error(`the pane wrote "${text}"`);
  return Number(m[1]);
}
/** The app ends as on a quit; its panes and their daemon stay. */
async function quit(run) {
  const claim = path.join(home, '.cache', 'wmux-cdp', `wmux-cdp-${run.port}.lock`);
  const pid = Number.parseInt(fs.readFileSync(claim, 'utf8'), 10);
  process.kill(pid, 'SIGTERM');
  await until('the app ends', 20_000, () => !alive(pid));
  await sleep(5000);
}

let first; let shell;
try {
  first = await start(1);
  if (first.up) {
    const typed = await step('a command typed into a pane runs', async () => { shell = await type('one'); return { shell }; });
    await shot(first.port, 'typed');
    if (typed) {
      let daemon;
      const stayed = await step('after a quit the panes run on', async () => {
        daemon = daemonPid();
        const exe = fs.readlinkSync(`/proc/${daemon}/exe`);
        await quit(first);
        const seen = { daemon, exe, daemonAlive: alive(daemon), exeStillThere: fs.existsSync(exe), shellAlive: alive(shell), status: (await wmux(['daemon', 'status', '--json'])).out };
        if (!seen.daemonAlive || !seen.shellAlive) throw new Error(JSON.stringify(seen));
        return seen;
      });
      const second = await start(2);
      if (second.up) {
        await step('the same pane answers after the second start', async () => {
          const now = await type('two');
          const seen = { before: shell, now, daemonBefore: daemon, daemonNow: daemonPid() };
          if (stayed && now !== shell) throw new Error(`another shell answers: ${JSON.stringify(seen)}`);
          return seen;
        });
        await step('a new pane opens and runs a command', async () => {
          const split = await wmux(['split', '--direction', 'right']);
          if (!split.ok) throw new Error(`split: ${split.out}`);
          await sleep(3000);
          const now = await type('three');
          return { now, newShell: now !== shell };
        });
        await shot(second.port, 'two-panes');
      }
    }
  }
} finally {
  result.processesBeforeStop = ours();
  await wmux(['daemon', 'stop', '--json']);
  await sleep(2000);
  for (const { pid } of ours()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  // Its logs only: the rest of the home may hold tokens.
  try {
    const data = path.join(home, `.wmux${suffix}`);
    for (const name of fs.readdirSync(data)) if (/\.log(\.\d+)?$/.test(name)) fs.copyFileSync(path.join(data, name), path.join(out, `daemon-${name}`));
  } catch { /* no daemon started */ }
  result.ok = result.steps.length > 0 && result.steps.every((s) => s.ok);
  result.seconds = (Date.now() - t0) / 1000;
  fs.writeFileSync(path.join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(`linux open smoke: ${result.ok ? 'PASS' : 'FAIL'} in ${result.seconds} s`);
}
process.exit(result.ok ? 0 : 1);
