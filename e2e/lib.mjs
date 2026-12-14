// Shared plumbing for the wmux Electron e2e suite: an isolated HOME, the plain
// electron binary on the .vite build, a fake `claude`, a pipe RPC client, and
// process cleanup (the app's daemon is detached).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { collectProcessTree } from '../scripts/perf-process-tree.mjs';
import { normalizeProcessRows } from '../scripts/lib/e2e-first-run-lib.mjs';
import { parseKillResults, windowsKillQuery } from '../scripts/lib/control-wmux-lib.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');
const WIN = process.platform === 'win32';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ARTIFACTS = process.env.WMUX_E2E_ARTIFACTS || path.join(ROOT, 'e2e', 'artifacts');
const SUFFIX = '-e2e';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 30_000, interval = 250, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

export function git(args, cwd) {
  return execFileSync('git', ['-c', 'user.name=wmux-e2e', '-c', 'user.email=e2e@wmux.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** A fresh HOME with the fake claude first on PATH, and a project cloned from
 *  a local bare remote. */
export function makeSandbox(name) {
  // macOS: the per-user temp dir is long enough that HOME/.wmux-e2e/session-<uuid>.sock
  // passes the 104-byte Unix socket limit, and the daemon cannot listen.
  // WMUX_E2E_SANDBOX_BASE puts the sandboxes elsewhere (a short enough path).
  const base = process.env.WMUX_E2E_SANDBOX_BASE || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
  fs.mkdirSync(base, { recursive: true });
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(base, `wmux-e2e-${name}-`)));
  // Windows: the profile directories the app (and Electron) read from these.
  if (WIN) for (const dir of ['AppData/Roaming', 'AppData/Local']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['claude', 'gh']) {
    fs.copyFileSync(path.join(ROOT, 'e2e', 'fake-bin', tool), path.join(bin, tool));
    fs.chmodSync(path.join(bin, tool), 0o755);
  }
  fs.writeFileSync(path.join(home, '.bashrc'), 'export PATH="$HOME/.local/bin:$PATH"\n');
  fs.writeFileSync(path.join(home, '.profile'), '. "$HOME/.bashrc"\n');
  const remote = path.join(home, 'remote.git');
  git(['init', '-q', '--bare', '-b', 'main', remote], home);
  const seed = path.join(home, 'seed');
  fs.mkdirSync(seed);
  git(['init', '-q', '-b', 'main'], seed);
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'e2e-project', version: '1.0.0', private: true, scripts: { test: 'node test.js' } }, null, 2));
  // The project's own test: feature.txt must say "done".
  fs.writeFileSync(path.join(seed, 'test.js'), [
    "const fs = require('fs');",
    "const v = fs.existsSync('feature.txt') ? fs.readFileSync('feature.txt', 'utf8').trim() : '(missing)';",
    "if (v !== 'done') { console.error(`FAIL feature.txt is ${v}`); process.exit(1); }",
    "console.log('PASS 1 test: feature.txt is done');",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n');
  git(['add', '.'], seed);
  git(['commit', '-q', '-m', 'seed'], seed);
  git(['remote', 'add', 'origin', remote], seed);
  git(['push', '-q', 'origin', 'main'], seed);
  const project = path.join(home, 'project');
  git(['clone', '-q', remote, project], home);
  fs.rmSync(seed, { recursive: true, force: true });
  return { home, bin, remote, project, runId: crypto.randomUUID(), startedAt: Date.now() };
}

/** The pull requests the fake gh recorded, by number. */
export function fakePrs(sb) {
  const db = path.join(sb.home, '.e2e-gh');
  if (!fs.existsSync(db)) return {};
  const out = {};
  for (const f of fs.readdirSync(db).filter((x) => /^pr-\d+\.json$/.test(x))) {
    const pr = JSON.parse(fs.readFileSync(path.join(db, f), 'utf8'));
    pr.body = fs.readFileSync(path.join(db, f.replace('.json', '.body')), 'utf8');
    out[pr.number] = pr;
  }
  return out;
}

/** The script the fake claude runs once in its worktree. */
export function setWorkerScript(sb, body) {
  fs.writeFileSync(path.join(sb.home, '.e2e-worker.sh'), `set -e\n${body}\n`);
}

/** A launch that timed out because Chromium could not bind its DevTools port. */
export function devtoolsBindFailed(err) {
  const text = `${err?.message ?? ''}\n${Array.isArray(err?.log) ? err.log.join('\n') : ''}`;
  return err?.name === 'TimeoutError' && text.includes('Cannot start http server for devtools');
}

/** Playwright kills a launch that timed out; wait until that app is gone so
 *  the next one does not meet its single-instance lock. Signal 0 only: the
 *  pid comes from the launch log, so it is never sent a real signal. */
async function waitLaunchedPidGone(err) {
  const m = /<launched> pid=(\d+)/.exec(`${err?.message ?? ''}\n${Array.isArray(err?.log) ? err.log.join('\n') : ''}`);
  if (!m) return;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try { process.kill(Number(m[1]), 0); } catch { return; }
    await sleep(250);
  }
}

