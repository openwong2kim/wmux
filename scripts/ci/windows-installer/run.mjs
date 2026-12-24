#!/usr/bin/env node
// What wmux's Windows installer does to a wmux that is running, measured on a
// disposable machine in the real home of the user it runs as.
//
//   node scripts/ci/windows-installer/run.mjs --case <id> --installers <dir> --out <dir>
//
// <dir> holds one folder per build (4.13.0, 4.20.0, rehearsal) with its Setup.
// Each case installs a build as a person does, opens panes (a stand-in agent
// with hooks and an MCP server, a plain counter beside a Notepad, an idle
// shell), reads everything, does the one thing the case is about, and reads
// everything again. Expectations are printed as OK or UNEXPECTED and never stop
// the run; only a run that could not measure exits 1.
//
//   a  4.13.0 runs, its update to 4.20.0 waits; the rehearsal Setup on top
//   b  4.20.0 runs; the rehearsal Setup on top, then `wmux daemon stop`
//   c  the rehearsal runs; the 4.20.0 Setup on top, then a full shutdown and start
//   c-shutdown-first  the rehearsal is shut down first, then the 4.20.0 Setup
//   d, d-released  the rehearsal (4.20.0) runs; its uninstall from the registry
//   e-keep-off, e-keep-on  the rehearsal's daemon process alone is killed
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  HOME, ROOT, STAGES, USER_DATA, WMUX_HOME, appDir, beats, cli, collectLogs, daemonStatus, desktopShot, evaluate, jsonLines, keyOf,
  listPanes, log, logText, openInExplorer, processes, ps, psJson, psQuote, readAll, roleOf, run, sha256, signature, sleep, waitFor, windowShot, withRole, wmuxReady,
} from './lib.mjs';

const BUILDS = {
  '4.13.0': { file: 'wmux-4.13.0.Setup.exe', sha256: '72ef556a5d02ac306e27e643329e87657e01c17f530da3a23cb89431ac5c039d' },
  '4.20.0': { file: 'wmux-4.20.0.Setup.exe', sha256: '4e5a2de1f4af884b26f79f5ddc917e26430afa358a094c1653c3f999885719f4' },
  rehearsal: { file: 'wmux-4.20.0.Setup.exe', sha256: '86a0703affa0905f24542700c8c41f407b91c59c8fe45bd140db02354f43c6af' },
};
/** The signed helper only the rehearsal ships: what tells it from 4.20.0. */
const HELPER_SHA = 'd54cad6f30d4c9afdf5985388f830ffb798333f837328c93cc72fa9d5fcbb780';

const flag = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const caseId = flag('case');
const installers = path.resolve(flag('installers') ?? '.');
const out = path.resolve(flag('out') ?? '.');
const standIns = path.join(out, 'stand-in');
fs.mkdirSync(out, { recursive: true });

// ----- findings --------------------------------------------------------------------

const checks = [];
function expect(what, ok, detail = '') {
  checks.push({ what, ok, detail });
  log(`${ok ? 'OK        ' : 'UNEXPECTED'} ${what}${detail ? `: ${detail}` : ''}`);
}

let shots = 0;
async function read(label) {
  const s = await readAll({ helperSha: HELPER_SHA, standIns });
  const stem = path.join(out, `${String(++shots).padStart(2, '0')}-${label}`);
  fs.writeFileSync(`${stem}.json`, JSON.stringify(s, null, 2));
  await windowShot(`${stem}-window.png`);
  fs.writeFileSync(`${stem}-window.txt`, await evaluate('document.body.innerText').catch((err) => `(${err.message})`));
  await desktopShot(`${stem}-desktop.png`);
  describe(label, s);
  return s;
}

const buildOf = (copy) => (copy.helper === HELPER_SHA ? 'rehearsal' : copy.helper ? 'unknown helper' : 'no helper');
/** The files the running daemon was started from: a staged copy or the install. */
function daemonCopy(s) {
  const dir = s.daemon?.exe && path.dirname(s.daemon.exe).toLowerCase();
  return [...s.install.stages, ...s.install.apps].find((c) => c.dir.toLowerCase() === dir) ?? null;
}

