#!/usr/bin/env node
// Throwaway, never merged: changelog entries of 4.21.0, tried in the packaged app on Windows.
//   node scripts/throwaway-changelog.mjs <packaged executable>
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { sandboxBase, sandboxEnv, sandboxShellProfiles, seededClaudeJson, normalizeProcessRows } from './lib/e2e-first-run-lib.mjs';
import { packagedCliBundle, scrubEnv } from './lib/control-wmux-lib.mjs';

const WIN = process.platform === 'win32';
const app = path.resolve(process.argv[2]);
const suffix = `-sr${process.pid % 1000}`;
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(sandboxBase(), 'wrr-')));
const run = path.join(process.cwd(), process.env.EVIDENCE ?? 'evidence'); fs.mkdirSync(run, { recursive: true });
const bin = path.join(home, 'bin'); const starts = path.join(run, 'starts.jsonl');
const cli = packagedCliBundle(app); const bridge = path.join(path.dirname(cli), 'wmux-bridge.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const say = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
const problems = []; const check = (ok, what) => { say(ok ? 'PASS' : 'FAIL', what); if (!ok) problems.push(what); };

// ---- the stand-in
fs.mkdirSync(path.join(home, 'agent'), { recursive: true }); fs.mkdirSync(bin);
const agent = path.join(home, 'agent', 'claude.mjs');
fs.writeFileSync(agent, `import fs from 'node:fs'; import path from 'node:path'; import { randomUUID } from 'node:crypto'; import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }
if (args.includes('-p') || args.includes('--print') || args.includes('--output-format')) process.exit(0);
let id, mode = 'default', source = 'startup'; const prompt = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--resume') { id = args[++i]; source = 'resume'; }
  else if (args[i] === '--dangerously-skip-permissions') mode = 'bypassPermissions';
  else if (args[i] === '--permission-mode') mode = args[++i];
  else prompt.push(args[i]);
}
id ??= randomUUID(); const cwd = process.cwd();
const dir = path.join(${JSON.stringify(home)}, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-')); fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, id + '.jsonl');
fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ at: new Date().toISOString(), args, id, mode, source, prompt, cwd, pty: process.env.WMUX_PTY_ID, pid: process.pid }) + '\\n');
const line = (role, text) => fs.appendFileSync(file, JSON.stringify({ type: role, uuid: randomUUID(), sessionId: id, cwd, permissionMode: mode, timestamp: new Date().toISOString(), message: { role, content: [{ type: 'text', text }] } }) + '\\n');
const hook = (name, more = {}) => { const r = spawnSync(process.execPath, [${JSON.stringify(bridge)}, name], { input: JSON.stringify({ session_id: id, transcript_path: file, hook_event_name: name, cwd, permission_mode: mode, source, prompt: prompt.join(' ') || 'tidy the notes', ...more }), env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli' }, windowsHide: true, timeout: 10000 }); if (r.status !== 0) console.log('hook ' + name + ' exit ' + r.status); };
console.log('stand-in got: ' + JSON.stringify(args));
line('user', prompt.join(' ') || 'Tidy the notes'); hook('SessionStart'); hook('UserPromptSubmit');
if (prompt[0] === 'work') console.log('conversation ' + id + ', mode ' + mode + ', in the middle of a turn');
else if (prompt[0] === 'ask') {
  const question = { question: 'Which color should the button be?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Green', description: 'calm' }] };
  process.stdin.setRawMode(true); process.stdin.on('data', (d) => { console.log('GOT ' + [...d].join(' ')); if (d[0] === 113) process.exit(); });
  console.log(['\\u2500'.repeat(70), ' \\u2610 Color', '', 'Which color should the button be?', '', '\\u276f 1. Red', '     warm', '  2. Green', '     calm', '  3. Type something.', '\\u2500'.repeat(70), '  4. Chat about this', '', 'Enter to select \\u00b7 \\u2191/\\u2193 to navigate \\u00b7 Esc to cancel'].join('\\n'));
  hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'toolu_ask1', tool_input: { questions: [question] } });
} else if (prompt[0] === 'limit') { await new Promise((r) => setTimeout(r, 1500)); hook('StopFailure', { error: 'rate_limit', last_assistant_message: 'Claude AI usage limit reached|' + Math.floor(Date.now() / 1000 + 5400) }); console.log('at its limit'); }\nelse { await new Promise((r) => setTimeout(r, 800)); line('assistant', 'The notes are tidy.'); hook('Stop'); console.log('conversation ' + id + ', mode ' + mode + ', done'); }
setInterval(() => undefined, 1000);
`);
if (WIN) {
  fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${agent}" %*\r\n`);
  fs.writeFileSync(path.join(bin, 'claude.js'), `import(${JSON.stringify(`file:///${agent.replace(/\\/g, '/')}`)});\n`);
} else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${agent}" "$@"\n`, { mode: 0o755 });
delete process.env.WMUX_TERMINAL_CORE_MODULE; // the app runs its own core
const env = sandboxEnv(process.env, { home, fakeBin: bin });
env.CONTROL_WMUX_DIR = path.join(run, 'ctl');
if (WIN) for (const d of [env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(seededClaudeJson(home)));
for (const f of sandboxShellProfiles(bin)) fs.writeFileSync(path.join(home, f.name), f.content);
if (!WIN) for (const f of ['.zshrc', '.bash_profile']) fs.writeFileSync(path.join(home, f), `export PATH="${bin}:$PATH"\n`);
const envFile = path.join(run, 'app-env.json'); fs.writeFileSync(envFile, JSON.stringify({ WMUX_NO_PATH_REFRESH: '1', WMUX_NO_DIALOG: '1', ...(process.env.OWN_PROMPT ? { PROMPT: process.env.OWN_PROMPT } : {}) }));
const dirs = Object.fromEntries(['bypass', 'second', 'stashed', 'unmarked'].map((n) => { const d = path.join(home, 'work', n); fs.mkdirSync(d, { recursive: true }); return [n, d]; }));

const control = (...args) => { const r = spawnSync(process.execPath, ['scripts/control-wmux.mjs', ...args], { env, encoding: 'utf8', timeout: 180_000 }); try { return JSON.parse(r.stdout); } catch { return { ok: false, error: (r.stderr || r.stdout || 'no answer').slice(-800) }; } };
const launch = () => { const r = control('launch', '--app', app, '--suffix', suffix, '--env-file', envFile, '--user-data-dir', path.join(home, 'eud'), '--timeout', '120000'); if (!r.ok) throw new Error(`launch: ${r.error}`); return r; };
const wmux = (...args) => { const r = spawnSync(process.execPath, [cli, ...args], { env: scrubEnv(env, suffix), encoding: 'utf8', timeout: 30_000 }); return (r.stdout || r.stderr || '').trimEnd(); };
const daemonPid = () => Number(fs.readFileSync(path.join(home, `.wmux${suffix}`, 'daemon.pid'), 'utf8').trim());
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readStarts = () => (fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const processes = () => { try { return WIN ? normalizeProcessRows(JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress'], { maxBuffer: 1 << 28, encoding: 'utf8' })), 'win32') : normalizeProcessRows(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,lstart=,args='], { maxBuffer: 1 << 28, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }), process.platform); } catch (e) { return []; } };

let browser, page, cdp;
async function connect(port) {
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  for (let i = 0; i < 120 && !page; i++) { for (const p of browser.contexts().flatMap((c) => c.pages())) if (await p.evaluate(() => !!document.querySelector('[data-sidebar-row]')).catch(() => false)) page = p; if (!page) await wait(500); }
  if (!page) throw new Error('no main window'); page.setDefaultTimeout(10_000); cdp = await page.context().newCDPSession(page);
}
const shot = async (n) => { const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(run, `${n}.png`), Buffer.from(data, 'base64')); };
const dismiss = async () => { for (const sel of ['[data-testid=first-run-wizard-skip]', '[data-hooks-later]', '[data-testid=onboarding-skip]', '[data-testid=keyboard-cheat-sheet-close]']) { const l = page.locator(sel); if (await l.count()) { await l.first().click().catch(() => undefined); await wait(500); } } };
const panes = () => page.evaluate(() => [...document.querySelectorAll('[data-pane-root]')].filter((e) => e.offsetParent).map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }).sort((a, c) => a.x - c.x));
const row = (name) => page.locator('[data-sidebar-row]').filter({ hasText: name }).first();
const mod = WIN ? 'Control' : 'Meta';
const rename = async (i, name) => { await page.locator('[data-sidebar-row]').nth(i).click({ button: 'right' }); await page.getByText('Rename workspace', { exact: true }).click(); await wait(300); await page.keyboard.press(`${mod}+a`); await page.keyboard.type(`${name}\n`); await wait(500); };
const typeIn = async (i, text) => { const p = (await panes())[i]; await page.mouse.click(p.x + p.w / 2, p.y + p.h / 2); await wait(400); await page.keyboard.type(`${text}\n`, { delay: 8 }); };
/** Start a stand-in and wait until its own log says it runs. */
async function start(i, dir, line, cmd = false) {
  const before = readStarts().length; await typeIn(i, cmd && WIN ? `cd /d "${dir}"` : `cd "${dir}"`); await wait(1200); await typeIn(i, line);
  for (let n = 0; n < 80 && readStarts().length === before; n++) await wait(250);
  await wait(3500); const got = readStarts()[before]; if (!got) { await shot(`stuck-${path.basename(dir)}`); throw new Error(`the stand-in did not start in ${dir}`); } say('started', line, '->', got.id, got.mode, got.pty); return got;
}
async function shell(pick) {
  await page.keyboard.press(`${mod}+Comma`); await wait(1200); const select = page.getByLabel('Default shell', { exact: true });
  if (!await select.count() && !await page.getByText('Terminal', { exact: true }).count()) { say('the shortcut did not open Settings; by the menu'); await page.locator('[data-rail-more]').first().click(); await wait(400); await page.getByText('Settings', { exact: true }).first().click(); await wait(1200); }
  if (!await select.count()) { await page.getByText('Terminal', { exact: true }).first().click(); await wait(800); }
  await select.first().waitFor(); for (let n = 0; n < 40 && await select.first().locator('option').count() < 2; n++) await wait(250);
  const options = await select.first().locator('option').evaluateAll((os_) => os_.map((o) => [o.value, o.label])); const was = await select.first().inputValue();
  const value = pick(options, was); if (!value) throw new Error(`no such shell: ${JSON.stringify(options)}`); await select.first().selectOption(value); await wait(400);
  await page.locator('[data-sidebar-nav="home"]').first().click(); await wait(800); return { was, value, options };
}


