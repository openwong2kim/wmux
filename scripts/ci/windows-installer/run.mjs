#!/usr/bin/env node
// What wmux's Windows installer does to a wmux that is running, measured on a
// disposable machine in the real home of the user it runs as.
//
//   node scripts/ci/windows-installer/run.mjs --case <id> --installers <dir> --out <dir>
//
// <dir> holds one folder per build (4.13.0, 4.20.0, rehearsal, branch, fixed) with its
// Setup. The rehearsal is a signed build that is not released: its Setup's
// SHA-256 comes in REHEARSAL_SHA256, everything else about it is read from it.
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
//   d-waiting  the same with seven panes, a waiting agent and hidden and silent
//      jobs among them
//   d-branch-few, d-branch-many, d-branch-no-helper  the same with an installer
//      built from a branch: two panes; seven; seven and no native helper
//   e-keep-off, e-keep-on  the rehearsal's daemon process alone is killed, with
//      "keep background processes" off and on; then a pane is closed, to compare
//   e-keep-on-released, e-keep-off-branch, e-keep-on-branch  the same with
//      4.20.0, and with an installer built from a branch
//   stops, stops-no-helper  what three ways of stopping the daemon leave of its
//      panes, with the pane reaper and without
//   repositories, repositories-released, repositories-branch  what the sidebar
//      says about a pane in a repository on C: and one in a worktree of it
//   mapped-drive, mapped-drive-released, mapped-drive-branch  the same for a
//      repository on a mapped network drive and two worktrees of it
//   network-drive, network-drive-released, network-drive-branch  panes on C: and
//      on two network drives, one of which goes silent: how late the branches of
//      the others arrive, and whether the app still answers
//   drive-agent-released, drive-agent-branch, drive-agent-fixed, drive-agent-waits
//      an agent works on the drive that goes silent: does anything but its own
//      pane notice? "fixed" and "waits" are installers built from other branches,
//      to compare: one whose daemon does not wait for the drive, and one whose
//      daemon does while the app lets it
//   drive-restart-released, drive-restart-branch  the same panes, but everything
//      is started again beside the silent drive
//   drive-looks-branch  a build with trace-calls.ts in it: each way the app and
//      its daemon look at a network drive, by what a person does
//   drive-watch  without the app: one watch at a time on a drive that answers,
//      by Node and by Windows itself, and the error it ends with
//   drive-calls-branch  without the app: how long single calls at a silent drive
//      hold up their thread, and what fs.watch sees on a drive that answers
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  HOME, ROOT, STAGES, USER_DATA, WMUX_HOME, appDir, beats, cli, cliByInstalledExe, cliJson, collectLogs, daemonStatus, desktopShot, evaluate, jsonLines, keyOf,
  listPanes, log, logTail, logText, openInExplorer, processes, ps, psJson, psQuote, readAll, roleOf, run, sha256, signature, sleep, waitFor, windowShot, withRole, wmuxReady,
} from './lib.mjs';
import { offer } from './feed.mjs';
import { change, checkPlace, onDisk, onDrive } from './repositories.mjs';
import { callsOnSilentDrive, measure, networkDrives, oneWatch, readerStarts, saveTraces, startRecorder, tracedCalls, watchForFreezes, watchOnDrive } from './network-drive.mjs';

/** Each build's Setup by its SHA-256. */
const DIGESTS = {
  '4.13.0': '72ef556a5d02ac306e27e643329e87657e01c17f530da3a23cb89431ac5c039d',
  '4.20.0': '4e5a2de1f4af884b26f79f5ddc917e26430afa358a094c1653c3f999885719f4',
  rehearsal: process.env.REHEARSAL_SHA256?.toLowerCase(),
  // Built in the same workflow run (unsigned), so there is no digest to pin.
  branch: null,
  fixed: null,
  waits: null,
  next: null,
  after: null,
};
/** The builds that ship the native helper: what tells one from a release with the same version number. */
const SHIPS_HELPER = ['rehearsal', 'branch', 'fixed', 'waits', 'next', 'after'];
/** The helper of the build under test, by content, once it is installed. */
let helperSha = null;
let helperBuild = null;

const flag = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const caseId = flag('case');
const installers = path.resolve(flag('installers') ?? '.');
const out = path.resolve(flag('out') ?? '.');
const standIns = path.join(out, 'stand-in');
/** A build's Setup, and the version in its file name. */
const setupOf = (build) => {
  const dir = path.join(installers, build);
  const name = fs.readdirSync(dir).find((n) => /^wmux-.+\.Setup\.exe$/.test(n));
  if (!name) throw new Error(`no Setup in ${dir}`);
  return { file: path.join(dir, name), version: name.slice('wmux-'.length, -'.Setup.exe'.length) };
};
const PROGRAMS = ['claude', 'counter', 'quiet', 'hidden'];
/** How the agent stand-in behaves (stand-in.mjs). */
let agentMode = {};
fs.mkdirSync(out, { recursive: true });

// ----- findings --------------------------------------------------------------------

const checks = [];
function expect(what, ok, detail = '') {
  checks.push({ what, ok, detail });
  log(`${ok ? 'OK        ' : 'UNEXPECTED'} ${what}${detail ? `: ${detail}` : ''}`);
}

let shots = 0;
async function read(label) {
  const s = await readAll({ helperSha, standIns });
  const stem = path.join(out, `${String(++shots).padStart(2, '0')}-${label}`);
  fs.writeFileSync(`${stem}.json`, JSON.stringify(s, null, 2));
  await windowShot(`${stem}-window.png`);
  fs.writeFileSync(`${stem}-window.txt`, await evaluate('document.body.innerText').catch((err) => `(${err.message})`));
  await desktopShot(`${stem}-desktop.png`);
  describe(label, s);
  return s;
}