function describe(label, s) {
  const i = s.install;
  log(`===== ${label}`);
  for (const a of i.apps) log(`  app       ${a.dir} [${buildOf(a)}] daemon-bundle ${a.daemonBundle} version ${i.productVersion} asar ${i.asar} helper signature ${i.helperSignature?.status ?? 'none'}`);
  if (!i.apps.length) log(`  app       none; root ${i.rootExists ? JSON.stringify(i.root) : 'gone'}`);
  log(`  registry  ${i.registry ? `${i.registry.DisplayVersion} ${i.registry.UninstallString}` : 'no uninstall entry'}`);
  for (const c of i.stages) log(`  stage     ${c.dir} [${buildOf(c)}] daemon-bundle ${c.daemonBundle} wmux.exe ${c.wmuxExe}`);
  const copy = daemonCopy(s);
  log(`  daemon    ${s.daemon ? `pid ${s.daemon.pid} spawnedBy ${s.daemon.spawnedByVersion} sessions ${s.daemon.liveSessions}/${s.daemon.sessions} from ${s.daemon.exe} [${copy ? `${buildOf(copy)} ${copy.daemonBundle}` : '?'}]` : 'none'}`);
  for (const p of s.processes.filter((x) => x.role && x.role !== 'app-helper')) log(`  process   ${p.role} ${p.pid} (parent ${p.ppid}) ${p.exe} ${p.cmd.replace(/^("[^"]*"|\S+)\s*/, '').slice(0, 140)}`);
  log(`  below the daemon: ${s.processes.filter((x) => !x.role).map((p) => `${p.name}#${p.pid}`).join(' ') || 'nothing'}; app helpers ${s.processes.filter((x) => x.role === 'app-helper').length}`);
  for (const p of s.panes) log(`  pane      ${p.id} ${JSON.stringify(p.ptys)} program ${p.foreground ?? '-'} | ${(s.screens[p.ptys?.[0]] ?? []).slice(-2).join(' ⏎ ').slice(0, 200)}`);
  for (const b of s.standIns) log(`  stand-in  ${b.name}#${b.pid} ${b.alive ? 'alive' : `silent for ${Math.round(b.silentMs / 1000)} s`} beat ${b.beat} argv ${JSON.stringify(b.argv)} pane ${b.pty}`);
  for (const h of i.helperCopies) log(`  helper    ${h.file} ${h.signature}`);
  for (const c of s.agentCommands.filter((x) => x.wmux)) log(`  config    ${c.file} ${c.where}: ${c.command} ${(c.args ?? []).join(' ')}${c.missing.length ? ` MISSING ${c.missing.join(', ')}` : ''}`.slice(0, 330));
  log(`  config    foreign entries: ${s.agentCommands.filter((x) => !x.wmux).map((c) => `${path.basename(c.file)} ${c.where}`).join(', ') || 'none'}`);
  log(`  system    autostart ${JSON.stringify(i.autostart)} PATH ${JSON.stringify(i.userPath)} shortcuts ${JSON.stringify(i.shortcuts)} waiting installers ${JSON.stringify(i.waitingInstallers)}`);
}

const shellsOf = (s) => s.processes.filter((p) => s.daemon && p.ppid === s.daemon.pid && /^(pwsh|powershell|cmd|bash)\.exe$/i.test(p.name));

/** What became of the panes and the programs in them. `survive`: whether the same processes should go on. */
function compare(before, after, { survive, notepadStays = true }) {
  const live = new Set(after.processes.map(keyOf));
  const shells = shellsOf(before);
  const kept = shells.filter((p) => live.has(keyOf(p))).length;
  expect('every pane is there once', after.panes.length === before.panes.length && new Set(after.panes.flatMap((p) => p.ptys)).size === before.panes.length, `${before.panes.length} before, ${after.panes.length} after; same terminals ${after.panes.filter((p) => before.panes.some((b) => b.ptys?.[0] === p.ptys?.[0])).length}`);
  expect(survive ? 'the shells went on' : 'the shells are new ones', survive ? kept === shells.length : kept === 0, `${kept} of ${shells.length} shell processes are the same; ${shellsOf(after).length} shells now`);
  for (const name of ['claude', 'counter']) {
    const was = before.standIns.filter((b) => b.name === name && b.alive);
    const is = after.standIns.filter((b) => b.name === name && b.alive);
    const same = is.filter((b) => was.some((w) => w.pid === b.pid && w.startedAt === b.startedAt));
    expect(`${name}: never two copies`, is.length <= 1, `${was.length} before, ${is.length} after`);
    if (survive) expect(`${name}: the same process went on`, same.length === 1, is.map((b) => `#${b.pid}`).join(' ') || 'gone');
    else log(`           ${name}: ${same.length ? 'the same process went on' : is.length ? 'a new process runs' : 'it ended and nothing started it again'}`);
  }
  notepad(before, after, notepadStays);
  hooks(before, after);
}

function notepad(before, after, stays = true) {
  const was = before.processes.filter((p) => p.role === 'notepad');
  const live = new Set(after.processes.map(keyOf));
  if (!was.length) { log('           no Notepad ran before'); return; }
  const kept = was.filter((p) => live.has(keyOf(p))).length;
  expect(stays ? 'Notepad stays' : 'Notepad (4.13.0 has no rule for windowed programs)', stays ? kept === was.length : true, `${kept} of ${was.length} still open`);
}

function hooks(before, after) {
  const broken = after.agentCommands.filter((c) => c.wmux && c.missing.length);
  expect('no wmux entry names a missing file', broken.length === 0, broken.map((c) => `${c.where}: ${c.missing.join(', ')}`).join('; '));
  const lost = before.agentCommands.filter((c) => !c.wmux && !after.agentCommands.some((x) => x.file === c.file && x.command === c.command));
  expect('the entries that are not wmux\'s are still there', lost.length === 0, lost.map((c) => c.command).join('; '));
  hookRuns(before.at);
}

/** How the agent's own hook runs went since `since`. */
function hookRuns(since) {
  const rows = jsonLines(path.join(standIns, 'beats', 'hooks.jsonl')).filter((r) => r.t > since);
  const bad = rows.filter((r) => !r.ok);
  log(`           hook runs since then: ${rows.length}, failed ${bad.length}, forms ${[...new Set(rows.map((r) => r.form))].join('/') || '-'}, slowest ${Math.max(0, ...rows.map((r) => r.ms))} ms`);
  for (const r of bad.slice(0, 4)) log(`           failed: ${r.event} ${r.command} → ${r.error ?? `exit ${r.code}`} ${r.stderr}`);
}

// ----- what a person does ----------------------------------------------------------

/** Watch every process (and film the desktop) while `fn` runs; the folder it wrote to. */
async function observed(name, fn, { filmEverySeconds = 3 } = {}) {
  const dir = path.join(out, name);
  const stop = path.join(dir, 'stop');
  fs.mkdirSync(dir, { recursive: true });
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, 'observe.ps1'), '-Out', dir, '-Stop', stop, '-FilmEverySeconds', String(filmEverySeconds)], { windowsHide: true, stdio: 'ignore' });
  await waitFor('the process watch is on', () => jsonLines(path.join(dir, 'timeline.jsonl')).length > 20, { timeoutMs: 30_000, everyMs: 300, quiet: true });
  try { return { result: await fn(), dir }; } finally {
    fs.writeFileSync(stop, '');
    await new Promise((r) => { child.once('exit', r); setTimeout(r, 10_000); });
  }
}