const all = () => JSON.parse(wmux('list-panes', '--json')).panes; const idOf = (q) => q.surfacePtyIds[0]; const seen = new Set();
const screen = (id, n = 24) => wmux('read-screen', '--to', id, '--tail', String(n));
const until = async (f, ms = 15_000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await f(); if (v) return v; await wait(300); } return null; };
const press = async (key) => { await page.keyboard.press(key); await wait(250); };
/** A new workspace with one pane of this shell, focused. */
async function open(exe) {
  await shell((o) => o.find(([v]) => exe.test(v))?.[0]); all().forEach((q) => seen.add(idOf(q)));
  await page.keyboard.press(`${mod}+n`); const fresh = () => all().map(idOf).find((x) => !seen.has(x));
  let id = await until(fresh, 8000); if (!id) { await page.getByRole('button', { name: 'New workspace' }).first().click(); id = await until(fresh); }
  if (!id) throw new Error('no new pane'); await wait(4500); await dismiss(); await focus(0); return id;
}
const focus = async (i) => { const p = (await panes())[i]; await page.mouse.click(p.x + p.w / 2, p.y + p.h - 40); await wait(300); };
const line = async (text) => { await page.keyboard.type(text, { delay: 10 }); await wait(200); await press('Enter'); };
const slash = (p) => p.replace(/\\/g, '/');
async function split() { all().forEach((q) => seen.add(idOf(q))); await page.locator('[data-pane-action="split-right"]:visible').first().click(); const id = await until(() => all().map(idOf).find((x) => !seen.has(x))); if (!id) throw new Error('no split'); await wait(4500); return id; }
let mainPid = 0; let cdpPort = 0; let marks = 0;
/** The shell runs a line: a program writes a file, so an echo on the screen proves nothing by itself. */
const mark = path.join(home, 'mark.mjs'); fs.writeFileSync(mark, "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], 'ok');\n");
const answers = async (ms = 8000) => { const f = path.join(home, `mark-${++marks}`); await line(`node "${slash(mark)}" "${slash(f)}"`); return !!await until(() => fs.existsSync(f), ms); };
const SHELLS5 = () => SHELLS.filter(([l]) => l !== 'cmd'); // cmd: the known folder fault, seen once
const SHELLS = [['cmd', /[\\/]cmd\.exe$/i], ['PowerShell 5.1', /[\\/]powershell\.exe$/i], ['PowerShell 7', /[\\/]pwsh\.exe$/i], ['Git Bash', /bash\.exe$/i]];
const PS7 = SHELLS[2][1];
const rows = {};