/** `extraArgs` go to Electron after the harness's own (e.g. --force-device-scale-factor=2).
 *  `appRoot` is the app directory Electron starts (default: this checkout). */
export async function launchApp(sb, { extraArgs = [], appRoot = ROOT } = {}) {
  const env = {
    ...process.env,
    HOME: sb.home,
    PATH: `${sb.bin}${path.delimiter}${process.env.PATH}`,
    WMUX_DATA_SUFFIX: SUFFIX,
    WMUX_E2E_RUN: sb.runId,
    WMUX_TEST_CDP_PORT: '1',
  };
  delete env.WMUX_SOCKET_PATH;
  delete env.WMUX_AUTH_TOKEN;
  if (WIN) {
    // Node and Electron take the home and profile directories from these on
    // Windows (os.homedir() reads USERPROFILE), and the registry PATH refresh
    // would put the runner's own tools back ahead of the sandbox's.
    // (The spread copied Windows's `Path` under its own spelling: one PATH only.)
    for (const k of Object.keys(env)) {
      const key = k.toUpperCase();
      if ((key === 'PATH' && k !== 'PATH') || key === 'HOMEDRIVE' || key === 'HOMEPATH') delete env[k];
    }
    Object.assign(env, {
      USERPROFILE: sb.home,
      APPDATA: path.join(sb.home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(sb.home, 'AppData', 'Local'),
      WMUX_NO_PATH_REFRESH: '1',
    });
  }
  const launch = () =>
    _electron.launch({
      executablePath: require('electron'),
      // On macOS Electron puts userData under the real ~/Library, not $HOME, so
      // every run would restore the previous run's session.json.
      // The sandbox HOME has no login keychain, so the first safeStorage call
      // (the secret store loads at startup) would ask macOS to create one and
      // block the main thread on that dialog; a mock keychain never asks.
      args: [appRoot, '--no-sandbox', '--use-mock-keychain', `--user-data-dir=${path.join(sb.home, 'electron-user-data')}`, ...extraArgs],
      env,
      timeout: 90_000,
    });
  let app;
  try {
    app = await launch();
  } catch (err) {
    // The app draws its own CDP port (src/main/browser-session/cdpPort.ts).
    // When something still holds that port, Chromium cannot bind it, prints
    // no DevTools endpoint, and Playwright waits out its whole timeout
    // (wongtty-core on windows-latest, run 48763881042: WSAEADDRINUSE on
    // 18806 at the suite's third launch). That says nothing about the code
    // under test, so launch once more: the next start draws another port.
    if (!devtoolsBindFailed(err)) throw err;
    await waitLaunchedPidGone(err);
    console.warn('[e2e] the app could not bind its CDP port; launching again');
    app = await launch();
  }
  const logs = [];
  const keep = (d) => {
    logs.push(String(d));
    if (logs.length > 4000) logs.shift();
  };
  app.process().stdout?.on('data', keep);
  app.process().stderr?.on('data', keep);
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  return { app, win, logs };
}

/** Windows: every process (pid + creation time) this checkout or the sandbox
 *  started since the run began, and all they started (the detached daemon
 *  keeps the app's pid as its parent; the shells are the daemon's), never
 *  this test process or its parents. Another process's environment cannot
 *  be read here, so the run is told apart by command line and start time. */
function windowsRunProcesses(sb) {
  const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress';
  const rows = normalizeProcessRows(JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })), 'win32');
  const byPid = new Map(rows.map((r) => [r.ProcessId, r]));
  const ours = new Set();
  for (let pid = process.pid; pid && byPid.has(pid) && !ours.has(pid); pid = byPid.get(pid).ParentProcessId) ours.add(pid);
  const lower = (s) => (s ?? '').toLowerCase();
  const roots = rows.filter((r) => !ours.has(r.ProcessId) && r.CreationDate != null && r.CreationDate >= sb.startedAt - 1000
    && [ROOT, sb.home].some((dir) => lower(r.CommandLine).includes(lower(dir))));
  const { pids } = collectProcessTree(rows, roots.map((r) => r.ProcessId));
  return rows.filter((r) => pids.has(r.ProcessId) && !ours.has(r.ProcessId));
}