/** When wmux's own processes, and the ones it started, came and went, in seconds after `t0`. */
function story(dir, t0) {
  const rows = jsonLines(path.join(dir, 'timeline.jsonl'));
  const named = /^(wmux.*|update|notepad|node|pwsh|powershell|taskkill|openconsole)\.exe$/i;
  for (const r of rows.filter((x) => x.ev !== 'present' && x.t >= t0 - 1500 && named.test(x.name))) {
    const role = roleOf({ name: r.name, cmd: r.cmd ?? '', exe: r.exe ?? '' });
    if (role === 'app-helper' || (!role && /observe\.ps1|-NonInteractive|cli-bundle/.test(r.cmd ?? ''))) continue;
    log(`  ${((r.t - t0) / 1000).toFixed(1).padStart(6)} s ${r.ev.padEnd(5)} ${role ?? r.name}#${r.pid} (parent ${r.ppid}) ${(r.cmd ?? '').slice(0, 170)}`);
  }
}
function exitAfter(dir, p, t0) {
  const row = jsonLines(path.join(dir, 'timeline.jsonl')).find((r) => r.ev === 'exit' && r.pid === p.pid && r.created === p.created);
  return row ? (row.t - t0) / 1000 : null;
}

async function runSetup(build) {
  const file = path.join(installers, build, BUILDS[build].file);
  log(`----- opening the ${build} Setup in Explorer`);
  await openInExplorer(file);
  await waitFor(`the ${build} Setup started`, async () => withRole(await processes(), 'setup').length, { timeoutMs: 30_000, everyMs: 300 });
  await waitFor(`the ${build} Setup ended`, async () => !withRole(await processes(), 'setup').length, { timeoutMs: 240_000 });
  const app = await waitFor('the app started by itself', async () => withRole(await processes(), 'app')[0], { timeoutMs: 60_000 });
  if (!app) await startApp();
  return !!app;
}

