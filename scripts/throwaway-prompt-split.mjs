#!/usr/bin/env node
// Throwaway, never merged: "Resume agents after a restart" on a packaged app.
//   node scripts/throwaway-resume-restart.mjs <packaged executable>
// Four stand-in agents: three in a workspace that is opted in (one in bypass,
// one in cmd on Windows, one stashed and in the middle of a turn), one in a
// workspace that is not. App and daemon are ended by pid, the app is started
// again, and what was typed and what each stand-in got is printed.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { sandboxBase, sandboxEnv, sandboxShellProfiles, seededClaudeJson, normalizeProcessRows } from './lib/e2e-first-run-lib.mjs';
import { packagedCliBundle, scrubEnv } from './lib/control-wmux-lib.mjs';

const WIN = process.platform === 'win32';
const app = path.resolve(process.argv[2]);
const suffix = `-rr${process.pid % 1000}`;
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(sandboxBase(), 'wrr-')));
const run = path.join(process.cwd(), process.env.EVIDENCE ?? 'resume-restart-evidence'); fs.mkdirSync(run, { recursive: true });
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
const hook = (name) => { const r = spawnSync(process.execPath, [${JSON.stringify(bridge)}, name], { input: JSON.stringify({ session_id: id, transcript_path: file, hook_event_name: name, cwd, permission_mode: mode, source, prompt: prompt.join(' ') || 'tidy the notes' }), env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli' }, windowsHide: true, timeout: 10000 }); if (r.status !== 0) console.log('hook ' + name + ' exit ' + r.status); };
console.log('stand-in got: ' + JSON.stringify(args));
line('user', prompt.join(' ') || 'Tidy the notes'); hook('SessionStart'); hook('UserPromptSubmit');
if (prompt[0] === 'work') console.log('conversation ' + id + ', mode ' + mode + ', in the middle of a turn');
else { await new Promise((r) => setTimeout(r, 800)); line('assistant', 'The notes are tidy.'); hook('Stop'); console.log('conversation ' + id + ', mode ' + mode + ', done'); }
setInterval(() => undefined, 1000);
`);
if (WIN) {
  fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${agent}" %*\r\n`);
  fs.writeFileSync(path.join(bin, 'claude.js'), `import(${JSON.stringify(`file:///${agent.replace(/\\/g, '/')}`)});\n`);
} else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${agent}" "$@"\n`, { mode: 0o755 });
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

/** A prompt that fits its row, a split that makes it wrap, typing, and the full width again; once per shell. */
async function split() {
  const long = path.join(home, 'work', 'a-long-folder-name'); fs.mkdirSync(long, { recursive: true });
  const seen = new Set();
  for (const [label, exe, blank] of [['cmd', /[\\/]cmd\.exe$/i, ''], ['PowerShell 5.1', /[\\/]powershell\.exe$/i, ' '], ['PowerShell 7', /[\\/]pwsh\.exe$/i, ' ']]) {
    await shell((o) => o.find(([v]) => exe.test(v))?.[0]);
    const rows = await page.locator('[data-sidebar-row]').count(); await page.keyboard.press(`${mod}+n`); await wait(4500);
    if (await page.locator('[data-sidebar-row]').count() === rows) { await page.getByRole('button', { name: 'New workspace' }).first().click(); await wait(4500); }
    await dismiss();
    { // Whether this pane has its prompt, when, and if not, what its shell is doing.
      const at = Date.now(); const now = JSON.parse(wmux('list-panes', '--json')).panes.map((q) => q.surfacePtyIds[0]).filter((x) => !seen.has(x)).at(-1); let text = ''; const has = () => /[A-Z]:.*>/.test(text.replace(/\r?\n/g, ''));
      while (Date.now() - at < 60000) { text = wmux('read-screen', '--to', now, '--tail', '14'); if (has()) break; await wait(300); }
      console.log(`START ${label} ${now}: ${has() ? `prompt ${((Date.now() - at) / 1000 + 4.5).toFixed(1)} s after the key` : 'BLANK for 60 s'} ${JSON.stringify(text.slice(0, 160))}`);
      const look = () => console.log(execFileSync('powershell.exe', ['-NoProfile', '-Command', "Get-Process powershell,pwsh,OpenConsole,cmd -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1} cpu {2:n2} threads {3} waits {4} modules {5} started {6:HH:mm:ss}' -f $_.Id, $_.Name, $_.CPU, $_.Threads.Count, (($_.Threads | ForEach-Object { $_.WaitReason } | Group-Object | ForEach-Object { $_.Name + '*' + $_.Count }) -join ','), $_.Modules.Count, $_.StartTime }"], { encoding: 'utf8' }));
      if (!has()) { look(); await shot(`${label} - blank`); await typeIn(0, 'echo woken'); await wait(6000); console.log('after a key:', JSON.stringify(wmux('read-screen', '--to', now, '--tail', '8'))); look(); }
    }
    await typeIn(0, label === 'cmd' ? `cd /d "${long}"` : `cd "${long}"`); await wait(1200); await typeIn(0, 'cls'); await wait(1500);
    const all = () => JSON.parse(wmux('list-panes', '--json')).panes; const mine = all().map((q) => q.surfacePtyIds[0]).filter((id) => !seen.has(id)); const id = mine.at(-1); say(label, 'pane', id, 'of', mine);
    const look = async (name, want) => { await wait(1300); await shot(`${label} - ${name}`); const text = wmux('read-screen', '--to', id, '--tail', '14'); console.log(`\n==== ${label}, ${name}:\n${text}`); const joined = text.replace(/\r?\n/g, ''); check(joined.trimEnd().endsWith(want.trimEnd()), `${label}, ${name}: ends with ${JSON.stringify(want)} (${JSON.stringify(joined.slice(-150))})`); };
    const type = async (text) => { const p = (await panes())[0]; await page.mouse.click(p.x + p.w / 2, p.y + p.h - 40); await wait(300); await page.keyboard.type(text, { delay: 25 }); };
    await look('1 before', `${long}>`);
    await page.locator('[data-pane-action="split-right"]:visible').first().click(); await wait(4500); await look('2 after a split', `${long}>`);
    await type('echo typed-here'); await look('3 typed', `${long}>${blank}echo typed-here`); await page.keyboard.press('Enter'); await look('4 entered', `${long}>`);
    await page.locator('[data-pane-action="stash"]:visible').last().click(); await wait(2500); await look('5 wide again', `${long}>`);
    await type('echo typed-wide'); await look('6 typed, wide again', `${long}>${blank}echo typed-wide`); await page.keyboard.press('Enter'); await look('7 entered, wide again', `${long}>`);
    for (const q of all()) seen.add(q.surfacePtyIds[0]);
  }
}

let failed;
try {
  say('platform', process.platform, os.release(), 'app', app, 'home', home);
  let l = launch(); say('app', l.pid, 'daemon', daemonPid()); await connect(l.cdpPort); await wait(3000); await dismiss(); await wait(1500); await dismiss();
  if (process.env.MODE === 'split') { await split(); throw 'folders done'; }
  if (process.env.MODE === 'blank') {
    // PowerShell 5.1 panes one after another: how long until each has its prompt.
    const exe = process.env.SHELL_EXE === 'pwsh' ? /[\\/]pwsh\.exe$/i : /[\\/]powershell\.exe$/i; await shell((o) => o.find(([v]) => exe.test(v))?.[0]); const seen = new Set(JSON.parse(wmux('list-panes', '--json')).panes.map((q) => q.surfacePtyIds[0]));
    for (let i = 1; i <= 8; i++) {
      await page.keyboard.press(`${mod}+n`); const at = Date.now(); let id;
      while (!id && Date.now() - at < 15000) { await wait(200); id = JSON.parse(wmux('list-panes', '--json')).panes.map((q) => q.surfacePtyIds[0]).find((x) => !seen.has(x)); }
      if (!id) { check(false, `pane ${i}: not opened`); continue; } seen.add(id); let text = ''; while (Date.now() - at < 60000) { text = wmux('read-screen', '--to', id, '--tail', '14'); if (/PS [A-Z]:.*>/.test(text.replace(/\r?\n/g, ''))) break; await wait(300); }
      const ok = /PS [A-Z]:.*>/.test(text.replace(/\r?\n/g, '')); check(ok, `pane ${i} (${id}): prompt after ${((Date.now() - at) / 1000).toFixed(1)} s`);
      if (!ok) { await shot(`blank-${i}`); console.log(JSON.stringify(text.slice(-300))); for (const p of processes().filter((x) => /powershell|openconsole/i.test(x.Name ?? ''))) console.log('   ', JSON.stringify(p)); await typeIn(0, 'echo woken'); await wait(4000); console.log('after a key:', JSON.stringify(wmux('read-screen', '--to', id, '--tail', '5'))); }
    }
    throw 'folders done';
  }
  await rename(0, 'Marked');
  const A = await start(0, dirs.bypass, 'claude --dangerously-skip-permissions');
  const s = await shell((o) => o.find(([v]) => (WIN ? /[\\/]cmd\.exe$/i : /[\\/]bash$/).test(v))?.[0]); say('default shell was', s.was, '- second pane with', s.value);
  await page.locator('[data-pane-action="split-right"]:visible').first().click(); await wait(3500);
  const B = await start(1, dirs.second, 'claude --permission-mode acceptEdits', true);
  const other = await shell((o, was) => (WIN ? o.find(([v]) => v !== s.was && /(powershell|pwsh)\.exe$/i.test(v))?.[0] : undefined) ?? s.was); say('stashed pane with', other.value, 'of', other.options.map(([v]) => v));
  await page.locator('[data-pane-action="split-right"]:visible').last().click(); await wait(3500);
  const C = await start(2, dirs.stashed, 'claude work');
  await shell(() => s.was);
  await shot('1-before-stash'); await page.locator('[data-pane-action="stash"]:visible').last().click(); await wait(1200);
  await row('Marked').click({ button: 'right' }); await page.locator('[data-workspace-action="resume-agents"]').click(); await wait(800); await shot('2-marked');
  await page.keyboard.press(`${mod}+n`); await wait(3500);
  if (await page.locator('[data-sidebar-row]').count() < 2) { say('the shortcut made no workspace; by the button'); await page.getByRole('button', { name: 'New workspace' }).first().click(); await wait(3500); }
  await rename(1, 'Unmarked');
  const D = await start(0, dirs.unmarked, 'claude --dangerously-skip-permissions'); await dismiss(); await wait(8000);
  const find = (dir) => { const out = []; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (!/Cache|blob|Storage/i.test(e.name)) out.push(...find(p)); } else if (e.name === 'session.json') out.push(p); } return out; };
  for (const f of find(home)) { const d = JSON.parse(fs.readFileSync(f, 'utf8')); say('saved', (d.workspaces ?? []).map((w) => `${w.name}: own choice ${w.resumeAgentsOnStart}, stashed ${w.stashedPanes?.length ?? 0}`)); }

  const before = readStarts().length; const pids = [l.pid, daemonPid()]; say('ending app and daemon', pids);
  for (const pid of pids) process.kill(pid, 'SIGKILL'); await wait(2500); say('still there', pids.filter(alive)); await browser.close().catch(() => undefined); page = undefined;
  const left = [A, B, C, D].filter((x) => alive(x.pid)); say('agents that outlived them (a reboot leaves none)', left.map((x) => `${x.pty} pid ${x.pid}`));
  say('shells left', processes().filter((p) => /^(powershell|pwsh|cmd|conhost|openconsole)/i.test(p.Name ?? '') && /wmux|shell-hooks|integration/i.test(p.CommandLine ?? '')).map((p) => `${p.ProcessId} ${p.Name}`));
  for (const x of left) process.kill(x.pid, 'SIGKILL');
  say('stop', control('stop').steps); const sock = path.join(home, `.wmux${suffix}.sock`); if (!WIN && fs.existsSync(sock)) fs.renameSync(sock, `${sock}.old`);

  say('---------------- start again'); const again = Date.now(); l = launch(); say('app', l.pid, 'daemon', daemonPid()); await connect(l.cdpPort);
  for (let n = 0; n < 240 && readStarts().length < before + 3; n++) await wait(250);
  say('three more starts after', ((Date.now() - again) / 1000).toFixed(1), 's'); await wait(15_000); await shot('3-after');
  const after = readStarts().slice(before); say('what the stand-ins got:'); for (const x of after) console.log('   ', JSON.stringify(x));
  for (const [name, x] of Object.entries({ 'marked, bypass': A, 'marked, second shell': B, 'marked, stashed, mid-turn': C, unmarked: D })) {
    console.log(`\n==== ${name} (${x.pty}), its screen:`); console.log(wmux('read-screen', '--to', x.pty, '--tail', '14')); }
  console.log('');
  for (const [name, x] of Object.entries({ 'bypass': A, 'second shell': B, 'stashed': C })) {
    const got = after.filter((y) => y.id === x.id); check(got.length === 1, `${name}: back once (${got.length})`); check(got[0]?.mode === x.mode, `${name}: mode ${x.mode} (${got[0]?.mode})`); check(got[0]?.pty === x.pty, `${name}: in its own pane`); }
  check(after.find((y) => y.id === C.id)?.prompt.join(' ').startsWith('Continue the task') === true, 'the agent in the middle of a turn is told to go on, as one argument');
  check(after.find((y) => y.id === C.id)?.prompt.length === 1, 'that prompt came as one word');
  check(!after.some((y) => y.id === D.id), 'unmarked: not resumed'); check(after.length === 3, `three starts in all (${after.length})`);
  await dismiss(); check(await page.getByText('Resume Claude', { exact: false }).filter({ visible: true }).count() > 0, 'unmarked: shows the Resume button'); await shot('4-unmarked');
  await row('Marked').click(); await wait(3000); await shot('5-marked');

  say('---------------- once more, with an orderly end (the app quits, the daemon is asked to stop), the marked workspace in front'); await wait(7000);
  await browser.close().catch(() => undefined); page = undefined; const second = readStarts().length; say('stop', control('stop').steps);
  for (const x of readStarts()) if (alive(x.pid)) { say('outlived it:', x.pty, x.pid); process.kill(x.pid, 'SIGKILL'); }
  l = launch(); say('app', l.pid, 'daemon', daemonPid()); await connect(l.cdpPort);
  for (let n = 0; n < 240 && readStarts().length < second + 3; n++) await wait(250); await wait(10_000); await shot('6-after-orderly');
  const third = readStarts().slice(second); say('what the stand-ins got:'); for (const x of third) console.log('   ', JSON.stringify(x));
  for (const [name, x] of Object.entries({ 'bypass': A, 'second shell': B, 'stashed': C })) { const got = third.filter((y) => y.id === x.id); check(got.length === 1 && got[0].mode === x.mode, `orderly end, ${name}: back once in mode ${x.mode} (${got.map((y) => y.mode)})`); }
  check(third.length === 3, `orderly end: three starts in all (${third.length})`);
} catch (err) { if (err !== 'folders done') failed = err; if (failed) say('ERROR', err.stack ?? err); if (page) await shot('error').catch(() => undefined); }
finally {
  await browser?.close().catch(() => undefined); say('stop', control('stop', '--purge').steps);
  for (const x of readStarts()) if (alive(x.pid)) { try { process.kill(x.pid, 'SIGKILL'); } catch { /* gone */ } }
  const logs = path.join(home, `.wmux${suffix}`); for (const f of fs.existsSync(logs) ? fs.readdirSync(logs) : []) if (/\.log$/.test(f)) fs.copyFileSync(path.join(logs, f), path.join(run, f));
}
say(failed || problems.length ? `FAILED: ${failed?.message ?? problems.join(' | ')}` : 'ALL PASSED'); process.exit(failed || problems.length ? 1 : 0);
