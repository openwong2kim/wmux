// What the installer check reads from, and does to, the wmux installed for the
// user it runs as: the real install root, home and data folders, no suffix.
// Only for a disposable machine. Node built-ins and Windows PowerShell only.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
const LOCAL = process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local');
const ROAMING = process.env.APPDATA ?? path.join(HOME, 'AppData', 'Roaming');
/** Squirrel's install root. */
export const ROOT = path.join(LOCAL, 'wmux');
export const WMUX_HOME = path.join(HOME, '.wmux');
/** The copies the daemon runs from (src/main/daemon/daemonRuntimeStage.ts). */
export const STAGES = path.join(WMUX_HOME, 'daemon-runtime');
export const USER_DATA = path.join(ROAMING, 'wmux');
export const TEMP = os.tmpdir();
const HELPER = ['resources', 'native-hooks', 'wmux-native.exe'];
const DAEMON_BUNDLE = ['resources', 'daemon-bundle', 'index.js'];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const began = Date.now();
const lines = [];
export function log(message) {
  const line = `[+${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s] ${message}`;
  lines.push(line);
  console.log(line);
}
export const logText = () => `${lines.join('\n')}\n`;

/** Poll `fn` until it returns something truthy; null past the deadline. */
export async function waitFor(what, fn, { timeoutMs = 60_000, everyMs = 1000, quiet = false } = {}) {
  const t0 = Date.now();
  for (;;) {
    let value = null;
    try { value = await fn(); } catch { /* not yet */ }
    if (value) {
      if (!quiet) log(`${what}: after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      return value;
    }
    if (Date.now() - t0 >= timeoutMs) {
      log(`${what}: NOT within ${Math.round(timeoutMs / 1000)} s`);
      return null;
    }
    await sleep(everyMs);
  }
}

// ----- Windows PowerShell ----------------------------------------------------------

export function run(file, args, { timeoutMs = 60_000, env = process.env, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 128 * 1024 * 1024, env, cwd }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code ?? null : 0, out: String(stdout ?? ''), err: `${stderr ?? ''}${err && !stderr ? err.message : ''}` });
    });
  });
}

// A step that runs under PowerShell 7 hands on its module path, and Windows
// PowerShell then loads the wrong modules. Without one it uses its own.
delete process.env.PSModulePath;

const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
export const ps = (script, opts) => run('powershell.exe', [...PS, '-Command', `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`], opts);
/** `script`'s output through ConvertTo-Json; null when it failed or printed nothing. */
export async function psJson(script, opts) {
  const r = await ps(`${script} | ConvertTo-Json -Depth 5 -Compress`, opts);
  try { return JSON.parse(r.out); } catch { return null; }
}
export const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** For the CLI: no CI variables, and PATH as a new terminal has it. */
async function userEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(GITHUB_|RUNNER_|ACTIONS_|WMUX_|NODE_|CI$|Path$)/i.test(k)) env[k] = v;
  }
  env.Path = (await ps("[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')")).out.trim();
  return env;
}

/**
 * Open a program as a double click does: the desktop's Explorer starts it, so
 * it gets the signed-in user's own rights and environment, not this (elevated)
 * process's. Arguments go through a shortcut.
 */
export async function openInExplorer(file, args = '') {
  let target = file;
  if (args) {
    target = path.join(TEMP, `open-${Date.now()}.lnk`);
    await ps(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${psQuote(target)}); $s.TargetPath=${psQuote(file)}; $s.Arguments=${psQuote(args)}; $s.Save()`);
  }
  // It hands the file over and exits, with 1 on success too.
  await run('explorer.exe', [target], { timeoutMs: 20_000 });
}

// ----- processes -------------------------------------------------------------------

export const keyOf = (p) => `${p.pid}@${p.created}`;

export async function processes() {
  const rows = asList(await psJson("@(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; exe=$_.ExecutablePath; cmd=$_.CommandLine; session=$_.SessionId; created=$(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) } })"));
  return rows.map((r) => ({ ...r, cmd: r.cmd ?? '', exe: r.exe ?? '' }));
}

/** What a process is to wmux; null for one that is none of its business. */
export function roleOf(row) {
  const name = String(row.name).toLowerCase();
  const cmd = row.cmd;
  if (/^wmux-(native|claude-hook|codex)[^\\]*\.exe$/.test(name)) {
    return /pane-reaper/.test(cmd) ? 'reaper' : /path-reader/.test(cmd) ? 'path-reader' : /mcp-shim/.test(cmd) ? 'mcp-shim' : 'native-helper';
  }
  if (name === 'wmux.exe') {
    if (/--type=/.test(cmd)) return 'app-helper';
    if (/daemon(-bundle)?[\\/](daemon[\\/])?index\.js/i.test(cmd)) return 'daemon';
    if (/--squirrel-(install|updated|uninstall|obsolete)/.test(cmd)) return 'installer-hook';
    // Our image also runs as Node (`wmux.exe -e …`, `wmux.exe <script.js>`).
    const args = cmd.replace(/^\s*("[^"]*"|\S+)\s*/, '').trim();
    return args === '' || /^--/.test(args) ? 'app' : 'wmux-as-node';
  }
  if (name === 'update.exe' && /squirrel|wmux/i.test(row.exe + cmd)) return 'squirrel';
  if (/^wmux.*setup\.exe$/.test(name)) return 'setup';
  if (name === 'notepad.exe') return 'notepad';
  return null;
}

/** Every process below `root`, itself included; a parent that started after its child is a reused pid. */
export function treeOf(rows, root) {
  const byParent = Map.groupBy(rows, (r) => r.ppid);
  const out = [root];
  const seen = new Set([keyOf(root)]);
  for (let i = 0; i < out.length; i++) {
    for (const child of byParent.get(out[i].pid) ?? []) {
      if (seen.has(keyOf(child)) || child.created < out[i].created) continue;
      seen.add(keyOf(child));
      out.push(child);
    }
  }
  return out;
}

const brief = (p) => ({ role: roleOf(p), pid: p.pid, ppid: p.ppid, created: p.created, name: p.name, exe: p.exe, cmd: p.cmd.slice(0, 400) });

/** wmux's own processes, and everything its daemons started. */
export function wmuxProcesses(rows) {
  const own = rows.filter((r) => roleOf(r));
  const below = rows.filter((r) => roleOf(r) === 'daemon').flatMap((d) => treeOf(rows, d).slice(1)).filter((r) => !roleOf(r));
  return [...own, ...below].map(brief);
}
export const withRole = (rows, role) => rows.filter((r) => roleOf(r) === role);

// ----- files -----------------------------------------------------------------------

export function sha256(file) {
  try {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(4 * 1024 * 1024);
    try {
      for (let n; (n = fs.readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, n));
    } finally { fs.closeSync(fd); }
    return hash.digest('hex');
  } catch { return null; }
}
const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export async function signature(file) {
  return psJson(`Get-AuthenticodeSignature -LiteralPath ${psQuote(file)} | ForEach-Object { [pscustomobject]@{ status="$($_.Status)"; thumbprint=$_.SignerCertificate.Thumbprint; subject=$_.SignerCertificate.Subject } }`);
}

/** One copy of the app's files (an install folder, or a staged daemon copy). */
function copyFacts(dir) {
  // From 4.21.0 on index.js only turns the compile cache on; the daemon is daemon.js.
  const own = path.join(dir, 'resources', 'daemon-bundle', 'daemon.js');
  const bundle = fs.existsSync(own) ? own : path.join(dir, ...DAEMON_BUNDLE);
  return {
    dir,
    wmuxExe: fs.existsSync(path.join(dir, 'wmux.exe')),
    daemonBundle: sha256(bundle)?.slice(0, 12) ?? null,
    daemonBundleMtime: (() => { try { return Math.floor(fs.statSync(bundle).mtimeMs); } catch { return null; } })(),
    helper: sha256(path.join(dir, ...HELPER)),
  };
}

export function installDirs() {
  return list(ROOT).filter((n) => /^app-/.test(n)).map((n) => path.join(ROOT, n)).filter(isDir);
}
/** The folder the installed app runs from: the newest complete one. */
export function appDir() {
  return installDirs().filter((d) => fs.existsSync(path.join(d, 'wmux.exe'))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1) ?? null;
}

/** Every small .exe below `dirs`, by content: which of them is the build's helper. */
async function helperCopies(helperSha) {
  if (!helperSha) return [];
  const found = [];
  const walk = (dir, depth) => {
    for (const name of list(dir)) {
      const full = path.join(dir, name);
      let stat;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { if (depth > 0) walk(full, depth - 1); continue; }
      if (/\.exe$/i.test(name) && stat.size < 8 * 1024 * 1024 && sha256(full) === helperSha) found.push(full);
    }
  };
  for (const [dir, depth] of [[ROOT, 6], [WMUX_HOME, 7], [USER_DATA, 5], [path.join(LOCAL, 'SquirrelTemp'), 3]]) walk(dir, depth);
  return Promise.all(found.map(async (file) => ({ file, signature: (await signature(file))?.status ?? null })));
}

async function installFacts(helperSha) {
  const dir = appDir();
  const exe = dir && path.join(dir, 'wmux.exe');
  const registry = await psJson("Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\wmux' -ErrorAction SilentlyContinue | Select-Object DisplayName,DisplayVersion,UninstallString,QuietUninstallString,InstallLocation");
  const others = await psJson("[pscustomobject]@{ run=(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { $_.Value -match 'wmux' } | ForEach-Object { \"$($_.Name)=$($_.Value)\" }; path=([Environment]::GetEnvironmentVariable('Path','User') -split ';' | Where-Object { $_ -match 'wmux' }); shortcuts=@(Get-ChildItem ([Environment]::GetFolderPath('Desktop')),([Environment]::GetFolderPath('Programs')) -Recurse -Filter '*wmux*.lnk' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }) }");
  return {
    rootExists: fs.existsSync(ROOT),
    root: list(ROOT),
    updateExe: fs.existsSync(path.join(ROOT, 'Update.exe')),
    apps: installDirs().map(copyFacts),
    asar: dir && sha256(path.join(dir, 'resources', 'app.asar'))?.slice(0, 12),
    productVersion: exe && (await ps(`(Get-Item -LiteralPath ${psQuote(exe)}).VersionInfo.ProductVersion`)).out.trim(),
    helperSignature: dir && fs.existsSync(path.join(dir, ...HELPER)) ? await signature(path.join(dir, ...HELPER)) : null,
    stages: list(STAGES).map((n) => path.join(STAGES, n)).filter(isDir).map(copyFacts),
    helperCopies: await helperCopies(helperSha),
    registry,
    // PowerShell writes an empty pipeline as {}.
    ...Object.fromEntries(['run', 'path', 'shortcuts'].map((k) => [{ run: 'autostart', path: 'userPath' }[k] ?? k, asList(others?.[k]).filter((v) => typeof v === 'string')])),
    waitingInstallers: [...new Set([TEMP, path.join(LOCAL, 'Temp')])].flatMap((dir2) => list(dir2).filter((n) => /^wmux-update/i.test(n)).map((n) => path.join(dir2, n))),
  };
}

// ----- agent configs ---------------------------------------------------------------

const AGENT_CONFIGS = [
  ['.claude', 'settings.json'], ['.claude.json'], ['.codex', 'config.toml'], ['.codex', 'hooks.json'],
  ['.gemini', 'settings.json'], ['.gemini', 'config', 'mcp_config.json'], ['.gemini', 'antigravity-cli', 'settings.json'],
  ['.config', 'opencode', 'opencode.json'], ['.qwen', 'settings.json'], ['.copilot', 'hooks', 'wmux.json'],
].map((p) => path.join(HOME, ...p));

/** Every command in the agents' configs, with each file it names that does not exist. */
function agentCommands() {
  const entries = [];
  const add = (file, where, command, args) => {
    const text = [command, ...(args ?? [])].join(' ');
    const named = [command, ...(args ?? [])].flatMap((part) => (/^[A-Za-z]:[\\/]/.test(part) ? [part] : [...part.matchAll(/[A-Za-z]:[\\/][^"'|<>*?\r\n]*?\.(?:exe|mjs|cjs|js|cmd|ps1)/gi)].map((m) => m[0])));
    entries.push({ file, where, command, args, wmux: /wmux/i.test(`${where} ${text}`), missing: named.filter((f) => !fs.existsSync(f)) });
  };
  for (const file of AGENT_CONFIGS) {
    let text;
    try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { continue; }
    if (file.endsWith('.toml')) {
      const parts = (v) => [...v.matchAll(/'''([\s\S]*?)'''|"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[3] ?? JSON.parse(`"${m[2]}"`));
      let table = '';
      for (const line of text.split(/\r?\n/)) {
        const head = /^\s*\[+([^\]]+)\]+/.exec(line);
        if (head) table = head[1];
        const m = /^\s*(command|args|notify)\s*=\s*(.+)$/.exec(line);
        const [first, ...rest] = m ? parts(m[2]) : [];
        if (first !== undefined) add(file, `${table}.${m[1]}`, first, rest);
      }
      continue;
    }
    let json;
    try { json = JSON.parse(text); } catch { entries.push({ file, where: 'unreadable', command: '', wmux: false, missing: [] }); continue; }
    for (const [event, groups] of Object.entries(json.hooks ?? {})) {
      for (const g of asList(groups)) for (const h of asList(g?.hooks ?? g)) if (h?.command) add(file, `hooks.${event}${g?.matcher ? `(${g.matcher})` : ''}`, h.command, h.args);
    }
    for (const [name, server] of Object.entries(json.mcpServers ?? {})) if (server?.command) add(file, `mcpServers.${name}`, server.command, server.args);
    if (json.statusLine?.command) add(file, 'statusLine', json.statusLine.command);
  }
  return entries;
}

// ----- the running wmux ------------------------------------------------------------

/** The installed build's own CLI, from outside a pane. */
export async function cli(args, { timeoutMs = 30_000 } = {}) {
  const dir = appDir();
  if (!dir) return { ok: false, out: '', err: 'no installed app' };
  return run(process.execPath, [path.join(dir, 'resources', 'cli-bundle', 'index.js'), ...args], { timeoutMs, env: await userEnv() });
}
/** The same as the uninstall hook could run it: the installed exe as Node. */
export async function cliByInstalledExe(args, { timeoutMs = 30_000 } = {}) {
  const dir = appDir();
  return run(path.join(dir, 'wmux.exe'), [path.join(dir, 'resources', 'cli-bundle', 'index.js'), ...args], { timeoutMs, env: { ...await userEnv(), ELECTRON_RUN_AS_NODE: '1' } });
}
export async function cliJson(args, opts) {
  const r = await cli([...args, '--json'], opts);
  try { return JSON.parse(r.out); } catch { return null; }
}

export async function listPanes() {
  const panes = (await cliJson(['list-panes']))?.panes;
  return Array.isArray(panes) ? panes : [];
}

/** The renderer over the CDP port the app opens by default, found by the claim that names its pid. */
async function mainPage() {
  const app = withRole(await processes(), 'app');
  const dir = path.join(HOME, '.cache', 'wmux-cdp');
  for (const name of list(dir)) {
    const port = /^wmux-cdp-(\d+)\.lock$/.exec(name)?.[1];
    if (!port || !app.some((a) => a.pid === Number.parseInt(fs.readFileSync(path.join(dir, name), 'utf8'), 10))) continue;
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
    const page = targets.find((t) => t.type === 'page' && /\/index\.html([?#]|$)/.test(t.url));
    if (page) return page.webSocketDebuggerUrl;
  }
  return null;
}

async function cdp(method, params, timeoutMs = 15_000) {
  const url = await mainPage();
  if (!url) throw new Error('no wmux window over CDP');
  const socket = new WebSocket(url);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      socket.onerror = () => reject(new Error('CDP socket failed'));
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
      socket.onmessage = (event) => {
        const reply = JSON.parse(event.data);
        if (reply.id !== 1) return;
        clearTimeout(timer);
        if (reply.error) reject(new Error(reply.error.message)); else resolve(reply.result);
      };
    });
  } finally { socket.close(); }
}

/** The value of an expression in the app window. */
export async function evaluate(expression) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'evaluation failed');
  return r.result.value;
}
export async function windowShot(file) {
  try {
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  } catch (err) { log(`no window screenshot (${err.message})`); }
}
export async function desktopShot(file) {
  await ps(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $s=[System.Windows.Forms.SystemInformation]::VirtualScreen; $b=New-Object System.Drawing.Bitmap $s.Width,$s.Height; [System.Drawing.Graphics]::FromImage($b).CopyFromScreen($s.Left,$s.Top,0,0,$b.Size); $b.Save(${psQuote(file)})`);
}

export const daemonStatus = async () => {
  const s = await cliJson(['daemon', 'status'], { timeoutMs: 15_000 });
  return s?.running ? { pid: s.pid, version: s.version, spawnedByVersion: s.spawnedByVersion, uptime: s.uptime, sessions: s.sessions, liveSessions: s.liveSessions, paneJob: s.paneJob } : null;
};

/** The app, its window and its daemon all answer. */
export const wmuxReady = (what, timeoutMs = 240_000) => waitFor(what, async () => {
  const [app] = withRole(await processes(), 'app');
  const daemon = app && await daemonStatus();
  return daemon && (await listPanes()).length > 0 ? { app, daemon } : null;
}, { timeoutMs, everyMs: 2000 });

// ----- the stand-ins ---------------------------------------------------------------

export function beats(dir) {
  const now = Date.now();
  return list(path.join(dir, 'beats')).filter((n) => /-\d+-\d+\.json$/.test(n)).flatMap((n) => {
    try {
      const b = JSON.parse(fs.readFileSync(path.join(dir, 'beats', n), 'utf8'));
      return [{ name: b.name, pid: b.pid, startedAt: b.startedAt, at: b.at, beat: b.beat, argv: b.argv, pty: b.pty, session: b.session?.id ?? null, silentMs: now - b.at, alive: now - b.at < 6000 }];
    } catch { return []; }
  });
}
export function jsonLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

// ----- logs ------------------------------------------------------------------------

const LOG_DIRS = { daemon: path.join(WMUX_HOME, 'logs'), main: path.join(USER_DATA, 'logs') };
export function logTail(which, count) {
  const dir = LOG_DIRS[which];
  const newest = list(dir).filter((n) => /\.log$/.test(n)).sort().at(-1);
  if (!newest) return [];
  return fs.readFileSync(path.join(dir, newest), 'utf8').split(/\r?\n/).filter(Boolean).slice(-count);
}

/** wmux's and Squirrel's logs into the evidence folder. Never a token or a session file. */
export function collectLogs(out) {
  const copy = (from, to) => { try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); } catch { /* gone */ } };
  for (const [which, dir] of Object.entries(LOG_DIRS)) for (const n of list(dir)) if (/\.log(\.\d+)?$|^daemon-hang-.*\.txt$/.test(n)) copy(path.join(dir, n), path.join(out, 'logs', which, n));
  for (const n of list(WMUX_HOME)) if (/\.log(\.\d+)?$/.test(n)) copy(path.join(WMUX_HOME, n), path.join(out, 'logs', 'daemon', n));
  for (const dir of [ROOT, path.join(LOCAL, 'SquirrelTemp'), ...installDirs()]) {
    for (const n of list(dir)) if (/\.log$/i.test(n)) copy(path.join(dir, n), path.join(out, 'logs', 'squirrel', `${path.basename(dir)}-${n}`));
  }
}

// ----- one reading of everything ---------------------------------------------------

export async function readAll({ helperSha, standIns }) {
  const rows = await processes();
  const daemon = await daemonStatus();
  const daemonRow = daemon && rows.find((r) => r.pid === daemon.pid);
  const panes = await listPanes();
  const screens = {};
  for (const pty of panes.flatMap((p) => p.surfacePtyIds ?? [])) {
    const r = await cli(['read-screen', '--to', pty, '--tail', '14']);
    screens[pty] = (r.ok ? r.out : r.err).trim().split(/\r?\n/).filter((l) => l.trim()).slice(-8);
  }
  return {
    at: Date.now(),
    install: await installFacts(helperSha),
    processes: wmuxProcesses(rows),
    daemon: daemon && { ...daemon, exe: daemonRow?.exe ?? null, created: daemonRow?.created ?? null, cmd: daemonRow?.cmd ?? null },
    panes: panes.map((p) => ({ id: p.id, ptys: p.surfacePtyIds, agents: p.agents, foreground: p.foregroundProgram, deferred: p.deferred })),
    screens,
    standIns: beats(standIns),
    agentCommands: agentCommands(),
    logs: { daemon: logTail('daemon', 60), main: logTail('main', 80) },
  };
}