async function startApp() {
  const link = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'wmux.lnk');
  const target = fs.existsSync(link) ? link : path.join(ROOT, 'wmux.exe');
  log(`----- starting the app from ${target}`);
  await openInExplorer(target);
}

/** The tray's "Shut down wmux (close all sessions)", clicked with the mouse. */
async function shutDown() {
  const rows = await processes();
  const [app] = withRole(rows, 'app');
  const reapers = withRole(rows, 'reaper');
  log('----- tray icon → "Shut down wmux (close all sessions)"');
  const r = await ps(`& ${psQuote(path.join(import.meta.dirname, 'tray.ps1'))} -AppPid ${app?.pid ?? 0} -Item 'Shut down wmux (close all sessions)' -Shot ${psQuote(path.join(out, `tray-${Date.now()}.png`))}`, { timeoutMs: 90_000 });
  log(`           ${(r.out + r.err).trim().slice(0, 500)}`);
  const t0 = Date.now();
  const gone = await waitFor('no app and no daemon is left', async () => { const now = await processes(); return !withRole(now, 'app').length && !withRole(now, 'daemon').length; }, { timeoutMs: 40_000 });
  await reaperEnds(reapers, t0);
  return !!gone;
}

/** Those reapers have nothing to do any more since `t0`. */
async function reaperEnds(reapers, t0) {
  if (!reapers.length) return;
  const keys = new Set(reapers.map(keyOf));
  const ended = await waitFor('the pane reaper is gone', async () => !(await processes()).some((p) => keys.has(keyOf(p))), { timeoutMs: 45_000 });
  expect('the old reaper is gone within 35 s', !!ended && Date.now() - t0 < 36_000);
}

// ----- the wmux under test ---------------------------------------------------------

/** What the machine is, and the profile of somebody who uses agents: configs, the stand-ins on PATH. */
async function prepare() {
  const machine = await psJson("[pscustomobject]@{ os=(Get-CimInstance Win32_OperatingSystem).Caption; build=[Environment]::OSVersion.Version.ToString(); uac=(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System').EnableLUA; elevated=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators'); session=(Get-Process -Id $PID).SessionId; explorer=@(Get-Process explorer -ErrorAction SilentlyContinue).Count; notepad=(Get-Command notepad -ErrorAction SilentlyContinue).Source; node=(Get-Command node -ErrorAction SilentlyContinue).Source; pwsh=(Get-Command pwsh -ErrorAction SilentlyContinue).Source }");
  log(`machine: ${JSON.stringify(machine)} image ${process.env.ImageOS} ${process.env.ImageVersion}`);

  fs.cpSync(path.join(import.meta.dirname, 'stand-in'), standIns, { recursive: true });
  const bin = path.join(out, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['claude', 'counter']) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${path.join(standIns, `${name}.mjs`)}" %*\r\n`);
  await ps(`[Environment]::SetEnvironmentVariable('Path', ("$([Environment]::GetEnvironmentVariable('Path','User'))".TrimEnd(';') + ';' + ${psQuote(bin)}), 'User')`);

  const write = (parts, text) => { const file = path.join(HOME, ...parts); fs.mkdirSync(path.dirname(file), { recursive: true }); if (!fs.existsSync(file)) fs.writeFileSync(file, text); };
  write(['.claude', 'settings.json'], JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'cmd /c exit 0' }] }] } }, null, 2));
  write(['.claude.json'], JSON.stringify({ mcpServers: { other: { command: 'cmd', args: ['/c', 'exit 0'] } } }, null, 2));
  write(['.codex', 'config.toml'], 'model = "gpt-test"\n');
  write(['.gemini', 'settings.json'], '{}\n');
}

async function checkInstaller(build) {
  const file = path.join(installers, build, BUILDS[build].file);
  const sha = sha256(file);
  const sig = await signature(file);
  log(`installer ${build}: ${sha} ${sig?.status} ${sig?.thumbprint} ${sig?.subject}`);
  if (sha !== BUILDS[build].sha256) throw new Error(`${file} is not the ${build} installer`);
}

/** Install `build` on the clean machine and open the panes. */
async function setUp(build) {
  await prepare();
  await runSetup(build);
  if (!await wmuxReady('the app and its daemon answer')) throw new Error(`${build} did not come up`);
  if (await waitFor('the first-run window is open', () => evaluate("!!document.querySelector('[data-testid=\"first-run-wizard-skip\"]')"), { timeoutMs: 40_000 })) {
    await evaluate("document.querySelector('[data-testid=\"first-run-wizard-skip\"]').click()");
  }
  await installHooks();
  await openPanes();
}