// ---- 7: closing one of two panes ends only its programs
const tree = path.join(home, 'tree.mjs');
fs.writeFileSync(tree, "import { spawn } from 'node:child_process'; import fs from 'node:fs'; const [, me, file, kid] = process.argv; fs.appendFileSync(file, process.pid + '\\n'); if (!kid) spawn(process.execPath, [me, file, 'kid'], { stdio: 'inherit' }); console.log(kid ? 'KID UP' : 'PROGRAM UP'); setInterval(() => undefined, 1000);\n");
rows['7'] = async () => {
  const pidsIn = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map(Number) : []);
  await open(PS7); const keepFile = path.join(home, 'keep.txt'); await line(`node "${slash(tree)}" "${slash(keepFile)}"`); await until(() => pidsIn(keepFile).length === 2);
  check(pidsIn(keepFile).length === 2, '7: the pane that stays has a program and its child');
  // Unrelated programs start all the time; each one runs for five minutes unless somebody ends it.
  const others = []; const ended = []; let closing = false;
  const churn = setInterval(() => { const p = spawn('ping.exe', ['-n', '300', '127.0.0.1'], { stdio: 'ignore', windowsHide: true }); const at = closing; p.on('exit', (code) => { if (!p.ours) ended.push([p.pid, code, at]); }); others.push(p); if (others.length > 60) { const old = others.shift(); old.ours = true; old.kill(); } }, 80);
  try {
    for (let n = 1; n <= 6; n++) {
      await focus(0); const id = await split(); const file = path.join(home, `gone-${n}.txt`); await focus(1); await line(`node "${slash(tree)}" "${slash(file)}"`); await until(() => pidsIn(file).length === 2);
      const pids = pidsIn(file); check(pids.length === 2 && pids.every(alive), `7: round ${n}: the pane to close has a program and its child`); if (n === 1) await shot('7 - two panes');
      const tab = page.locator('[data-pane-root]:visible').filter({ has: page.locator('[data-surface-tab-close]') }).last().locator('[data-surface-tab-close]').first();
      await tab.hover({ force: true }).catch(() => undefined); closing = true; await tab.click({ force: true }); await page.locator('[data-close-tab-confirm]').click(); const t = Date.now();
      const gone = await until(() => pids.every((p) => !alive(p)), 15_000); check(!!gone, `7: round ${n}: its program and the child end (${Date.now() - t} ms)`); await wait(1500); closing = false;
      check(!all().map(idOf).includes(id), `7: round ${n}: the pane is gone`); check(pidsIn(keepFile).every(alive), `7: round ${n}: the other pane's program and child go on`);
    }
    await shot('7 - after six closes'); await focus(0); await press('Control+c'); await wait(1500); check(await answers(), '7: the shell of the pane that stayed takes a line');
    say('unrelated programs running at the end', others.length); check(ended.length === 0, `7: no unrelated program was ended (${JSON.stringify(ended)})`); check(alive(mainPid) && alive(daemonPid()), '7: app and background process are the same');
  } finally { clearInterval(churn); for (const p of others) { p.ours = true; p.kill(); } }
};

// ---- 19: files dropped into a pane, by the browser's own drag events with real paths
const got = path.join(home, 'got.mjs'); fs.writeFileSync(got, "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3).map((p) => [p, fs.existsSync(p)])));\n");
const dropDir = path.join(home, 'drop here'); fs.mkdirSync(dropDir, { recursive: true });
const NAMES = ['plain.txt', 'two words.txt', 'report(final).pdf', 'a & b.txt', 'a;b,c=d.txt', "it's.txt", 'it\u2019s \u201Cso\u201D.txt', '\uD55C\uAE00 \uD30C\uC77C.png', 'Gr\u00FC\u00DFe.txt', '100% sure.txt', '%PATH%.txt', '$HOME.txt', '$(whoami).txt', 'back`tick.txt', 'caret^up.txt', 'bang!!.txt', '[x]{y}.txt', '#tag @at ~t.txt', '-dash.txt'];
for (const n of NAMES) fs.writeFileSync(path.join(dropDir, n), 'x'); fs.mkdirSync(path.join(dropDir, 'a folder'));
async function drop(i, files) {
  const p = (await panes())[i]; const at = { x: p.x + p.w / 2, y: p.y + p.h / 2, modifiers: 0, data: { items: [], files, dragOperationsMask: 1 } };
  for (const type of ['dragEnter', 'dragOver', 'dragOver', 'drop']) { await cdp.send('Input.dispatchDragEvent', { type, ...at }); await wait(60); }
}
const toasts = () => page.evaluate(() => [...document.querySelectorAll('[role=status],[role=alert],[data-toast]')].map((e) => e.textContent).join(' | '));
rows['19'] = async () => {
  for (const [label, exe] of SHELLS) {
    const id = await open(exe); const wrong = []; let n = 0; const target = (names) => names.map((x) => path.join(dropDir, x));
    for (const names of [...NAMES, 'a folder'].map((x) => [x]).concat([['plain.txt', 'a & b.txt', "it's.txt", '\uD55C\uAE00 \uD30C\uC77C.png']])) {
      const out = path.join(home, `got-${label.replace(/\W/g, '')}-${++n}.json`); const refused = label === 'cmd' && names.includes('%PATH%.txt');
      await page.keyboard.type(`node "${slash(got)}" "${slash(out)}" `, { delay: 4 }); await wait(250); await drop(0, target(names)); await wait(700);
      const said = refused ? await toasts() : ''; if (names.length > 1 || refused) await shot(`19 - ${label} - ${refused ? 'a name cmd cannot take' : 'four at once'}`);
      await press('Enter'); await until(() => fs.existsSync(out), 10_000); await wait(150);
      const have = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null; const want = refused ? [] : target(names).map((p) => [p, true]);
      if (JSON.stringify(have) !== JSON.stringify(want)) { wrong.push([names, have]); if (!have) await press('Control+c'); }
      if (refused) check(said.includes('%PATH%.txt'), `19: ${label}: the name it cannot take is named in a message (${said.slice(0, 160)})`);
    }
    check(wrong.length === 0, `19: ${label}: ${n} drops each arrive as the path itself (${wrong.length} wrong: ${JSON.stringify(wrong)})`); await shot(`19 - ${label} - end`); console.log(screen(id, 30));
  }
};