const buildOf = (copy) => (!copy.helper ? 'no helper' : copy.helper === helperSha ? helperBuild : 'unknown helper');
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
  for (const name of PROGRAMS.filter((n) => [...before.standIns, ...after.standIns].some((b) => b.name === n))) {
    const was = before.standIns.filter((b) => b.name === name && b.alive);
    const is = after.standIns.filter((b) => b.name === name && b.alive);
    const same = is.filter((b) => was.some((w) => w.pid === b.pid && w.startedAt === b.startedAt));
    expect(`${name}: never two copies`, is.length <= 1, `${was.length} before, ${is.length} after`);
    if (!was.length) log(`           ${name}: did not run before, ${is.length ? 'runs now' : 'does not run now'}`);
    else if (survive) expect(`${name}: the same process went on`, same.length === 1, is.map((b) => `#${b.pid}`).join(' ') || 'gone');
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
  const { file } = setupOf(build);
  log(`----- opening the ${build} Setup in Explorer`);
  await openInExplorer(file);
  await waitFor(`the ${build} Setup started`, async () => withRole(await processes(), 'setup').length, { timeoutMs: 30_000, everyMs: 300 });
  await waitFor(`the ${build} Setup ended`, async () => !withRole(await processes(), 'setup').length, { timeoutMs: 240_000 });
  if (SHIPS_HELPER.includes(build)) {
    helperBuild = build;
    helperSha = sha256(path.join(appDir() ?? ROOT, 'resources', 'native-hooks', 'wmux-native.exe'));
    expect(`the ${build} build ships the native helper`, !!helperSha, helperSha ?? 'none');
  }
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
  fs.writeFileSync(path.join(standIns, 'mode.json'), JSON.stringify(agentMode));
  for (const name of PROGRAMS) fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${path.join(standIns, `${name}.mjs`)}" %*\r\n`);
  await ps(`[Environment]::SetEnvironmentVariable('Path', ("$([Environment]::GetEnvironmentVariable('Path','User'))".TrimEnd(';') + ';' + ${psQuote(bin)}), 'User')`);

  const write = (parts, text) => { const file = path.join(HOME, ...parts); fs.mkdirSync(path.dirname(file), { recursive: true }); if (!fs.existsSync(file)) fs.writeFileSync(file, text); };
  write(['.claude', 'settings.json'], JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'cmd /c exit 0' }] }] } }, null, 2));
  write(['.claude.json'], JSON.stringify({ mcpServers: { other: { command: 'cmd', args: ['/c', 'exit 0'] } } }, null, 2));
  write(['.codex', 'config.toml'], 'model = "gpt-test"\n');
  write(['.gemini', 'settings.json'], '{}\n');
}

async function checkInstaller(build) {
  const { file } = setupOf(build);
  const sha = sha256(file);
  const sig = await signature(file);
  log(`installer ${build}: ${sha} ${sig?.status} ${sig?.thumbprint} ${sig?.subject}`);
  if (DIGESTS[build] !== null && sha !== DIGESTS[build]) throw new Error(`${file} is not the ${build} installer`);
}