async function installHooks(...options) {
  const r = await cli(['setup-hooks', ...options], { timeoutMs: 90_000 });
  log(`${['wmux setup-hooks', ...options].join(' ')}: ${r.ok ? 'ok' : 'FAILED'} ${(r.out + r.err).trim().replace(/\s*\n\s*/g, ' | ').slice(0, 1500)}`);
}

async function type(pty, text) {
  // A narrow pane wraps the prompt.
  await waitFor(`a prompt in ${pty}`, async () => /PS [A-Z]:.*>$/.test((await cli(['read-screen', '--to', pty, '--tail', '6'])).out.replace(/\s*\n/g, '').trim()), { timeoutMs: 60_000 });
  const r = await cli(['send', text, '--submit', '--to', pty]);
  if (!r.ok) log(`could not type into ${pty}: ${r.err.trim().slice(0, 300)}`);
}

async function openPanes() {
  const terminals = async () => (await listPanes()).flatMap((p) => p.surfacePtyIds ?? []);
  const first = await waitFor('the first pane has a shell', async () => (await terminals())[0], { timeoutMs: 90_000 });
  if (!first) throw new Error('no pane with a shell');
  await type(first, 'claude');
  for (const line of ['notepad; counter', '"idle shell $PID, administrator: $(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(\'Administrators\'))"']) {
    const known = new Set(await terminals());
    await cli(['split', '--direction', 'right']);
    const pty = await waitFor('the new pane has a shell', async () => (await terminals()).find((id) => !known.has(id)), { timeoutMs: 60_000 });
    if (pty) await type(pty, line);
  }
  for (const name of ['claude', 'counter']) await waitFor(`${name} runs`, () => beats(standIns).find((b) => b.name === name && b.alive), { timeoutMs: 40_000 });
}

/** Long enough for the daemon's 30 s state save and two rounds of the agent's hooks. */
const settle = async (seconds = 60) => { log(`letting it run for ${seconds} s`); await sleep(seconds * 1000); };

// ----- the cases -------------------------------------------------------------------

/** The build that ships the helper: its daemon runs the reaper from it. */
function checkRehearsalDaemon(s) {
  const copy = daemonCopy(s);
  expect('the daemon is the installed build\'s', !!copy && copy.daemonBundle === s.install.apps[0]?.daemonBundle, `${copy?.dir} ${copy?.daemonBundle} against ${s.install.apps[0]?.daemonBundle}`);
  expect('the daemon\'s copy has the signed helper', copy?.helper === HELPER_SHA);
  expect('one pane reaper runs', s.processes.filter((p) => p.role === 'reaper').length === 1);
}
function checkInstalled(s, build) {
  const [app] = s.install.apps;
  expect(`the installed files are the ${build} build's`, !!app && s.install.apps.length === 1 && (app.helper === HELPER_SHA) === (build === 'rehearsal') && s.install.productVersion.startsWith(build === '4.13.0' ? '4.13.0' : '4.20.0'), `${app?.dir} helper ${app?.helper ? 'yes' : 'no'}`);
  if (build === 'rehearsal') expect('the installed helper is validly signed', s.install.helperSignature?.status === 'Valid', `${s.install.helperSignature?.thumbprint}`);
}

const updateState = () => evaluate("(async () => ({ pending: await window.electronAPI.updater.getPendingInstall(), buttons: [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).filter((t) => /install|update|restart/i.test(t)) }))()").catch((err) => ({ error: err.message }));

/** What Settings › Updates answers to "Check for updates" (it installs a newer release at once, so last thing in a case). */
const checkForUpdates = () => evaluate(`new Promise((resolve) => {
  const u = window.electronAPI.updater;
  const answer = (event) => (data) => { off.forEach((f) => f()); resolve({ event, ...data }); };
  const off = [u.onUpdateNotAvailable(answer('not available')), u.onUpdateAvailable(answer('available')), u.onUpdateError(answer('error'))];
  setTimeout(answer('no answer'), 12000);
  u.checkForUpdates();
})`).catch((err) => ({ error: err.message }));

async function overlay(from, to, { survive, notepadStays, waitUpdate = false }) {
  await setUp(from);
  if (waitUpdate) {
    const pending = await waitFor('the update has downloaded by itself', async () => (await updateState()).pending, { timeoutMs: 300_000, everyMs: 5000 });
    expect('the 4.20.0 update waits behind its button', pending?.version?.replace(/^v/, '') === '4.20.0', JSON.stringify(await updateState()));
  }
  await settle();
  const before = await read(`before-${from}`);
  checkInstalled(before, from);
  let t0 = 0;
  const { dir } = await observed('install', async () => {
    t0 = Date.now();
    await runSetup(to);
    await wmuxReady('the new app and its daemon answer');
    log(`from the double click to a working window: ${Math.round((Date.now() - t0) / 1000)} s`);
    await settle(45);
  });
  story(dir, t0);
  const after = await read(`after-${to}`);
  checkInstalled(after, to);
  compare(before, after, { survive, notepadStays });
  log(`           update state now: ${JSON.stringify(await updateState())}`);
  return { before, after };
}