// ---- 5: the branch in the pane
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.name=Someone', '-c', 'user.email=someone@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', env }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
function repo(name, branch, ...more) { const d = path.join(home, 'work', name); fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', branch, ...more); fs.writeFileSync(path.join(d, 'a.txt'), 'a\n'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'first'); return d; }
const badges = () => page.evaluate(() => [...document.querySelectorAll('[data-git-signal-line] [title]')].map((e) => e.getAttribute('title')).filter((x) => /branch/i.test(x)));
const shows = (b, ms = 12_000) => until(async () => (await badges()).some((x) => x.includes(b)), ms);
rows['5'] = async () => {
  say('git', git(home, '--version')); repo('shared', 'on-the-share');
  const made = spawnSync('powershell.exe', ['-NoProfile', '-Command', `New-SmbShare -Name wmuxshare -Path '${path.join(home, 'work')}' -FullAccess ([Security.Principal.WindowsIdentity]::GetCurrent().Name) | Out-Null; net use W: \\\\localhost\\wmuxshare; Test-Path \\\\localhost\\wmuxshare\\shared\\.git\\HEAD`], { encoding: 'utf8' }); say('share', made.stdout.trim(), made.stderr.trim());
  for (const [label, exe] of SHELLS5()) {
    const k = label.replace(/\W/g, '').toLowerCase(); const plain = repo(`plain-${k}`, `first-${k}`); const table = repo(`table-${k}`, `table-${k}`, '--ref-format=reftable'); const cd = (d) => (label === 'cmd' ? `cd /d "${d}"` : `cd "${label === 'Git Bash' ? slash(d) : d}"`);
    await open(exe); await line(cd(plain)); check(!!await shows(`first-${k}`), `5: ${label}: the branch after cd`);
    await line(`git switch -c next-${k}`); check(!!await shows(`next-${k}`), `5: ${label}: the new branch after git switch`); check(!(await badges()).some((b) => b.includes(`first-${k}`)), `5: ${label}: and the old one is gone`);
    await line(cd(table)); check(!!await shows(`table-${k}`), `5: ${label}: a reftable repository's branch (${JSON.stringify(await badges())})`);
    await line(`git switch -c moved-${k}`); const sw = Date.now(); check(!!await shows(`moved-${k}`, 45_000), `5: ${label}: and after git switch there, ${Date.now() - sw} ms (${JSON.stringify(await badges())})`); check(!(await badges()).some((b) => b.includes('.invalid')), `5: ${label}: ".invalid" is nowhere`); await shot(`5 - ${label} - reftable`);
    if (label !== 'cmd') {
      await line(label === 'Git Bash' ? 'cd //localhost/wmuxshare/shared' : 'cd \\\\localhost\\wmuxshare\\shared'); await wait(9000); say(label, 'in the share, coming from a repository', JSON.stringify(await badges())); await wait(31_000); say(label, 'after 40 s', JSON.stringify(await badges())); await shot(`5 - ${label} - share after 40 s`); await line(cd(home)); await until(async () => !(await badges()).some((x) => x.includes(`moved-${k}`)), 30_000); await line(label === 'Git Bash' ? 'cd //localhost/wmuxshare/shared' : 'cd \\\\localhost\\wmuxshare\\shared'); await wait(9000); const b = await badges(); check(!b.some((x) => x.includes('on-the-share') || x.includes(`moved-${k}`)), `5: ${label}: coming from a folder without one, a repository at \\\\localhost\\share shows no branch (${JSON.stringify(b)})`); await shot(`5 - ${label} - share`);
      check(await answers(), `5: ${label}: the shell there goes on`);
    }
    await line(label === 'cmd' ? 'cd /d W:\\shared' : label === 'Git Bash' ? 'cd /w/shared' : 'cd W:\\shared'); check(!!await shows('on-the-share'), `5: ${label}: by its drive letter the same repository does show it (${JSON.stringify(await badges())})`); await line(cd(home)); await until(async () => !(await badges()).some((x) => x.includes('on-the-share')));
  }
};

// ---- 5b: a pane that runs without the background process: the branch from the watcher, no git at each prompt
const LOCAL = process.env.ONLY === '5b'; const gitLog = path.join(home, 'git-by-shell.log');
function withoutDaemon() {
  const res = path.join(path.dirname(app), 'resources'); for (const d of ['daemon-bundle', 'daemon']) if (fs.existsSync(path.join(res, d))) { fs.renameSync(path.join(res, d), path.join(res, `${d}.away`)); say('moved away', d); }
  const real = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0]; say('git', real);
  fs.writeFileSync(path.join(bin, 'git.cmd'), `@echo off\r\necho cmd %*>>"${gitLog}"\r\n"${real}" %*\r\n`); fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "sh $*" >> '${slash(gitLog)}'\nexec '${slash(real)}' "$@"\n`);
}
rows['5b'] = async () => {
  const asked = () => (fs.existsSync(gitLog) ? fs.readFileSync(gitLog, 'utf8').trim().split('\n').filter(Boolean) : []);
  for (const [label, exe] of [SHELLS[1], SHELLS[2], SHELLS[3]]) {
    const k = label.replace(/\W/g, '').toLowerCase(); const d = repo(`local-${k}`, `first-${k}`); await open(exe); await line(`cd "${label === 'Git Bash' ? slash(d) : d}"`); check(!!await shows(`first-${k}`), `5b: ${label}: the branch after cd (${JSON.stringify(await badges())})`);
    const n = asked().length; for (let i = 0; i < 5; i++) { await press('Enter'); await wait(400); } await wait(1500); check(asked().length === n, `5b: ${label}: five prompts run no git (${JSON.stringify(asked().slice(n))})`);
    await line(`git switch -c next-${k}`); check(!!await shows(`next-${k}`), `5b: ${label}: after git switch (${JSON.stringify(await badges())})`); check(asked().length === n + 1, `5b: ${label}: the one git typed is seen, so the count works (${JSON.stringify(asked().slice(n))})`); await shot(`5b - ${label}`);
  }
  check((() => { try { return !alive(daemonPid()); } catch { return true; } })(), '5b: and no background process was there');
};

// ---- 14: the window reloaded several times fast
rows['14'] = async () => {
  await open(PS7); await split(); await wait(1500); const before = all().map(idOf).sort().join();
  for (const gap of [300, 700, 150, 1200, 400]) { await page.evaluate(() => { setTimeout(() => location.reload(), 0); }).catch(() => undefined); await wait(gap); }
  await wait(8000); await shot('14 - the window after five reloads'); await browser.close().catch(() => undefined); page = undefined; await connect(cdpPort); await wait(1000); await dismiss(); check(all().map(idOf).sort().join() === before, '14: the same panes after five reloads');
  for (let i = 0; i < (await panes()).length; i++) { await focus(i); check(await answers(), `14: pane ${i + 1} takes a line and runs it`); const m = `seen${Date.now() % 100000}`; await line(`echo ${m}`); await wait(1500); const p = all().map(idOf); check(p.some((x) => new RegExp(`^${m}\\s*$`, 'm').test(screen(x, 30))), `14: pane ${i + 1} shows its output`); }
  await shot('14 - after five reloads');
};

// ---- shared by 2, 3 and 4: the Git page of the repository the pane is in
fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = Someone\n\temail = someone@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[protocol "file"]\n\tallow = always\n');
const inRepo = async (d) => { await page.locator('[data-sidebar-nav="home"]').first().click(); await wait(500); await open(PS7); await line(`cd "${d}"`); await wait(3000); };
const gitPage = async () => { await page.locator('[data-sidebar-nav="git"]').first().click(); await page.locator('[data-git-page]').waitFor(); await wait(2500); };
const ship = () => page.evaluate(() => { const e = document.querySelector('[data-git-ship]'); if (!e) return null; const b = e.querySelector('[data-git-ship-primary]'); return { step: e.getAttribute('data-git-ship'), label: b?.textContent, disabled: b?.disabled, reason: [...e.querySelectorAll('[data-git-ship-reason]')].map((x) => x.textContent).join(' ') }; });
const shipReady = (want, ms = 15_000) => until(async () => { const x = await ship(); return x && (!want || x.step === want) ? x : null; }, ms);
const origin = (name) => { const d = path.join(home, 'work', `${name}.git`); fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '--bare', '-b', 'main'); return d; };

// ---- 2: the same numbers everywhere, and git's own beside them
rows['2'] = async () => {
  const sub = repo('sub', 'main'); const d = path.join(home, 'work', 'numbers'); fs.mkdirSync(d); git(d, 'init', '-q', '-b', 'counted'); git(d, 'lfs', 'install', '--local'); git(d, 'lfs', 'track', '*.bin');
  fs.writeFileSync(path.join(d, 'changed.txt'), 'one\ntwo\nthree\n'); fs.writeFileSync(path.join(d, 'deleted.txt'), '1\n2\n3\n4\n'); fs.writeFileSync(path.join(d, 'saved.txt'), 'same\n'); fs.writeFileSync(path.join(d, 'big.bin'), 'x'.repeat(5000)); git(d, 'submodule', '--quiet', 'add', slash(sub), 'sub'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'first');
  fs.writeFileSync(path.join(d, 'changed.txt'), 'one\nTWO\nthree\nfour\n'); fs.rmSync(path.join(d, 'deleted.txt')); fs.writeFileSync(path.join(d, 'new.txt'), 'new\nfile\n'); await wait(1100); fs.writeFileSync(path.join(d, 'saved.txt'), 'same\n'); fs.writeFileSync(path.join(d, 'big.bin'), 'x'.repeat(5000)); fs.writeFileSync(path.join(d, 'sub', 'a.txt'), 'edited inside\n');
  const index = () => createHash('sha256').update(fs.readFileSync(path.join(d, '.git', 'index'))).digest('hex'); const was = index();
  await inRepo(d); await shows('counted');
  const badge = await until(() => page.evaluate(() => { const r = [...document.querySelectorAll('[data-git-signal-line]')].find((e) => e.textContent.includes('counted'))?.querySelector('[data-git-signal]'); return r ? { text: r.textContent, title: r.getAttribute('title') } : null; })); await shot('2 - badge');
  await gitPage(); await page.locator('[data-git-page-tab="worktrees"]').click(); await wait(4000);
  const card = await page.evaluate(() => ({ card: document.querySelector('[data-git-changes]')?.textContent, row: [...document.querySelectorAll('[data-git-worktree-row]')].map((e) => [e.querySelector('.wmux-git-branch')?.textContent, e.querySelector('.wmux-git-stat')?.textContent, e.querySelector('.wmux-git-stat')?.getAttribute('title')]) })); await shot('2 - Git page');
  await wait(8000); const untouched = index() === was;
  // git last: its own status may write the index.
  const own = git(d, 'diff', 'HEAD', '--numstat', '--ignore-submodules=dirty').split('\n'); const status = git(d, 'status', '--porcelain', '--ignore-submodules=dirty').split('\n'); say('git says', JSON.stringify(own), JSON.stringify(status)); say('badge', JSON.stringify(badge), 'page', JSON.stringify(card));
  check(own.length === 2 && status.length === 3, '2: git itself: two files with line changes, three changed paths'); check(!!badge && badge.text.includes('+2') && badge.text.includes('\u22125') && /\b3\b/.test(badge.title), `2: the badge says +2 \u22125 and 3 changed (${JSON.stringify(badge)})`);
  check(!!card.card?.includes('+2') && card.card.includes('\u22125'), `2: the Git page's line says the same (${card.card})`); check(card.row.some((r) => r[0] === 'counted' && /\+2/.test(r[1]) && /\u22125/.test(r[1])), `2: the worktree row too (${JSON.stringify(card.row)})`); check(untouched, '2: the index file was not written');
  await page.locator('[data-sidebar-nav="fleet"]').first().click(); await wait(2500); await shot('2 - Fleet');
};