/** Install `build` on the clean machine and open the panes. */
async function setUp(build, panes) {
  await prepare();
  await runSetup(build);
  if (!await wmuxReady('the app and its daemon answer')) throw new Error(`${build} did not come up`);
  if (await waitFor('the first-run window is open', () => evaluate("!!document.querySelector('[data-testid=\"first-run-wizard-skip\"]')"), { timeoutMs: 40_000 })) {
    await evaluate("document.querySelector('[data-testid=\"first-run-wizard-skip\"]').click()");
  }
  await installHooks();
  await openPanes(panes);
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

const WHO = '"idle shell $PID, administrator: $(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(\'Administrators\'))"';
/** The agent, a counter beside a Notepad, an idle shell. */
const PANES = ['claude', 'notepad; counter', WHO];

const terminals = async () => (await listPanes()).flatMap((p) => p.surfacePtyIds ?? []);
/** What was typed into each terminal; the ids survive a restart. */
const typed = new Map();

/** One pane per line, each typed into its own shell. */
async function openPanes(lines = PANES) {
  const first = await waitFor('the first pane has a shell', async () => (await terminals())[0], { timeoutMs: 90_000 });
  if (!first) throw new Error('no pane with a shell');
  typed.set(first, lines[0]);
  await type(first, lines[0]);
  for (const line of lines.slice(1)) await openPane(line);
  await programsRun(lines);
}

/** Which pane (in the order they were opened) each further pane is split off, so that none gets too narrow for a prompt. */
const SPLITS = [[0, 'right'], [0, 'right'], [1, 'right'], [0, 'down'], [1, 'down'], [2, 'down'], [3, 'down']];

async function openPane(line) {
  const known = new Set(await terminals());
  const [from, direction] = SPLITS[known.size - 1] ?? [0, 'down'];
  const pane = (await listPanes()).find((p) => p.surfacePtyIds?.includes([...typed.keys()][from]));
  if (pane) await cli(['focus-pane', pane.id]);
  await cli(['split', '--direction', direction]);
  const pty = await waitFor('the new pane has a shell', async () => (await terminals()).find((id) => !known.has(id)), { timeoutMs: 60_000 });
  if (!pty) return null;
  typed.set(pty, line);
  await type(pty, line);
  return pty;
}

/** Type every pane's line again, into the new shells of a restarted wmux. */
async function typeAgain() {
  for (const [pty, line] of typed) await type(pty, line);
  await programsRun([...typed.values()]);
}

async function programsRun(lines) {
  for (const name of PROGRAMS.filter((n) => lines.some((l) => l.includes(n)))) await waitFor(`${name} runs`, () => beats(standIns).find((b) => b.name === name && b.alive), { timeoutMs: 40_000 });
}

/** Long enough for the daemon's 30 s state save and two rounds of the agent's hooks. */
const settle = async (seconds = 60) => { log(`letting it run for ${seconds} s`); await sleep(seconds * 1000); };

// ----- the cases -------------------------------------------------------------------

/** A build that ships the helper: its daemon runs the reaper from it. */
function checkRehearsalDaemon(s) {
  const copy = daemonCopy(s);
  expect('the daemon is the installed build\'s', !!copy && copy.daemonBundle === s.install.apps[0]?.daemonBundle, `${copy?.dir} ${copy?.daemonBundle} against ${s.install.apps[0]?.daemonBundle}`);
  expect('the daemon\'s copy has the build\'s helper', copy?.helper === helperSha);
  expect('one pane reaper runs', s.processes.filter((p) => p.role === 'reaper').length === 1);
}
function checkInstalled(s, build) {
  const [app] = s.install.apps;
  expect(`the installed files are the ${build} build's`, !!app && s.install.apps.length === 1 && app.helper === (SHIPS_HELPER.includes(build) ? helperSha : null) && s.install.productVersion.startsWith(setupOf(build).version.split('-')[0]), `${app?.dir} helper ${app?.helper ? 'yes' : 'no'}`);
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
    // A daemon is replaced only by a build with another version number.
    const same = setupOf('4.20.0').version === setupOf('rehearsal').version;
    const { before, after } = await overlay('4.20.0', 'rehearsal', { survive: same });
    expect(`the released daemon ${same ? 'still runs (same version number)' : 'is replaced'}`, (after.daemon?.pid === before.daemon?.pid) === same, `${before.daemon?.pid} → ${after.daemon?.pid}`);
    checkRehearsalDaemon(same ? await daemonStopped('rehearsal') : after);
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
  'd-waiting': () => uninstalled('rehearsal', waiting()),
  'd-branch-few': () => uninstalled('branch', ['notepad', WHO]),
  'd-branch-many': () => uninstalled('branch', waiting()),
  'd-branch-no-helper': () => uninstalled('branch', waiting(), { helper: false }),
  'e-keep-off': () => daemonKilled('rehearsal', false),
  'e-keep-on': () => daemonKilled('rehearsal', true),
  'e-keep-on-released': () => daemonKilled('4.20.0', true),
  'e-keep-off-branch': () => daemonKilled('branch', false),
  'e-keep-on-branch': () => daemonKilled('branch', true),
  stops: () => stops({ helper: true }),
  'stops-no-helper': () => stops({ helper: false }),
  repositories: () => repositories('rehearsal', onDisk),
  'repositories-released': () => repositories('4.20.0', onDisk),
  'repositories-branch': () => repositories('branch', onDisk),
  'mapped-drive': () => repositories('rehearsal', onDrive),
  'mapped-drive-released': () => repositories('4.20.0', onDrive),
  'mapped-drive-branch': () => repositories('branch', onDrive),
  'network-drive': () => networkDrive('rehearsal'),
  'network-drive-released': () => networkDrive('4.20.0'),
  'network-drive-branch': () => networkDrive('branch'),
  'drive-agent-released': () => agentOnDrive('4.20.0'),
  'drive-agent-branch': () => agentOnDrive('branch'),
  'drive-agent-fixed': () => agentOnDrive('fixed'),
  'drive-agent-waits': () => agentOnDrive('waits'),
  'drive-restart-released': () => agentOnDrive('4.20.0', { restart: true }),
  'drive-restart-branch': () => agentOnDrive('branch', { restart: true }),
  'drive-looks-branch': () => driveLooks('branch'),
  'drive-watch': async () => {
    const drives = await networkDrives();
    const r = await run('net', drives.mapHealthy.split(' ').slice(1));
    log(`           ${drives.mapHealthy}: ${(r.out + r.err).trim()}`);
    await oneWatch(drives);
    drives.close();
  },
  'drive-calls-branch': () => driveCalls('branch'),
  // The first wave of 4.21.0: "branch" is 4.21.0, "next" the same as 4.21.1.
  'wave-released-setup': () => updated('4.20.0', 'branch', { inApp: false, survive: false }),
  'wave-released-in-app': () => updated('4.20.0', 'branch', { inApp: true, survive: false }),
  'wave-kept-setup': () => updated('branch', 'next', { inApp: false, survive: true }),
  'wave-kept-in-app': () => updated('branch', 'next', { inApp: true, survive: true }),
  'wave-kept-twice': () => keptTwice(),
};

const buttonWith = (words) => `[...document.querySelectorAll('button')].find((b) => ${words}.test(b.textContent))`;
const press = (words) => evaluate(`(() => { const b = ${buttonWith(words)}; b?.click(); return b?.textContent.trim() ?? null; })()`).catch(() => null);
const says = async (words) => (await evaluate('document.body.innerText').catch(() => '')).split('\n').filter((l) => words.test(l));

/** "Resume Claude", then Enter, in the first pane: the same conversation, once. */
async function resumed(before) {
  const [first] = typed.keys();
  const was = beats(standIns).filter((b) => b.name === 'claude');
  const id = was.at(-1)?.session;
  log(`----- "${await press(/Resume Claude/)}" and Enter`);
  await sleep(1500);
  await cli(['send-key', 'Enter', '--to', first]);
  const now = await waitFor('the agent runs again', () => alive('claude').find((b) => b.startedAt > before.at && b.argv?.includes('--resume')), { timeoutMs: 40_000 });
  expect('Resume brings the same conversation back', !!now && now.argv.includes(id), JSON.stringify(now?.argv ?? null));
}

/**
 * An update with panes running, by the Setup or from inside the app. `survive`:
 * the older daemon and everything in its panes go on (from 4.21.0), and the
 * person restarts the terminals later in Settings.
 */
async function updated(from, to, { inApp, survive }) {
  const newer = setupOf(to);
  const feed = inApp ? await offer(newer) : null;
  // An agent with hooks and an MCP server, a silent job, a Notepad beside a printing program, a hidden job, an idle shell.
  await setUp(from, ['claude', 'quiet', 'notepad; counter', 'Start-Process hidden -WindowStyle Hidden', WHO]);
  log(`stashed: ${await evaluate(`(() => { const b = [...document.querySelectorAll('button[aria-label="Stash pane"]')].at(-1); b?.click(); return !!b; })()`)}`);
  await settle(45);
  if (inApp) {
    const ready = await waitFor('the update has downloaded by itself', async () => (await updateState()).pending, { timeoutMs: 240_000, everyMs: 3000 });
    expect('the update waits behind its button', ready?.version?.replace(/^v/, '') === newer.version, JSON.stringify(await updateState()));
    log(`           the app says: ${JSON.stringify(await says(/ready to install|keep running|closes every/i))}`);
  }
  const before = await read('before');
  checkInstalled(before, from);
  let t0 = 0;
  const { dir } = await observed('update', async () => {
    t0 = Date.now();
    if (inApp) {
      const [app] = before.processes.filter((p) => p.role === 'app');
      const pressed = await press(/^\s*Install( now)?\s*$/i);
      log(`----- pressed ${JSON.stringify(pressed)} in the app`);
      if (!pressed) { log('           no such button on the screen: asked for as the button in Settings does'); void evaluate('window.electronAPI.updater.installUpdate()').catch(() => undefined); }
      await waitFor('the old app has ended', async () => !(await processes()).some((p) => p.pid === app.pid && p.created === app.created), { timeoutMs: 120_000, everyMs: 300 });
      await waitFor('the new app runs', async () => withRole(await processes(), 'app').some((p) => p.pid !== app.pid) && appDir()?.endsWith(newer.version), { timeoutMs: 240_000 });
      helperBuild = to;
      helperSha = sha256(path.join(appDir() ?? ROOT, 'resources', 'native-hooks', 'wmux-native.exe'));
    } else await runSetup(to);
    await wmuxReady('the new app and its daemon answer');
    log(`to a working window: ${Math.round((Date.now() - t0) / 1000)} s`);
    log(`           the app says: ${JSON.stringify(await says(/was updated|panes kept|Updating the background|not installed|update/i))}`);
    await settle(45);
  });
  story(dir, t0);
  if (feed) log(`           asked for: ${[...new Set(feed.asked)].join(' | ')}`);
  const after = await read('after');
  lifetimes(t0);
  checkInstalled(after, to);
  compare(before, after, { survive });
  const failedHooks = jsonLines(path.join(standIns, 'beats', 'hooks.jsonl')).filter((r) => r.t > t0 && !r.ok);
  expect('the agent\'s hooks went on working', failedHooks.length === 0, `${failedHooks.length} failed`);
  const mcp = jsonLines(path.join(standIns, 'beats', 'mcp.jsonl')).filter((r) => r.t > t0);
  log(`           the agent's MCP server since then: ${mcp.length} lines${mcp.length ? `, last ${JSON.stringify(mcp.at(-1)).slice(0, 300)}` : ''}`);
  for (const l of logTail('main', 600).filter((x) => /daemon-respawn|keeping the older|stale|AutoUpdater|not kept/i.test(x)).slice(-14)) log(`  main log  ${l.slice(0, 260)}`);
  const kept = await evaluate('window.electronAPI.daemon.keptOlder()').catch((err) => err.message);
  const fromVersion = setupOf(from).version;
  if (!survive) {
    expect('the daemon is a new one, of the new version', after.daemon?.pid !== before.daemon?.pid && after.daemon?.spawnedByVersion === newer.version && kept === null, `${before.daemon?.spawnedByVersion} → ${after.daemon?.spawnedByVersion}, kept ${JSON.stringify(kept)}`);
    await resumed(before);
    await read('resumed');
    feed?.close();
    return;
  }
  expect('the older daemon goes on and the app knows it', after.daemon?.pid === before.daemon?.pid && after.daemon?.spawnedByVersion === fromVersion && kept?.version === fromVersion, `${before.daemon?.pid} → ${after.daemon?.pid}, kept ${JSON.stringify(kept)}`);
  const fresh = await openPane('"new pane " + (6 * 7)');
  await sleep(2500);
  expect('a new pane works beside the kept ones', !!fresh && (await cli(['read-screen', '--to', fresh, '--tail', '8'])).out.includes('new pane 42'));

  log('----- the app is ended and started again: still the older daemon');
  await endApp();
  await sleep(2000);
  await startApp();
  await wmuxReady('the app answers again');
  await settle(20);
  const again = await read('started-again');
  expect('it is kept over another start', again.daemon?.pid === before.daemon?.pid);
  log(`           the app says: ${JSON.stringify(await says(/was updated|panes kept/i))}`);

  await restartTerminals(before.daemon.pid, again, newer.version);
  feed?.close();
}

/** Settings › General › "Restart terminals…", as a person does it. */
async function restartTerminals(oldPid, again, version) {
  log('----- Settings, General: "Restart terminals…"');
  await evaluate("document.querySelector('[data-rail-more]')?.click()").catch(() => undefined);
  await sleep(800);
  const opened = await evaluate("(() => { const m = [...document.querySelectorAll('[role=\"menuitem\"], [role=\"menu\"] button')].find((b) => /^\\s*Settings/.test(b.textContent)); m?.click(); return !!m; })()").catch(() => false);
  log(`           ⋯ → Settings: ${opened}`);
  const row = await waitFor('the row is there', () => evaluate("!!document.querySelector('[data-kept-daemon-restart]')"), { timeoutMs: 15_000, everyMs: 500 });
  if (row) {
    await windowShot(path.join(out, 'kept-row.png'));
    await evaluate("document.querySelector('[data-kept-daemon-restart]').click()");
    await waitFor('it asks first', () => evaluate("!!document.querySelector('[data-kept-daemon-confirm]')"), { timeoutMs: 5000, everyMs: 200 });
    await windowShot(path.join(out, 'kept-question.png'));
    await evaluate("document.querySelector('[data-kept-daemon-confirm]').click()");
  } else { expect('the row about the older service is in Settings', false); await evaluate('window.electronAPI.daemon.restartKept()'); }
  await waitFor('another daemon answers', async () => { const s = await daemonStatus(); return s && s.pid !== oldPid; }, { timeoutMs: 120_000 });
  await settle(30);
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))").catch(() => undefined);
  const last = await read('terminals-restarted');
  expect('now the daemon is of the new version', last.daemon?.spawnedByVersion === version && await evaluate('window.electronAPI.daemon.keptOlder()') === null, last.daemon?.spawnedByVersion);
  compare(again, last, { survive: false });
  await resumed(again);
  await read('resumed');
}