/** A full shutdown and a start: what brings the installed build's daemon in. */
async function restartFully(build) {
  const before = await read('before-shutdown');
  const down = await shutDown();
  expect('the tray menu shuts everything down', down);
  if (!down) return null;
  await sleep(3000);
  await startApp();
  await wmuxReady('the app and its daemon answer again');
  await settle(45);
  const after = await read('after-restart');
  checkDaemonBuild(after, build);
  compare(before, after, { survive: false });
  return after;
}

/** `wmux daemon stop` while the app is open: the app starts the installed build's daemon by itself. */
async function daemonStopped(build) {
  const before = await read('before-daemon-stop');
  log('----- wmux daemon stop, with the app open');
  const t0 = Date.now();
  const r = await cli(['daemon', 'stop']);
  log(`           ${(r.out + r.err).trim()}`);
  await reaperEnds(before.processes.filter((p) => p.role === 'reaper'), t0);
  await waitFor('a new daemon answers', async () => { const s = await daemonStatus(); return s && s.pid !== before.daemon.pid; }, { timeoutMs: 120_000 });
  await settle(45);
  const after = await read('after-daemon-stop');
  checkDaemonBuild(after, build);
  compare(before, after, { survive: false });
  return after;
}

function checkDaemonBuild(s, build) {
  const copy = daemonCopy(s);
  const [app] = s.install.apps;
  expect(`the daemon is the ${build} build's now`, !!copy && !!app && copy.daemonBundle === app.daemonBundle && buildOf(copy) === buildOf(app), `${copy?.dir} ${copy?.daemonBundle}`);
}

const CASES = {
  async a() {
    const { after } = await overlay('4.13.0', 'rehearsal', { survive: false, notepadStays: false, waitUpdate: true });
    checkRehearsalDaemon(after);
    await settle(60);
    const later = await read('later');
    compare(after, later, { survive: true });
    log(`           update state later: ${JSON.stringify(await updateState())}`);
    const answer = await checkForUpdates();
    expect('the released 4.20.0 is not offered to the rehearsal', answer.event === 'not available', JSON.stringify(answer));
  },
  async b() {
    const { before, after } = await overlay('4.20.0', 'rehearsal', { survive: true });
    expect('the released daemon still runs (same version number)', after.daemon?.pid === before.daemon?.pid, `${before.daemon?.pid} → ${after.daemon?.pid}`);
    checkRehearsalDaemon(await daemonStopped('rehearsal'));
  },
  async c() {
    const { before, after } = await overlay('rehearsal', '4.20.0', { survive: true });
    expect('the rehearsal daemon still runs (same version number)', after.daemon?.pid === before.daemon?.pid, `${before.daemon?.pid} → ${after.daemon?.pid}`);
    // Without the tray, the command still shows whether the released daemon takes over.
    if (!await restartFully('4.20.0')) await daemonStopped('4.20.0');
    await offTheHelper('wmux setup-hooks --runtime node', () => installHooks('--runtime', 'node'));
  },
  async 'c-shutdown-first'() {
    await setUp('rehearsal');
    await settle();
    const before = await read('before-shutdown');
    checkRehearsalDaemon(before);
    expect('the tray menu shuts everything down', await shutDown());
    await sleep(3000);
    await runSetup('4.20.0');
    await wmuxReady('the released app and its daemon answer');
    await settle(45);
    const after = await read('after-4.20.0');
    checkInstalled(after, '4.20.0');
    checkDaemonBuild(after, '4.20.0');
    compare(before, after, { survive: false });
    await offTheHelper('deleting the two helper copies in .wmux\\hooks, then wmux setup-hooks', async () => {
      for (const name of ['wmux-claude-hook.exe', 'wmux-codex-native.exe']) {
        try { fs.unlinkSync(path.join(WMUX_HOME, 'hooks', name)); } catch (err) { log(`           ${name}: ${err.code}`); }
      }
      await installHooks();
    });
  },
  d: () => uninstalled('rehearsal'),
  'd-released': () => uninstalled('4.20.0'),
  'e-keep-off': () => daemonKilled(false),
  'e-keep-on': () => daemonKilled(true),
};