// ---- 3: Create PR and the default branch
rows['3'] = async () => {
  const unknown = repo('unknown', 'main'); git(unknown, 'remote', 'add', 'origin', slash(origin('unknown-origin'))); git(unknown, 'push', '-q', '-u', 'origin', 'main'); spawnSync('git', ['remote', 'set-head', 'origin', '-d'], { cwd: unknown, env });
  await inRepo(unknown); await gitPage(); let x = await shipReady(); say('unknown default', JSON.stringify(x)); check(x?.step === 'createPr' && !x.disabled, '3: default branch not known: Create PR can be pressed'); await page.locator('[data-git-ship-primary]').click(); x = await until(async () => { const y = await ship(); return y?.reason ? y : null; }); say('pressed', JSON.stringify(x)); check(!!x?.reason, `3: pressed on the default branch it says why not (${x?.reason})`); await shot('3 - unknown, pressed');
  const known = repo('known', 'main'); git(known, 'remote', 'add', 'origin', slash(origin('known-origin'))); git(known, 'push', '-q', '-u', 'origin', 'main'); git(known, 'remote', 'set-head', 'origin', 'main');
  await inRepo(known); await gitPage(); x = await until(async () => { const y = await ship(); return y?.reason ? y : null; }); check(!!x?.disabled && !!x.reason, `3: default branch known: not to be pressed there, with the reason (${JSON.stringify(x)})`); await shot('3 - known');
  // A server that takes the connection and never answers.
  const held = []; const silent = net.createServer((c) => { held.push(c); c.on('error', () => undefined); }); await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  try {
    const mute = repo('mute', 'main'); git(mute, 'remote', 'add', 'origin', slash(origin('mute-origin'))); git(mute, 'push', '-q', '-u', 'origin', 'main'); spawnSync('git', ['remote', 'set-head', 'origin', '-d'], { cwd: mute, env }); git(mute, 'remote', 'set-url', 'origin', `git://127.0.0.1:${silent.address().port}/repo.git`);
    await inRepo(mute); const t = Date.now(); await page.locator('[data-sidebar-nav="git"]').first().click(); x = await shipReady('createPr', 20_000); check(!!x && Date.now() - t < 8000, `3: a server that never answers: the page is there after ${Date.now() - t} ms (${JSON.stringify(x)})`); check(held.length === 0, `3: and nobody was asked before the press (${held.length})`);
    await page.locator('[data-git-ship-primary]').click(); await wait(1200); say('while asking', JSON.stringify(await ship())); check(held.length > 0, '3: the press asks the server'); await shot('3 - asking'); await page.locator('[data-sidebar-nav="home"]').first().click(); await focus(0); check(await answers(), '3: meanwhile the terminal goes on'); await page.locator('[data-sidebar-nav="git"]').first().click(); x = await until(async () => { const y = await ship(); return y && !y.disabled ? y : null; }, 30_000); check(!!x, `3: after the wait the button is back (${JSON.stringify(x)})`); await shot('3 - after the wait');
  } finally { held.forEach((c) => c.destroy()); silent.close(); }
};