/** Every process of this run as { pid, command, createdAt }: the app and its
 *  detached daemon and ptys (they carry WMUX_E2E_RUN or the sandbox HOME in
 *  their environment; on Windows, see windowsRunProcesses). `command` is the
 *  command line (on macOS followed by the environment). */
export function runProcesses(sb) {
  if (WIN) return windowsRunProcesses(sb).map((r) => ({ pid: r.ProcessId, command: r.CommandLine ?? '', createdAt: r.CreationDate }));
  const mine = [];
  if (fs.existsSync('/proc')) {
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      try {
        const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
        if (!env.includes(`WMUX_E2E_RUN=${sb.runId}`) && !env.includes(`HOME=${sb.home}\0`)) continue;
        mine.push({ pid: Number(pid), command: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ') });
      } catch {
        /* gone or not ours */
      }
    }
  } else {
    // macOS: no /proc. `ps -E` appends each own process's environment to its command.
    const ps = execFileSync('ps', ['-AEww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    for (const line of ps.split('\n')) {
      if (!line.includes(`WMUX_E2E_RUN=${sb.runId}`) && !line.includes(`HOME=${sb.home} `)) continue;
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (pid && pid !== process.pid) mine.push({ pid, command: line });
    }
  }
  return mine;
}

/** Kill every process of this run (runProcesses). */
export function killRun(sb) {
  const mine = runProcesses(sb);
  if (WIN) {
    const q = windowsKillQuery(mine.map(({ pid, createdAt }) => ({ pid, createdAt })));
    if (!q) return 0;
    const results = parseKillResults(execFileSync(q.file, q.args, { encoding: 'utf8', windowsHide: true }));
    return Object.values(results).filter((r) => r === 'killed').length;
  }
  for (const { pid } of mine) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  return mine.length;
}

export async function shot(win, name) {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const p = path.join(ARTIFACTS, `${name}.png`);
  await win.screenshot({ path: p });
  return p;
}

/** The app's RPC pipe, as src/shared/constants.ts getPipeName names it. */
export function pipePath(sb) {
  return WIN ? `\\\\.\\pipe\\wmux${SUFFIX}-${os.userInfo().username || 'default'}` : path.join(sb.home, `.wmux${SUFFIX}.sock`);
}

/** Whether the app's RPC pipe is up: its auth token written, and a
 *  connection accepted. */
export function pipeReady(sb) {
  if (!fs.existsSync(path.join(sb.home, `.wmux${SUFFIX}-auth-token`))) return Promise.resolve(false);
  return new Promise((resolve) => {
    const s = net.connect(pipePath(sb));
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

/** One pipe RPC, framed like src/mcp/wmux-client.ts. */
export function rpc(sb, method, params, { commanderToken, timeout = 60_000 } = {}) {
  const auth = fs.readFileSync(path.join(sb.home, `.wmux${SUFFIX}-auth-token`), 'utf8').trim();
  const sock = pipePath(sb);
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const envelope = { id, method, params: { ...params, ...(commanderToken ? { token: commanderToken } : {}) }, token: auth, clientName: 'wmux-e2e' };
    if (commanderToken) envelope.commanderToken = commanderToken;
    const s = net.connect(sock);
    let buf = '';
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`rpc timeout ${method}`));
    }, timeout);
    s.on('connect', () => s.write(`${JSON.stringify(envelope)}\n`));
    s.on('data', (c) => {
      buf += c.toString('utf8');
      for (const line of buf.split('\n').slice(0, -1)) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== id) continue;
        clearTimeout(timer);
        s.end();
        if (msg.ok === false) reject(new Error(`${method}: ${typeof msg.error === 'string' ? msg.error : JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      }
      buf = buf.slice(buf.lastIndexOf('\n') + 1);
    });
    s.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}