/** Whether an agent config still runs one of the rehearsal's helper copies. */
const helperEntries = (s) => s.agentCommands.filter((c) => s.install.helperCopies.some((h) => h.file.toLowerCase() === c.command.toLowerCase()));

/** One way to take the agents' entries off the rehearsal's helper, with the released build installed. */
async function offTheHelper(way, act) {
  log(`           entries that run the rehearsal's helper: ${helperEntries(await read('before-hooks')).map((c) => `${path.basename(c.file)} ${c.where}`).join(', ') || 'none'}`);
  log(`----- ${way}`);
  await act();
  const last = await read('after-hooks');
  const on = helperEntries(last);
  expect('no agent entry runs the rehearsal\'s helper any more', on.length === 0, on.map((c) => `${path.basename(c.file)} ${c.where}`).join(', '));
  const broken = last.agentCommands.filter((c) => c.wmux && c.missing.length);
  expect('no wmux entry names a missing file', broken.length === 0, broken.map((c) => `${c.where}: ${c.missing.join(', ')}`).join('; '));
}

async function daemonKilled(keep) {
  await setUp('rehearsal');
  // The Settings toggle "Keep background processes when a pane closes" calls this.
  const saved = await evaluate(`window.electronAPI.settings.setPaneClose({ keepBackgroundProcesses: ${keep} })`);
  log(`keep background processes: ${JSON.stringify(saved)}`);
  await settle();
  const before = await read('before-kill');
  checkRehearsalDaemon(before);
  const daemon = before.processes.find((p) => p.role === 'daemon');
  const reaper = before.processes.find((p) => p.role === 'reaper');
  if (!daemon) throw new Error('no daemon to kill');
  let t0 = 0;
  const { dir } = await observed('kill', async () => {
    log(`----- killing the daemon process ${daemon.pid} alone`);
    t0 = Date.now();
    await ps(`Stop-Process -Id ${daemon.pid} -Force`);
    await waitFor('a new daemon answers', async () => { const s = await daemonStatus(); return s && s.pid !== daemon.pid; }, { timeoutMs: 120_000 });
    await settle(50);
  });
  story(dir, t0);
  const after = await read('after-kill');
  if (reaper) {
    const s = exitAfter(dir, reaper, t0);
    expect('the old reaper is gone within 35 s', s !== null && s <= 35, s === null ? 'it still runs' : `${s.toFixed(1)} s`);
  }
  expect('one app and one daemon run', after.processes.filter((p) => p.role === 'daemon').length === 1 && after.processes.filter((p) => p.role === 'app').length === 1);
  checkRehearsalDaemon(after);
  compare(before, after, { survive: false });
  for (const name of ['claude', 'counter']) {
    const was = before.standIns.find((b) => b.name === name && b.alive);
    const now = was && after.standIns.find((b) => b.pid === was.pid && b.startedAt === was.startedAt);
    expect(keep ? `${name}: kept running, as the setting says` : `${name}: stopped, as a pane close stops it`, !!now?.alive === keep);
  }
  await settle(60);
  const later = await read('later');
  compare(after, later, { survive: true });
}

async function uninstalled(build) {
  await setUp(build);
  await settle();
  const before = await read('before-uninstall');
  checkInstalled(before, build);
  if (build === 'rehearsal') checkRehearsalDaemon(before);
  const [, exe, args] = /^"([^"]+)"\s*(.*)$/.exec(before.install.registry?.UninstallString ?? '') ?? [];
  const uninstaller = async () => (await processes()).some((p) => roleOf(p) === 'squirrel' && /--uninstall/.test(p.cmd));
  if (!exe) throw new Error('no UninstallString in the registry');
  let t0 = 0;
  const { dir } = await observed('uninstall', async () => {
    log(`----- running the uninstall: ${before.install.registry.UninstallString}`);
    t0 = Date.now();
    await openInExplorer(exe, args);
    await waitFor('the uninstall started', uninstaller, { timeoutMs: 20_000, everyMs: 200 });
    await waitFor('the uninstall ended', async () => !await uninstaller(), { timeoutMs: 180_000 });
    await settle(45);
  });
  story(dir, t0);
  const after = await read('after-uninstall');
  const left = after.processes.filter((p) => p.role && p.role !== 'notepad');
  expect('no wmux process is left', left.length === 0, left.map((p) => `${p.role}#${p.pid} ${p.exe}`).join('; '));
  expect('daemon-runtime is gone', !fs.existsSync(STAGES), after.install.stages.map((c) => c.dir).join('; '));
  expect('no wmux.exe is left on disk', ![...after.install.apps, ...after.install.stages].some((c) => c.wmuxExe) && !fs.existsSync(path.join(ROOT, 'wmux.exe')), [...after.install.apps, ...after.install.stages].filter((c) => c.wmuxExe).map((c) => c.dir).join('; '));
  expect('no wmux-native.exe is left on disk', after.install.helperCopies.length === 0, after.install.helperCopies.map((h) => h.file).join('; '));
  expect('no wmux entry is left in an agent config', !after.agentCommands.some((c) => c.wmux), after.agentCommands.filter((c) => c.wmux).map((c) => `${c.file} ${c.where}`).join('; '));
  expect('the uninstall entry, autostart, PATH and shortcuts are gone', !after.install.registry && !after.install.autostart.length && !after.install.userPath.length && !after.install.shortcuts.length, JSON.stringify([after.install.autostart, after.install.userPath, after.install.shortcuts]));
  for (const name of ['claude', 'counter']) expect(`${name}: ended with its pane`, !after.standIns.some((b) => b.name === name && b.alive));
  notepad(before, after);
  hooks(before, after);
  listLeftovers();
  await stopByHand(after);
}