// ---- 4: press, type at once
rows['4'] = async () => {
  const d = repo('typed', 'main'); git(d, 'remote', 'add', 'origin', slash(origin('typed-origin'))); git(d, 'push', '-q', '-u', 'origin', 'main'); git(d, 'remote', 'set-head', 'origin', 'main'); git(d, 'switch', '-q', '-c', 'topic'); git(d, 'push', '-q', '-u', 'origin', 'topic'); fs.writeFileSync(path.join(d, 'b.txt'), 'b\n');
  await inRepo(d); await gitPage(); check((await shipReady('commit'))?.disabled === false, '4: Commit is offered'); const text = 'typed right after the press';
  await page.locator('[data-git-ship-primary]').click(); await page.keyboard.type(text); const v = await page.locator('[data-git-ship-text]').inputValue(); check(v === text, `4: Commit: what is typed at once is in the field (${JSON.stringify(v)})`); await shot('4 - commit'); await page.locator('[data-git-ship-submit]').click();
  await until(() => git(d, 'log', '-1', '--format=%s') === text); check(git(d, 'log', '-1', '--format=%s') === text && git(d, 'status', '--porcelain') === '', `4: and it is really committed (${git(d, 'log', '-1', '--format=%s')})`);
  check(!!await shipReady('push'), '4: Push is next'); await page.locator('[data-git-ship-primary]').click(); check(!!await shipReady('createPr', 20_000), '4: then Create PR'); check(git(d, 'rev-parse', 'origin/topic') === git(d, 'rev-parse', 'HEAD'), '4: the push arrived');
  await until(async () => !(await ship()).disabled); await page.locator('[data-git-ship-primary]').click(); await page.keyboard.type('Zq'); const w = await page.locator('[data-git-ship-text]').inputValue(); check(w.includes('Zq'), `4: Create PR: what is typed at once is in the field (${JSON.stringify(w)})`); await shot('4 - Create PR'); await page.keyboard.press('Escape');
};

