#!/usr/bin/env node
// Throwaway, never merged: changelog entries of 4.21.0, tried in the packaged app on Windows.
//   node scripts/throwaway-changelog.mjs <packaged executable>
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
let mainPid = 0; let marks = 0;
/** The shell runs a line: a program writes a file, so an echo on the screen proves nothing by itself. */
const mark = path.join(home, 'mark.mjs'); fs.writeFileSync(mark, "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], 'ok');\n");
const answers = async (ms = 8000) => { const f = path.join(home, `mark-${++marks}`); await line(`node "${slash(mark)}" "${slash(f)}"`); return !!await until(() => fs.existsSync(f), ms); };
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
  for (const [label, exe] of SHELLS) {
    const k = label.replace(/\W/g, '').toLowerCase(); const plain = repo(`plain-${k}`, `first-${k}`); const table = repo(`table-${k}`, `table-${k}`, '--ref-format=reftable'); const cd = (d) => (label === 'cmd' ? `cd /d "${d}"` : `cd "${label === 'Git Bash' ? slash(d) : d}"`);
    await open(exe); await line(cd(plain)); check(!!await shows(`first-${k}`), `5: ${label}: the branch after cd`);
    await line(`git switch -c next-${k}`); check(!!await shows(`next-${k}`), `5: ${label}: the new branch after git switch`); check(!(await badges()).some((b) => b.includes(`first-${k}`)), `5: ${label}: and the old one is gone`);
    await line(cd(table)); check(!!await shows(`table-${k}`), `5: ${label}: a reftable repository's branch (${JSON.stringify(await badges())})`);
    await line(`git switch -c moved-${k}`); check(!!await shows(`moved-${k}`), `5: ${label}: and after git switch there (${JSON.stringify(await badges())})`); check(!(await badges()).some((b) => b.includes('.invalid')), `5: ${label}: ".invalid" is nowhere`); await shot(`5 - ${label} - reftable`);
    if (label !== 'cmd') {
      await line(label === 'Git Bash' ? 'cd //localhost/wmuxshare/shared' : 'cd \\\\localhost\\wmuxshare\\shared'); await wait(9000); const b = await badges(); check(!b.some((x) => x.includes('on-the-share') || x.includes(`moved-${k}`)), `5: ${label}: a repository at \\\\localhost\\share shows no branch (${JSON.stringify(b)})`); await shot(`5 - ${label} - share`);
      check(await answers(), `5: ${label}: the shell there goes on`);
    }
    await line(label === 'cmd' ? 'cd /d W:\\shared' : label === 'Git Bash' ? 'cd /w/shared' : 'cd W:\\shared'); check(!!await shows('on-the-share'), `5: ${label}: by its drive letter the same repository does show it (${JSON.stringify(await badges())})`); await line(cd(home)); await until(async () => !(await badges()).some((x) => x.includes('on-the-share')));
  }
};

// ---- 14: the window reloaded several times fast
rows['14'] = async () => {
  await open(PS7); await split(); await wait(1500); const before = all().map(idOf).sort().join();
  for (const gap of [300, 700, 150, 1200, 400]) { await page.evaluate(() => { setTimeout(() => location.reload(), 0); }).catch(() => undefined); await wait(gap); }
  await page.waitForSelector('[data-sidebar-row]', { timeout: 60_000 }); await wait(6000); await dismiss(); check(all().map(idOf).sort().join() === before, '14: the same panes after five reloads');
  for (let i = 0; i < (await panes()).length; i++) { await focus(i); check(await answers(), `14: pane ${i + 1} takes a line and runs it`); const m = `seen${Date.now() % 100000}`; await line(`echo ${m}`); await wait(1500); const p = all().map(idOf); check(p.some((x) => new RegExp(`^${m}\\s*$`, 'm').test(screen(x, 30))), `14: pane ${i + 1} shows its output`); }
  await shot('14 - after five reloads');
};

let failed;
try {
  say('platform', process.platform, os.release(), 'app', app, 'home', home);
  const l = launch(); mainPid = l.pid; say('app', l.pid, 'daemon', daemonPid()); await connect(l.cdpPort); await wait(3000); await dismiss(); await wait(1500); await dismiss();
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