/** daemon.ping, asked by its own pipe. */
const ping = () => new Promise((resolve, reject) => {
  const s = net.connect(`\\\\.\\pipe\\wmux-daemon-${os.userInfo().username}`); let text = '';
  s.setTimeout(10_000, () => s.destroy(new Error('timed out')));
  s.on('error', reject);
  s.on('connect', () => s.write(`${JSON.stringify({ id: 'p', method: 'daemon.ping', params: {}, token: fs.readFileSync(path.join(WMUX_HOME, 'daemon-auth-token'), 'utf8').trim() })}\n`));
  s.on('data', (c) => { text += c; for (const l of text.split('\n').slice(0, -1)) { try { const r = JSON.parse(l); if (r.id === 'p') { s.destroy(); resolve(r.result); } } catch { /* half a line */ } } });
});

/**
 * 4.21.0's daemon kept through 4.21.1 and then 4.21.2. A bot worker's hook that
 * is written in between runs with the program the daemon names (runtimeExe,
 * src/main/index.ts setWorkerFenceRuntime): it must still be there, and run,
 * after the second one.
 */
async function keptTwice() {
  await setUp('branch');
  await settle(45);
  const before = await read('before');
  const program = async (when) => {
    const said = await ping().catch((err) => ({ error: err.message }));
    const exe = said.runtimeExe;
    const ran = exe && await run(exe, ['-e', 'console.log(6 * 7)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const installed = appDir() ?? '';
    expect(`${when}: the program for a worker's hook is the daemon's own copy, is there and runs`, !!exe && fs.existsSync(exe) && !exe.toLowerCase().startsWith(ROOT.toLowerCase()) && /^42/.test(ran?.out ?? '') && exe.toLowerCase() === before.daemon.exe.toLowerCase(), `${exe ?? JSON.stringify(said)}; installed now ${path.basename(installed)}`);
    return exe;
  };
  await program('4.21.0');
  let last = before;
  const seen = [];
  for (const to of ['next', 'after']) {
    const { version } = setupOf(to);
    await runSetup(to);
    await wmuxReady('the new app and its daemon answer');
    if (to === 'next') {
      await cli(['settings', 'set', 'theme', 'paper']);
      await windowShot(path.join(out, 'told-light.png'));
    }
    await settle(45);
    const now = await read(`after-${version}`);
    checkInstalled(now, to);
    compare(last, now, { survive: true });
    const kept = await evaluate('window.electronAPI.daemon.keptOlder()').catch((err) => err.message);
    expect(`${version}: the daemon of 4.21.0 goes on and is named`, now.daemon?.pid === before.daemon.pid && kept?.version === setupOf('branch').version, JSON.stringify(kept));
    seen.push(await program(version));
    last = now;
  }
  expect('it is the same program all the way', new Set(seen).size === 1, JSON.stringify(seen));
  await restartTerminals(before.daemon.pid, last, setupOf('after').version);
  const own = await ping();
  expect('the new daemon names its own copy', fs.existsSync(own.runtimeExe ?? '') && own.runtimeExe !== seen[0], own.runtimeExe);
}

/** One pane in each of the places, and what the sidebar says about it. */
async function repositories(build, makePlaces) {
  const places = await makePlaces();
  await setUp(build, [places[0].go]);
  const again = [];
  for (const [i, place] of places.entries()) {
    if (i > 0) await change(place);
    const pty = i > 0 ? await openPane(place.go) : [...typed.keys()][0];
    if (i === 0) await change(place);
    again.push(await checkPlace(place, pty, { expect, type }));
  }
  await read('repositories');
  for (const look of again) await look();
  for (const line of logTail('main', 400).filter((l) => /git|net use|refus/i.test(l)).slice(-20)) log(`  main log  ${line.slice(0, 300)}`);
}

/** Seven panes: an agent that waits at its prompt, a silent job, a window, a job with a hidden window, a printing program. */
function waiting() {
  agentMode = { silent: true, raw: true };
  return ['claude', 'quiet', 'notepad; counter', 'Start-Process hidden -WindowStyle Hidden', WHO, 'counter', WHO];
}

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

/** Each stand-in process: when it started and ended, in seconds after `t0`, and what it said about its end. */
function lifetimes(t0) {
  const ends = jsonLines(path.join(standIns, 'beats', 'ends.jsonl'));
  const s = (t) => ((t - t0) / 1000).toFixed(1);
  for (const b of beats(standIns).sort((x, y) => x.startedAt - y.startedAt)) {
    const said = ends.filter((e) => e.pid === b.pid && e.t >= b.startedAt).map((e) => `${e.reason} at ${s(e.t)} s`).join(', ');
    log(`  lifetime  ${b.name}#${b.pid} ${JSON.stringify(b.argv)}${b.session ? ` session ${b.session}` : ''} pane ${b.pty} started ${s(b.startedAt)} s, ${b.alive ? 'STILL RUNS' : `last beat ${s(b.at)} s`}${said ? `; ${said}` : ''}`);
  }
}
const alive = (name) => beats(standIns).filter((b) => b.name === name && b.alive);

/**
 * The daemon process dies alone. The agent waits at its prompt and a job is
 * silent, so neither notices by itself that its terminal is gone: does an old
 * one still run beside the one a person starts in the pane that came back? A
 * Notepad and a job started with a hidden window are there on purpose. Then
 * new panes with the same programs are closed: a crash should end what a close
 * ends.
 */
async function daemonKilled(build, keep) {
  agentMode = { silent: true, raw: true };
  const hiddenJob = 'Start-Process hidden -WindowStyle Hidden';
  await setUp(build, ['claude', 'quiet', 'notepad', hiddenJob]);
  // The Settings toggle "Keep background processes when a pane closes" calls this.
  log(`keep background processes: ${JSON.stringify(await evaluate(`window.electronAPI.settings.setPaneClose({ keepBackgroundProcesses: ${keep} })`))}`);
  await settle(45);
  const before = await read('before-kill');
  const [daemon] = before.processes.filter((p) => p.role === 'daemon');
  const [reaper] = before.processes.filter((p) => p.role === 'reaper');
  if (!daemon) throw new Error('no daemon to kill');
  if (SHIPS_HELPER.includes(build)) checkRehearsalDaemon(before);
  else log(`           pane reaper: ${reaper ? reaper.pid : 'none'}`);
  const quietOnes = ['claude', 'quiet', 'hidden'];
  const old = Object.fromEntries(quietOnes.map((n) => [n, alive(n)[0]]));
  const outlived = (name) => alive(name).some((x) => x.pid === old[name]?.pid && x.startedAt === old[name]?.startedAt);
  const inCrash = {};

  let t0 = 0;
  const { dir } = await observed('kill', async () => {
    log(`----- killing the daemon process ${daemon.pid} alone`);
    t0 = Date.now();
    await ps(`Stop-Process -Id ${daemon.pid} -Force`);
    await waitFor('a new daemon answers', async () => { const s = await daemonStatus(); return s && s.pid !== daemon.pid; }, { timeoutMs: 120_000 });
    await settle(15);
    lifetimes(t0);
    for (const name of quietOnes) inCrash[name] = outlived(name);
    log('----- "Resume Claude" and Enter in the first pane, and the job typed again in the second');
    const clicked = await evaluate("(() => { const b = [...document.querySelectorAll('button')].find((x) => /Resume Claude/.test(x.textContent)); b?.click(); return b?.textContent ?? null; })()");
    log(`           ${clicked ? `clicked "${clicked}"` : 'no Resume button'} at ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const [first, second] = typed.keys();
    // The button types the command; the person presses Enter.
    if (clicked) { await sleep(1500); await cli(['send-key', 'Enter', '--to', first]); } else await type(first, 'claude');
    await type(second, 'quiet');
    await waitFor('a new agent runs in the first pane', () => alive('claude').some((b) => b.startedAt > t0), { timeoutMs: 40_000 });
    await settle(90);
  }, { filmEverySeconds: 6 });
  story(dir, t0);
  const after = await read('after-resume');
  lifetimes(t0);
  if (reaper) {
    const s = exitAfter(dir, reaper, t0);
    expect('the old reaper is gone within 35 s', s !== null && s <= 35, s === null ? 'it still runs' : `${s.toFixed(1)} s`);
  }
  expect('one app and one daemon run', after.processes.filter((p) => p.role === 'daemon').length === 1 && after.processes.filter((p) => p.role === 'app').length === 1);
  if (SHIPS_HELPER.includes(build)) checkRehearsalDaemon(after);
  for (const name of ['claude', 'quiet']) expect(`${name}: the old one ended with its pane`, !outlived(name), `#${old[name]?.pid}`);
  compare(before, after, { survive: false });

  log('----- an ordinary close with the same setting: three new panes, closed again');
  const mark = Date.now();
  const extra = [await openPane('claude'), await openPane('quiet'), await openPane(hiddenJob)];
  const fresh = (name) => alive(name).find((b) => b.startedAt > mark);
  await waitFor('all three run in their new panes', () => quietOnes.every(fresh), { timeoutMs: 40_000 });
  await settle(15);
  const closing = Object.fromEntries(quietOnes.map((n) => [n, fresh(n)]));
  const surfaces = await cliJson(['list-surfaces']);
  const t1 = Date.now();
  for (const pty of extra) {
    const id = (Array.isArray(surfaces) ? surfaces : []).find((x) => x.ptyId === pty)?.id;
    const r = await cli(['close-surface', String(id)]);
    log(`           close-surface ${id} (${pty}): ${(r.out + r.err).trim()}`);
  }
  await settle(60);
  log('           seconds after the close:');
  lifetimes(t1);
  await read('after-close');
  for (const name of quietOnes) {
    const inClose = alive(name).some((b) => b.pid === closing[name]?.pid);
    expect(`${name}: a crash and a close do the same to it`, !!closing[name] && inCrash[name] === inClose, `it ${inCrash[name] ? 'went on' : 'ended'} in the crash and ${inClose ? 'went on' : 'ended'} at the close`);
  }
}

/** End the app alone, as the uninstall hook does first: a daemon without it is not started again. */
async function endApp() {
  const [app] = withRole(await processes(), 'app');
  if (app) await run('taskkill.exe', ['/PID', String(app.pid), '/F']);
}
/** The stand-ins and Notepads that are still there, so that the next start is counted on its own. */
async function endPrograms() {
  for (const p of [...PROGRAMS.flatMap(alive), ...withRole(await processes(), 'notepad')]) await run('taskkill.exe', ['/PID', String(p.pid), '/F', '/T']);
}
const noDaemon = () => waitFor('no daemon and no reaper is left', async () => { const now = await processes(); return !withRole(now, 'daemon').length && !withRole(now, 'reaper').length; }, { timeoutMs: 40_000, everyMs: 300 });

/** Make this the build a release without the native helper would be, and start over. */
async function takeHelperOut() {
  log('----- taking the native helper out of the install and the daemon\'s copy');
  await endApp();
  await cliByInstalledExe(['daemon', 'stop']);
  await noDaemon();
  await endPrograms();
  const stages = fs.existsSync(STAGES) ? fs.readdirSync(STAGES).map((n) => path.join(STAGES, n)) : [];
  for (const dir of [appDir(), ...stages]) fs.rmSync(path.join(dir, 'resources', 'native-hooks', 'wmux-native.exe'), { force: true });
  helperSha = null;
  await startApp();
  await wmuxReady('the app and its daemon answer again');
  expect('no pane reaper runs', withRole(await processes(), 'reaper').length === 0);
  await typeAgain();
}

/** What is left of the panes when the app is gone and the daemon is asked to stop, ended alone, or ended with its tree. */
async function stops({ helper }) {
  await setUp('rehearsal', waiting());
  if (!helper) await takeHelperOut();
  const ways = {
    'wmux daemon stop': () => cliByInstalledExe(['daemon', 'stop']),
    'taskkill /F': (pid) => run('taskkill.exe', ['/PID', String(pid), '/F']),
    'taskkill /F /T': (pid) => run('taskkill.exe', ['/PID', String(pid), '/F', '/T']),
  };
  for (const [way, act] of Object.entries(ways)) {
    await settle(35);
    const label = way.replace(/\W+/g, '-');
    const before = await read(`before-${label}`);
    log(`           pane reapers: ${before.processes.filter((p) => p.role === 'reaper').length}`);
    let t0 = 0;
    const { dir } = await observed(label, async () => {
      await endApp();
      log(`----- ${way}`);
      t0 = Date.now();
      const r = await act(before.daemon.pid);
      log(`           after ${Date.now() - t0} ms: ${(r.out + r.err).trim().replace(/\s*\n\s*/g, ' | ').slice(0, 200)}`);
      await noDaemon();
      await settle(40);
    });
    story(dir, t0);
    const after = await read(`after-${label}`);
    lifetimes(t0);
    log(`  RESULT    ${helper ? 'with' : 'without'} the reaper, ${way}: ${['claude', 'quiet', 'counter', 'hidden'].map((n) => `${n} ${after.standIns.some((b) => b.name === n && b.alive) ? 'SURVIVES' : 'ended'}`).join(', ')}, Notepad ${after.processes.some((p) => p.role === 'notepad' && before.processes.some((b) => keyOf(b) === keyOf(p))) ? 'stays' : 'ENDED'}, wmux processes left ${after.processes.filter((p) => p.role && p.role !== 'notepad').length}`);
    await endPrograms();
    if (way === Object.keys(ways).at(-1)) break;
    await startApp();
    await wmuxReady('the app and its daemon answer again');
    await typeAgain();
  }
}

/**
 * One pane on C:, one on a network drive that is well, one on a drive whose
 * server goes silent. A hanging server should hold up the panes on its own
 * drive and nobody else.
 */
async function networkDrive(build) {
  const drives = await networkDrives();
  const { local, healthy } = drives.dirs;
  await setUp(build, [`cd ${psQuote(local)}`, `${drives.mapSilent}; cd Z:\\repo`, `${drives.mapHealthy}; cd Y:\\repo`, WHO, WHO]);
  const [, , , elsewhere] = typed.keys();
  // As a shell reports its folder; it then stays busy, so its prompt does not take it back.
  const report = (pty, folder) => type(pty, `Write-Host -NoNewline "$([char]27)]7;file://$env:COMPUTERNAME/${folder.replaceAll('\\', '/')}$([char]7)"; Start-Sleep 3600`);
  await settle(45);
  const before = await read('before');
  for (const [drive, share] of [['Z:', 'check-silent'], ['Y:', 'check-healthy']]) {
    if (!Object.values(before.screens).flat().some((l) => l.includes(`PS ${drive}\\repo>`))) throw new Error(`no pane got to ${share} on ${drive}`);
  }
  if (!await drives.throughProxy()) throw new Error('drive Z: does not go through the proxy');
  await startRecorder();
  let freezes = watchForFreezes(withRole(await processes(), 'app')[0].pid, out);
  const phases = [];
  let isSilent = false;
  const silence = async (on) => { if (isSilent !== on) await drives.silence(isSilent = on); };
  const phase = async (label, seconds, repos, patienceMs) => {
    const from = Date.now();
    phases.push(await measure(label, seconds, repos, { patienceMs, rescue: () => silence(false) }));
    tracedCalls(from, { slow: true });
    fs.writeFileSync(path.join(out, 'phases.json'), JSON.stringify(phases, null, 2));
  };
  const { dir } = await observed('drive', async () => {
    await phase('every drive answers', 30, { local, healthy, silent: drives.dirs.silent });
    await silence(true);
    // Past the 60 s after which the SMB client gives a silent server up.
    await phase('Z: is silent and nobody touches it', 80, { local, healthy });
    log('----- a pane reports a folder on Z: as its own');
    await report(elsewhere, 'Z:\\other');
    // Long, to see the end of it.
    await phase('a pane has moved to Z:', 30, { local, healthy }, 360_000);
    await windowShot(path.join(out, 'silent-window.png'));
    await silence(false);
    await sleep(10_000);
    await silence(true);
    await sleep(3000);
    await freezes.end();
    await endApp();
    const t0 = Date.now();
    await startApp();
    const [app] = await waitFor('the app has a process', async () => { const rows = withRole(await processes(), 'app'); return rows.length && rows; }, { timeoutMs: 60_000, everyMs: 300 });
    const up = await waitFor('the window answers after a start beside a silent drive', () => startRecorder(), { timeoutMs: 300_000 });
    log(`           ${up ? `after ${Math.round((Date.now() - t0) / 1000)} s` : 'NOT AT ALL'}`);
    if (!up) await silence(false);
    freezes = watchForFreezes(app.pid, out);
    await phase('the app was started beside a silent Z:', 30, { local, healthy }, 180_000);
    await desktopShot(path.join(out, 'started-beside-silent.png'));
    await silence(false);
  }, { filmEverySeconds: 15 });
  await freezes.end();
  readerStarts(dir, phases);
  saveTraces(out);
  await read('after');
  for (const p of phases) {
    for (const [name, where] of [['local', 'C:'], ['healthy', 'the other network drive']]) expect(`${p.label}: a branch on ${where} arrives within a second`, p[name].late === 0, `slowest ${p[name].max} ms, ${p[name].late} of ${p[name].count} late`);
    for (const who of ['app', 'daemon']) expect(`${p.label}: the ${who} answers within a second`, p[who] < 1000, `slowest ${p[who]} ms`);
  }
  drives.close();
}

/**
 * A job and an idle shell on C:, a shell and an agent that waits at its prompt
 * in a repository on drive Z:, whose server goes silent. Nobody touches
 * anything. `restart`: everything is shut down first and started again beside
 * the silent drive, as after a reboot without the company's network.
 */
async function agentOnDrive(build, { restart = false } = {}) {
  agentMode = { silent: true, raw: true };
  const drives = await networkDrives();
  await setUp(build, ['counter', WHO, `${drives.mapSilent}; cd Z:\\repo`, 'cd Z:\\repo; claude']);
  await settle(45);
  const before = await read('before');
  if (!await drives.throughProxy()) throw new Error('drive Z: does not go through the proxy');
  const rows = await evaluate("window.electronAPI.pty.list().then((l) => l.map((p) => ({ id: p.id, cwd: p.cwd, conversationIn: p.resumeBinding?.cwd ?? null })))");
  log(`           the app's list: ${JSON.stringify(rows)}`);
  if (!rows.some((r) => /^z:/i.test(r.conversationIn ?? ''))) throw new Error('no conversation on Z:');
  const since = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
  let t0 = 0;
  // The idle shell on C: and the one on the drive: a line typed into each, until its answer shows.
  const shellsAnswer = async (word, timeoutMs) => {
    const asked = Date.now();
    const sent = new Set();
    const left = new Map([...typed].slice(1, 3));
    await waitFor(`both shells answer (${word})`, async () => {
      for (const [pty, line] of left) {
        if (!sent.has(pty) && (await cli(['send', `"${word}-" + (6 * 7)`, '--submit', '--to', pty])).ok) sent.add(pty);
        if (sent.has(pty) && (await cli(['read-screen', '--to', pty, '--tail', '8'])).out.includes(`${word}-42`)) {
          left.delete(pty);
          log(`           a shell answers after ${((Date.now() - asked) / 1000).toFixed(1)} s (${word}): ${line.slice(0, 40)}`);
        }
      }
      return left.size === 0;
    }, { timeoutMs, everyMs: 500 });
  };
  const { dir } = await observed('silent', async () => {
    if (restart) {
      await endApp();
      await cliByInstalledExe(['daemon', 'stop']);
      await noDaemon();
      await endPrograms();
    }
    await drives.silence(true);
    t0 = Date.now();
    // Asked by its own pipe, not through the app.
    let over = false;
    const watching = (async () => {
      let was = null;
      for (; !over; await sleep(1000)) {
        const asked = Date.now();
        const s = await daemonStatus();
        const now = s && Date.now() - asked < 10_000 ? `daemon ${s.pid} answers, ${s.liveSessions} of ${s.sessions} panes live` : 'no answer from a daemon';
        if (now !== was) log(`  ${((asked - t0) / 1000).toFixed(1).padStart(6)} s ${was = now}`);
      }
    })();
    if (restart) {
      await startApp();
      log(`           the window answers: ${await waitFor('the window answers', () => startRecorder(), { timeoutMs: 420_000, everyMs: 500, quiet: true }) ? since() : 'NOT AT ALL'}`);
      await desktopShot(path.join(out, 'window-answers.png'));
      const left = new Map([...typed].map(([pty, line]) => [pty, line]));
      await waitFor('every pane has a prompt', async () => {
        for (const [pty, line] of left) {
          const screen = (await cli(['read-screen', '--to', pty, '--tail', '6'])).out.replace(/\s*\n/g, '').trim();
          if (/PS [A-Z]:.*>$/.test(screen)) { left.delete(pty); log(`           usable after ${since()}: ${line.slice(0, 40)} | ${screen.slice(-60)}`); }
        }
        return left.size === 0;
      }, { timeoutMs: 420_000, everyMs: 2000 });
    } else {
      await startRecorder();
      await settle(20);
      await shellsAnswer('beside', 30_000);
      await waitFor('another daemon runs', async () => withRole(await processes(), 'daemon').some((p) => p.pid !== before.daemon.pid), { timeoutMs: 300_000, everyMs: 2000 });
      await settle(30);
    }
    lifetimes(t0);
    await windowShot(path.join(out, 'beside-silent-window.png'));
    await desktopShot(path.join(out, 'beside-silent-desktop.png'));
    await drives.silence(false);
    if (!restart) await shellsAnswer('back', 180_000);
    await settle(45);
    over = true;
    await watching;
  }, { filmEverySeconds: 10 });
  story(dir, t0);
  tracedCalls(t0, { slow: true });
  saveTraces(out);
  const after = await read('after');
  for (const which of ['main', 'daemon']) for (const line of logTail(which, 600).filter((l) => /health ping|hang|respawn|reconnect|recover|does not answer|could not start/i.test(l)).slice(-40)) log(`  ${which} log  ${line.slice(0, 260)}`);
  const longest = await evaluate('Math.max(0, ...window.__check.app.map((r) => r.ms ?? Date.now() - r.t))').catch(() => null);
  expect('the app answered all the time', longest !== null && longest < 1000, `slowest ${longest} ms`);
  if (!restart) expect('the daemon is the same one', after.daemon?.pid === before.daemon.pid, `${before.daemon.pid} before, ${after.daemon?.pid} after`);
  // At five the app replaces the daemon, and the programs in every pane end.
  const failed = Math.max(0, ...logTail('main', 5000).map((l) => Number(/health ping failed \((\d+)\//.exec(l)?.[1] ?? 0)));
  if (build === 'waits') expect('the app let the daemon wait for the drive', failed >= 5 && logTail('main', 5000).some((l) => l.includes('not respawning it while that lasts')), `${failed} health pings failed in a row`);
  else expect('no more than one health ping of the app failed in a row', failed <= 1, `${failed} in a row`);
  compare(before, after, { survive: !restart });
  drives.close();
}

/** Every way the app and its daemon look at a network drive while a person works on it, by what the person does. */
async function driveLooks(build) {
  const drives = await networkDrives();
  const looks = {};
  const step = async (label, seconds, act) => {
    log(`----- ${label}`);
    const from = Date.now();
    await act?.();
    await sleep(seconds * 1000);
    looks[label] = tracedCalls(from);
    fs.writeFileSync(path.join(out, 'looks.json'), JSON.stringify(looks, null, 2));
  };
  const click = async (selector) => { if (await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e?.click(); return !!e; })()`).catch(() => false) !== true) log(`           nothing to click: ${selector}`); };
  await setUp(build, [WHO]);
  const [first] = typed.keys();
  await settle(20);
  await step('a pane goes to a repository on a network drive', 30, () => type(first, `${drives.mapHealthy}; cd Y:\\repo`));
  await step('nobody touches it', 75);
  await step('git switch in the pane', 20, () => type(first, 'git switch -q -c next'));
  await step('the pane goes to a folder in it', 20, () => type(first, 'md sub; cd sub'));
  await step('it goes to a folder on C: that is a link to one on a network drive', 20, () => type(first, `${drives.mapSilent}; cd ${psQuote(drives.link)}`));
  await step('it goes back', 20, () => type(first, 'cd Y:\\repo'));
  let agent = null;
  await step('a pane is split off it, and an agent runs there', 40, async () => { agent = await openPane('claude'); });
  for (const page of ['fleet', 'schedules', 'remote', 'git', 'plugins', 'home']) await step(`the page "${page}" is opened`, page === 'git' ? 25 : 10, () => click(`[data-sidebar-nav="${page}"]`));
  await step('another workspace, and back', 20, async () => {
    const mine = (await cliJson(['list-workspaces']))?.[0]?.id;
    await cli(['new-workspace', '--name', 'second']);
    await sleep(8000);
    if (mine) await cli(['focus-workspace', mine]);
  });
  await step('the app is ended and started again', 45, async () => { await endApp(); await startApp(); await wmuxReady('the app and its daemon answer again'); });
  await step('the pane of the agent is closed', 15, async () => {
    const surfaces = await cliJson(['list-surfaces']);
    const id = (Array.isArray(surfaces) ? surfaces : []).find((x) => x.ptyId === agent)?.id;
    await cli(['close-surface', String(id)]);
  });
  await step('everything is shut down and started again', 60, async () => { await endApp(); await cliByInstalledExe(['daemon', 'stop']); await noDaemon(); await startApp(); await wmuxReady('the app and its daemon answer again'); });
  saveTraces(out);
  await read('after');
  drives.close();
}

/** No pane at all: single calls at a silent drive, and what a watch sees on one that answers. */
async function driveCalls(build) {
  const drives = await networkDrives();
  await prepare();
  await runSetup(build);
  await endApp();
  for (const line of [drives.mapSilent, drives.mapHealthy]) {
    const r = await run('net', line.split(' ').slice(1));
    log(`           ${line}: ${(r.out + r.err).trim()}`);
  }
  if (!await drives.throughProxy()) throw new Error('drive Z: does not go through the proxy');
  await watchOnDrive(drives);
  await callsOnSilentDrive(drives);
  drives.close();
}

async function uninstalled(build, panes, { helper = true } = {}) {
  await setUp(build, panes);
  if (!helper) await takeHelperOut();
  await settle();
  const before = await read('before-uninstall');
  checkInstalled(before, build);
  if (build !== '4.20.0' && helperSha) checkRehearsalDaemon(before);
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
  hookReport(dir);
  const left = after.processes.filter((p) => p.role && p.role !== 'notepad');
  expect('no wmux process is left', left.length === 0, left.map((p) => `${p.role}#${p.pid} ${p.exe}`).join('; '));
  expect('daemon-runtime is gone', !fs.existsSync(STAGES), after.install.stages.map((c) => c.dir).join('; '));
  expect('no wmux.exe is left on disk', ![...after.install.apps, ...after.install.stages].some((c) => c.wmuxExe) && !fs.existsSync(path.join(ROOT, 'wmux.exe')), [...after.install.apps, ...after.install.stages].filter((c) => c.wmuxExe).map((c) => c.dir).join('; '));
  // The agents' hook scripts stay with the user's data, and the two copies of the helper beside them.
  const inHooks = (h) => path.dirname(h.file).toLowerCase() === path.join(WMUX_HOME, 'hooks').toLowerCase();
  expect('no wmux-native.exe is left on disk outside .wmux\\hooks', after.install.helperCopies.every(inHooks), after.install.helperCopies.map((h) => h.file).join('; '));
  expect('no wmux entry is left in an agent config', !after.agentCommands.some((c) => c.wmux), after.agentCommands.filter((c) => c.wmux).map((c) => `${c.file} ${c.where}`).join('; '));
  expect('the uninstall entry, autostart, PATH and shortcuts are gone', !after.install.registry && !after.install.autostart.length && !after.install.userPath.length && !after.install.shortcuts.length, JSON.stringify([after.install.autostart, after.install.userPath, after.install.shortcuts]));
  lifetimes(t0);
  for (const name of PROGRAMS.filter((n) => n !== 'hidden' && before.standIns.some((b) => b.name === n))) expect(`${name}: ended with its pane`, !after.standIns.some((b) => b.name === name && b.alive));
  notepad(before, after);
  hooks(before, after);
  listLeftovers();
  await stopByHand(after);
}

/** What the uninstall hook says it did, and how long it ran. */
function hookReport(dir) {
  const lines = logTail('main', 400);
  const from = lines.findLastIndex((l) => /\[logSink\] started/.test(l));
  for (const l of lines.slice(from)) if (/\[Squirrel\]|cliShim|shortcutHygiene|RangeError/.test(l)) log(`  hook log  ${l}`);
  const done = lines.slice(from).map((l) => /uninstall hook done at (\d+) ms/.exec(l)?.[1]).find(Boolean);
  const rows = jsonLines(path.join(dir, 'timeline.jsonl')).filter((r) => roleOf({ name: r.name, cmd: r.cmd ?? '', exe: r.exe ?? '' }) === 'installer-hook');
  const end = rows.find((r) => r.ev === 'exit');
  expect('the hook finished within Squirrel\'s 10 s', !!done && Number(done) < 10_000, `${done ?? 'no last line'} ms by its own log; gone ${end ? ((end.t - end.created) / 1000).toFixed(1) : '?'} s after its start`);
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
  lifetimes(t0);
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
  for (const build of Object.keys(DIGESTS)) if (fs.existsSync(path.join(installers, build))) await checkInstaller(build);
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