// ---- 18: hooks to node and back, the statusline over one of the person's own (the CLI alone, in the throwaway home)
rows['18'] = async () => {
  fs.writeFileSync(path.join(bin, 'codex.cmd'), '@echo off\r\necho codex-cli 0.150.0\r\n'); fs.writeFileSync(path.join(bin, 'codex.js'), "console.log('codex-cli 0.150.0');\n"); fs.mkdirSync(path.join(home, '.codex'), { recursive: true }); const toml = path.join(home, '.codex', 'config.toml'); fs.writeFileSync(toml, 'model = "mine"\n');
  const settings = path.join(home, '.claude', 'settings.json'); fs.mkdirSync(path.dirname(settings), { recursive: true }); const own = { type: 'command', command: 'my-own-line --short' }; fs.writeFileSync(settings, JSON.stringify({ statusLine: own, theme: 'dark' }));
  const plain = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(WMUX_|CLAUDE)/.test(k))); const cmd = (...a) => { const r = spawnSync(process.execPath, [cli, ...a], { env: plain, encoding: 'utf8', timeout: 60_000 }); say(a.join(' '), '-> exit', r.status, `\n${(r.stdout + r.stderr).trim().slice(0, 1800)}`); return r.status; };
  const forms = () => { const h = JSON.stringify(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks ?? {}); const c = fs.readFileSync(toml, 'utf8'); const kind = (t) => (/wmux-claude-hook|wmux-native|wmux-codex-hook/.test(t) ? 'native ' : '') + (/\.mjs/.test(t) ? 'node' : ''); return { claude: kind(h).trim(), codex: kind(c).trim() }; };
  cmd('setup-hooks'); const first = forms(); say('after setup-hooks', JSON.stringify(first)); check(first.claude.includes('native') && first.codex.includes('native'), `18: at first both run the native helper (${JSON.stringify(first)})`); say('commands', JSON.stringify([...new Set(JSON.stringify(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks).match(/"command":"(?:[^"\\]|\\.)*"/g))])); console.log(fs.readFileSync(toml, 'utf8').slice(0, 1800));
  cmd('setup-hooks', '--runtime', 'node'); const node = forms(); check(node.claude === 'node' && node.codex === 'node', `18: --runtime node: Claude and Codex on Node (${JSON.stringify(node)})`); console.log(fs.readFileSync(toml, 'utf8').slice(0, 1500));
  cmd('setup-hooks', '--runtime', 'native'); const back = forms(); check(JSON.stringify(back) === JSON.stringify(first), `18: --runtime native: both as at first (${JSON.stringify(back)})`); check(fs.readFileSync(toml, 'utf8').includes('model = "mine"') && JSON.parse(fs.readFileSync(settings, 'utf8')).theme === 'dark', "18: the person's own settings are untouched");
  const lineNow = () => JSON.parse(fs.readFileSync(settings, 'utf8')).statusLine; cmd('setup-statusline'); check(JSON.stringify(lineNow()) === JSON.stringify(own), "18: without --force the person's statusline stays"); cmd('setup-statusline', '--force'); check(/wmux/.test(lineNow()?.command ?? ''), `18: with --force wmux's is there (${lineNow()?.command})`); cmd('setup-statusline'); cmd('setup-statusline', '--remove'); check(JSON.stringify(lineNow()) === JSON.stringify(own), `18: removed, the person's is back (${JSON.stringify(lineNow())})`);
};

// ---- 23: a custom agent reports its state from the command line
rows['23'] = async () => {
  const exe = path.join(bin, 'tern.exe'); fs.copyFileSync(process.execPath, exe); const log = path.join(home, 'tern.log'); const go = path.join(home, 'tern-go');
  const script = path.join(home, 'tern.mjs'); fs.writeFileSync(script, `import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const report = (...a) => { const r = spawnSync(process.argv[2], [process.argv[3], 'agent', 'report', ...a], { encoding: 'utf8', windowsHide: true }); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([a.join(' '), r.status, (r.stdout + r.stderr).trim()]) + '\\n'); return r.status; };
console.log('TERN UP'); for (let i = 0; i < 40 && report('--state', 'working') !== 0; i++) await wait(1000); const upTo = async (n) => { while (!fs.existsSync(${JSON.stringify(go)} + n)) await wait(200); };
await upTo(1); report('--state', 'done'); await upTo(2); report('--state', 'working'); report('--state', 'blocked', '--kind', 'question', '--msg', 'Which one?'); await upTo(3); report('--state', 'working'); await wait(2500); report('--state', 'done'); setInterval(() => undefined, 1000);\n`);
  fs.writeFileSync(path.join(home, `.wmux${suffix}`, 'custom-agents.json'), JSON.stringify({ agents: [{ name: 'Tern', command: 'tern' }] })); await wait(1500);
  const id = await open(PS7); await line(`tern "${slash(script)}" "${slash(process.execPath)}" "${slash(cli)}"`); const reports = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const roster = () => page.evaluate(() => [...document.querySelectorAll('[data-agent-status]')].map((e) => [e.getAttribute('data-agent-status'), e.textContent])); const events = () => page.evaluate(async () => { const r = await window.electronAPI.rpc.invoke('events.poll', { cursor: 0, max: 1024 }); return (r?.result?.events ?? r?.events ?? []).filter((e) => e.type === 'agent.lifecycle'); });
  const ok = await until(() => reports().some((r) => r[1] === 0), 50_000); check(!!ok, `23: "working" is taken (${JSON.stringify(reports().at(-1))}, after ${reports().length} tries)`); await wait(2000); say('sidebar', JSON.stringify(await roster())); check((await roster()).some((r) => r[0] === 'running' && /Tern/.test(r[1])), '23: the sidebar shows Tern running'); await shot('23 - working');
  const before = (await events()).filter((e) => e.source === 'program').length; fs.writeFileSync(`${go}1`, ''); await until(() => reports().some((r) => r[0].includes('done'))); await wait(4000); const ev = (await events()).filter((e) => e.source === 'program'); say('events', JSON.stringify(ev)); say('sidebar', JSON.stringify(await roster()));
  check(ev.length === before + 1 && ev.at(-1).agent === null && ev.at(-1).customAgent === 'Tern', '23: "done" after "working": one agent.lifecycle event, from the program, named Tern'); check(!(await roster()).some((r) => r[0] === 'running' && /Tern/.test(r[1])), '23: and the sidebar no longer shows it running'); await shot('23 - done');
  fs.writeFileSync(`${go}2`, ''); await until(() => reports().some((r) => r[0].includes('blocked'))); await wait(2000); say('sidebar', JSON.stringify(await roster())); check((await roster()).some((r) => r[0] === 'awaiting_input'), '23: "blocked" shows that it waits for the person'); await shot('23 - blocked');
  // The person answers in the pane, then the agent goes on and ends.
  await focus(0); await page.keyboard.type('y'); await press('Enter'); fs.writeFileSync(`${go}3`, ''); await until(() => reports().filter((r) => r[0].includes('done')).length === 2); await wait(4000); say('sidebar', JSON.stringify(await roster())); check((await events()).filter((e) => e.source === 'program').length === before + 2, '23: answered in the pane, the next turn end is one more event'); say('reports', JSON.stringify(reports())); void id;
  // A shell without the agent may not report.
  await open(PS7); await line(`node "${slash(cli)}" agent report --state working`); await wait(3000); const text = screen(all().map(idOf).at(-1), 12); say('from a shell', text); check(/not-tracked-yet|refused|no custom agent/i.test(text), '23: a pane without the agent is refused');
};

// ---- 16 and 17: written by another worker for both systems. No Playwright here: it attaches to
// every page, the tab under test too, and whether the server has a live page there is the question.
const RAW = process.env.ONLY === '16';
async function mainWindow(port) {
  const find = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((x) => x.type === 'page');
  const open_ = async (target) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no connection to the window')); }); let n = 0; const asked = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); const a = asked.get(d.id); if (!a) return; asked.delete(d.id); if (d.error) a.no(new Error(JSON.stringify(d.error))); else a.ok(d.result); };
    const send = (method, params = {}) => new Promise((ok, no) => { asked.set(++n, { ok, no }); ws.send(JSON.stringify({ id: n, method, params })); });
    const evaluate = async (js) => { const x = await send('Runtime.evaluate', { expression: js, awaitPromise: true, returnByValue: true }); if (x.exceptionDetails) throw new Error(x.exceptionDetails.exception?.description ?? x.exceptionDetails.text); return x.result.value; };
    return { send, evaluate, close: () => ws.close() };
  };
  return until(async () => { for (const target of await find()) { const w = await open_(target); if (await w.evaluate("!!document.querySelector('[data-sidebar-row]')").catch(() => false)) return w; w.close(); } return null; }, 60_000);
}
async function browserPart(port) {
  const w = await mainWindow(port); if (!w) throw new Error('no main window');
  const picture = async (name) => { const { data } = await w.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(run, `${name}.png`), Buffer.from(data, 'base64')); };
  const click = (sel) => w.evaluate(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.offsetParent); e?.click(); return !!e; })()`);
  await wait(3000); for (let i = 0; i < 2; i++) { for (const sel of ['[data-testid=first-run-wizard-skip]', '[data-hooks-later]', '[data-testid=onboarding-skip]', '[data-testid=keyboard-cheat-sheet-close]']) if (await click(sel)) await wait(600); await wait(1200); }
  await until(() => all().length > 0); await click('[data-pane-action="split-right"]'); check(!!await until(() => all().length > 1), '16: two terminal panes'); await wait(5000); await picture('16 - before');
  const startInPane = async (text) => {
    const at = await w.evaluate("(() => { const e = [...document.querySelectorAll('[data-pane-root]')].filter((x) => x.offsetParent).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)[0].getBoundingClientRect(); return { x: e.x + e.width / 2, y: e.y + e.height - 40 }; })()");
    for (const type of ['mousePressed', 'mouseReleased']) await w.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 }); await wait(400);
    await w.send('Input.insertText', { text }); await wait(300); for (const type of ['rawKeyDown', 'char', 'keyUp']) await w.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'char' ? { text: '\r' } : {}) });
  };
  const dir = path.join(run, 'browser'); fs.mkdirSync(dir, { recursive: true });
  const { browserRows } = await import(pathToFileURL(path.resolve('scripts/ci/changelog/browser-rows.mjs')).href);
  await browserRows({ evaluate: w.evaluate, send: w.send, startInPane, shot: picture, check: (ok, what, detail) => check(ok, detail === undefined ? what : `${what} (${typeof detail === 'string' ? detail : JSON.stringify(detail)})`), log: (text) => say(text), dir, resources: path.join(path.dirname(app), 'resources') });
  w.close();
}

let failed;
try {
  say('platform', process.platform, os.release(), 'app', app, 'home', home);
  if (LOCAL) withoutDaemon(); const l = launch(); mainPid = l.pid; cdpPort = l.cdpPort; const up = LOCAL || await until(() => { try { return alive(daemonPid()); } catch { return false; } }, 90_000); if (!up) throw new Error('no background process after 90 s'); say('app', l.pid, 'daemon', LOCAL ? 'none' : daemonPid()); if (RAW) await browserPart(l.cdpPort); else { await connect(l.cdpPort); await wait(3000); await dismiss(); await wait(1500); await dismiss(); }
  for (const [name, run_] of Object.entries(rows).filter(([n]) => !process.env.ONLY || process.env.ONLY.split(',').includes(n))) {
    say(`---------------- ${name}`);
    try { await run_(); } catch (err) { check(false, `${name} broke off: ${err.stack ?? err}`); if (page) await shot(`error - ${name}`).catch(() => undefined); }
    try { if (page && await page.locator('[data-settings-tab]').count()) await page.locator('[data-sidebar-nav="home"]').first().click(); } catch { /* the next part says */ }
  }
} catch (err) { failed = err; say('ERROR', err.stack ?? err); if (page) await shot('error').catch(() => undefined); }
finally {
  await browser?.close().catch(() => undefined); say('stop', control('stop', '--purge').steps);
  for (const x of readStarts()) if (alive(x.pid)) { try { process.kill(x.pid, 'SIGKILL'); } catch { /* gone */ } }
  const logs = path.join(home, `.wmux${suffix}`); for (const f of fs.existsSync(logs) ? fs.readdirSync(logs) : []) if (/\.log$/.test(f)) fs.copyFileSync(path.join(logs, f), path.join(run, f));
}
say(failed || problems.length ? `FAILED: ${failed?.message ?? problems.join(' | ')}` : 'ALL PASSED'); process.exit(failed || problems.length ? 1 : 0);