/** A daemon the uninstall left: what the hook's own steps for it do (taskkill on its tree, then the copies). */
async function stopByHand(after) {
  const daemon = after.processes.find((p) => p.role === 'daemon');
  if (!daemon) return;
  let t0 = 0;
  const { dir } = await observed('taskkill', async () => {
    log(`----- by hand: taskkill /PID ${daemon.pid} /T /F, then deleting daemon-runtime`);
    t0 = Date.now();
    const r = await run('taskkill.exe', ['/PID', String(daemon.pid), '/T', '/F']);
    log(`           ${(r.out + r.err).trim().replace(/\s*\n\s*/g, ' | ').slice(0, 1200)}`);
    await waitFor('daemon-runtime is deleted', () => {
      try { fs.rmSync(STAGES, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (err) { log(`           ${err.code} ${err.path}`); }
      return !fs.existsSync(STAGES);
    }, { timeoutMs: 60_000, everyMs: 3000 });
    await sleep(10_000);
  });
  story(dir, t0);
  const last = await read('after-taskkill');
  notepad(after, last);
  for (const name of ['claude', 'counter']) log(`           ${name}: ${last.standIns.some((b) => b.name === name && b.alive) ? 'still runs' : 'ended'}`);
}

function listLeftovers() {
  const walk = (dir, depth) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth > 0) walk(full, depth - 1); else log(`  left      ${full}\\`); } else log(`  left      ${full}`);
    }
  };
  walk(ROOT, 2);
  walk(WMUX_HOME, 1);
  walk(USER_DATA, 0);
  const size = (p) => { try { const s = fs.lstatSync(p); return s.isDirectory() ? fs.readdirSync(p).reduce((sum, n) => sum + size(path.join(p, n)), 0) : s.size; } catch { return 0; } };
  for (const dir of [ROOT, STAGES, WMUX_HOME, USER_DATA]) log(`  left      ${Math.round(size(dir) / 1024 / 1024)} MB in ${dir}`);
}

// ----- main ------------------------------------------------------------------------

let failure = null;
try {
  if (process.platform !== 'win32' || !CASES[caseId]) throw new Error(`usage: run.mjs --case <${Object.keys(CASES).join('|')}> --installers <dir> --out <dir> (Windows)`);
  for (const build of Object.keys(BUILDS)) if (fs.existsSync(path.join(installers, build))) await checkInstaller(build);
  if (appDir()) throw new Error('wmux is already installed for this user; this check is for a disposable machine');
  await CASES[caseId]();
} catch (err) {
  failure = err;
  log(`FAILED TO MEASURE: ${err.stack ?? err}`);
  await desktopShot(path.join(out, 'failure-desktop.png')).catch(() => undefined);
}
collectLogs(out);
fs.writeFileSync(path.join(out, 'run.log'), logText());
fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify({ case: caseId, failure: failure && String(failure.message), checks }, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Case ${caseId}\n\n${failure ? `**Failed to measure:** ${cell(failure.message)}\n\n` : ''}| | Expectation | Detail |\n|---|---|---|\n${checks.map((c) => `| ${c.ok ? 'OK' : '**UNEXPECTED**'} | ${cell(c.what)} | ${cell(c.detail)} |`).join('\n')}\n`);
}
process.exit(failure ? 1 : 0);
