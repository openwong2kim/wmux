#!/usr/bin/env node
// Throwaway, never merged: the small branches together, on Windows, in the packaged app.
//   node scripts/throwaway-small-round.mjs <packaged executable>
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
else if (prompt[0] === 'limit') { await new Promise((r) => setTimeout(r, 1500)); hook('StopFailure', { error: 'rate_limit', last_assistant_message: 'Claude AI usage limit reached|' + Math.floor(Date.now() / 1000 + 5400) }); console.log('at its limit'); }\nelse { await new Promise((r) => setTimeout(r, 800)); line('assistant', 'The notes are tidy.'); hook('Stop'); console.log('conversation ' + id + ', mode ' + mode + ', done'); }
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


const NAME = 'Grüße 한글 %20 x'; const odd = path.join(home, 'work', NAME); fs.mkdirSync(odd, { recursive: true });
const all = () => JSON.parse(wmux('list-panes', '--json')).panes; const idOf = (q) => q.surfacePtyIds[0]; const seen = new Set();
const screen = (id, n = 24) => wmux('read-screen', '--to', id, '--tail', String(n)); const joined = (id) => screen(id).replace(/\r?\n/g, '');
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
const type = async (text) => { await page.keyboard.type(text, { delay: 12 }); await wait(300); };
/** The folder wmux has for the pane, and where a split of it opens. */
async function folderAndSplit(label, id) {
  const entry = await until(() => { const e = all().find((q) => idOf(q) === id); return JSON.stringify(e).includes('한글') ? e : null; });
  check(!!entry, `${label}: the pane's folder is reported (${JSON.stringify(entry ?? all().find((q) => idOf(q) === id))})`);
  all().forEach((q) => seen.add(idOf(q))); await page.locator('[data-pane-action="split-right"]:visible').first().click();
  const next = await until(() => all().map(idOf).find((x) => !seen.has(x))); await wait(5000); await shot(`${label} - split`);
  // Ask the shell itself: a long prompt is cut at the split on main, so the screen does not tell.
  await focus(1); const told = path.join(home, `split-${label.replace(/ /g, '')}.txt`); await type(`node "${path.join(home, 'where.mjs').replace(/\\/g, '/')}" "${told.replace(/\\/g, '/')}"`); await press('Enter'); await until(() => fs.existsSync(told));
  const where = fs.existsSync(told) ? fs.readFileSync(told, 'utf8') : ''; check(!!next && where.toLowerCase() === odd.toLowerCase(), `${label}: a split opens there, its shell says (${where})`);
}
fs.writeFileSync(path.join(home, 'where.mjs'), "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], process.cwd());\n");
const parts = {
  // Measurement only: Ctrl+Space and Ctrl+Break written as Windows key records instead of the byte (nothing).
  async records() {
    fs.writeFileSync(path.join(home, 'keys.mjs'), "process.stdin.setRawMode(true); console.log('READY'); process.stdin.on('data', (d) => { console.log('BYTES ' + [...d].join(' ')); if (d[0] === 113) process.exit(); });\n");
    fs.writeFileSync(path.join(home, 'keys.ps1'), "'READY'; while ($true) { $k = [Console]::ReadKey($true); \"KEY $($k.Key) mod=$($k.Modifiers) char=$([int]$k.KeyChar)\"; if ($k.Key -eq 'Q') { break } }\n");
    const record = (vk, sc, uc) => `\x1b[${vk};${sc};${uc};1;8;1_\x1b[${vk};${sc};${uc};0;8;1_`; const id = await open(/[\\/]pwsh\.exe$/i); const send = async (data) => { await page.evaluate(([i, d]) => window.electronAPI.pty.write(i, d), [id, data]); await wait(400); };
    for (const [what, line] of [['a .NET program', `& ([scriptblock]::Create((Get-Content -Raw "${path.join(home, 'keys.ps1')}")))`], ['node', `node "${path.join(home, 'keys.mjs')}"`]]) {
      await type('cls'); await press('Enter'); await type(line); await press('Enter'); await until(() => screen(id).includes('READY')); await wait(500);
      await press('a'); await send(record(32, 57, 32)); await press('b'); await press('q'); await wait(1000); say(`record Ctrl+Space, ${what}`); console.log(screen(id));
    }
    await type('cls'); await press('Enter'); await type('Get-ChildItem -'); await send(record(32, 57, 32)); await wait(1200); say('record Ctrl+Space, menu'); console.log(screen(id)); await press('Escape'); await press('Escape'); await press('Control+c');
    await type('cls'); await press('Enter'); await type('ping -t 127.0.0.1'); await press('Enter'); await wait(3000); await send(record(3, 70, 0)); await wait(2500); const a = screen(id); await wait(3000); const b = screen(id); say(`record Ctrl+Break on ping: ${a === b ? 'nothing more is printed' : 'it goes on'}; statistics ${/statistics/i.test(b)}`); console.log(b); await press('Control+c'); await wait(800);
  },
  async cmd() {
    const id = await open(/[\\/]cmd\.exe$/i); await type(`cd /d "${path.join(home, 'work')}\\Gr*"`); await press('Enter'); await wait(1500); await shot('cmd - in the folder');
    check(!/\]7;|file:/.test(screen(id)), 'cmd: the prompt shows nothing of the report'); console.log(screen(id)); await folderAndSplit('cmd', id);
  },
  async bash() {
    const ran = path.join(home, 'ran.txt');
    fs.writeFileSync(path.join(home, '.bash_profile'), 'echo profile >> ~/ran.txt\nalias rc="vim ~/.bashrc"\n[ -f ~/.bashrc ] && . ~/.bashrc\nexport CODEX_HOME=/c/theirs\ncd /c\n');
    fs.writeFileSync(path.join(home, '.bashrc'), 'echo bashrc >> ~/ran.txt\n');
    const id = await open(/bash\.exe$/i); await until(() => fs.existsSync(ran), 20_000); await wait(2500);
    const got = fs.readFileSync(ran, 'utf8').trim().split(/\r?\n/); check(got.join() === 'profile,bashrc', `Git Bash: each file once (${got})`);
    await type('cls; clear; echo "LANG=[$LANG] ASKPASS=[$SSH_ASKPASS] MAN=[${MANPATH:+set}] FIRST=[${PATH%%:*}] CODEX=[$CODEX_HOME] PWD=[$PWD]"; shopt login_shell; type -P node claude'); await press('Enter'); await wait(2500);
    await shot('Git Bash - environment'); const text = joined(id); console.log(screen(id));
    check(/LANG=\[[^\]"$]+\]/.test(text), 'Git Bash: /etc/profile was read (LANG)'); check(/ASKPASS=\[\/[^\]]+\]/.test(text), 'Git Bash: /etc/profile was read (SSH_ASKPASS)');
    check(!/PWD=\[\/c\]/.test(text), 'Git Bash: a cd in the login file does not move the pane'); check(!/CODEX=\[\/c\/theirs\]/.test(text), 'Git Bash: the account folder stays');
    await type(`cd ~/work/Gr*`); await press('Enter'); await wait(1500); await folderAndSplit('Git Bash', id);
    const again = fs.readFileSync(ran, 'utf8').trim().split(/\r?\n/); check(again.join() === 'profile,bashrc,profile,bashrc', `Git Bash: the split's shell too, once each (${again})`);
  },
  // The same script with a standalone MSYS2 (the runner has one) and Git Bash, outside the app.
  async msys2() {
    const dir = path.join(home, `.wmux${suffix}`, 'shell-integration'); const rc = fs.readdirSync(dir).map((f) => path.join(dir, f)).find((f) => /bash/i.test(path.basename(f))); say('script', rc, fs.readdirSync(dir));
    for (const [label, exe, sys] of [['MSYS2', 'C:\\msys64\\usr\\bin\\bash.exe', 'UCRT64'], ['Git Bash alone', 'C:\\Program Files\\Git\\bin\\bash.exe', 'MINGW64']]) {
      if (!fs.existsSync(exe)) { say(label, 'is not here'); continue; }
      const r = spawnSync(exe, ['--rcfile', rc, '-i'], { cwd: odd, env: { ...env, MSYSTEM: sys }, input: 'echo "NODE=[$(type -P node)] TYPE=[$MSYS2_PATH_TYPE] PWD=[$PWD] BASH=[$BASH_VERSION] OPTS=[$-]"; trap -p DEBUG\nexit\n', encoding: 'utf8', timeout: 60_000 });
      const out = `${r.stdout}${r.stderr}`; console.log(label, out.slice(-900)); check(/NODE=\[\/[^\]]+node/.test(out), `${label}: node is still found`); check(/PWD=\[[^\]]*한글/.test(out), `${label}: stays in its folder`); check(!/__wmux_rc|OPTS=\[[^\]]*T/.test(out), `${label}: nothing left behind`);
    }
  },
  async keys() {
    fs.writeFileSync(path.join(home, 'keys.mjs'), "process.stdin.setRawMode(true); console.log('READY'); process.stdin.on('data', (d) => { console.log('BYTES ' + [...d].join(' ')); if (d[0] === 113) process.exit(); });\n");
    fs.writeFileSync(path.join(home, 'keys.ps1'), "'READY'; while ($true) { $k = [Console]::ReadKey($true); \"KEY $($k.Key) mod=$($k.Modifiers) char=$([int]$k.KeyChar)\"; if ($k.Key -eq 'Q') { break } }\n");
    for (const [label, exe] of [['PowerShell 7', /[\\/]pwsh\.exe$/i], ['PowerShell 5.1', /[\\/]powershell\.exe$/i]]) {
      const id = await open(exe);
      for (const [what, line] of [['a .NET program', `& ([scriptblock]::Create((Get-Content -Raw "${path.join(home, 'keys.ps1')}")))`], ['node', `node "${path.join(home, 'keys.mjs')}"`]]) {
        await type('cls'); await press('Enter'); await type(line); await press('Enter'); await until(() => screen(id).includes('READY')); await wait(500);
        await press('a'); await press('Control+Space'); await press('b'); await press('Control+Pause'); await press('c'); await press('q'); await wait(1200);
        const text = screen(id); console.log(`${label}, ${what}:\n${text}`);
        check(/(KEY A|BYTES 97)[\s\S]*?\n(KEY (Spacebar|D2) mod=[^\n]*Control|BYTES 0\b)[\s\S]*?(KEY B|BYTES 98)/.test(text), `${label}, ${what}: Ctrl+Space arrives between a and b`);
      }
      await type('cls'); await press('Enter'); await type('Get-ChildItem -'); const before = joined(id); await press('Control+Space'); await wait(1500); await shot(`${label} - Ctrl+Space`);
      const menu = screen(id); console.log(`${label}, menu:\n${menu}`); check(/-?(LiteralPath)/.test(menu) && menu !== before, `${label}: Ctrl+Space opens the completion menu`); await press('Escape'); await press('Escape'); await press('Control+c');
      await type('cls'); await press('Enter'); await type('ping -t 127.0.0.1'); await press('Enter'); await wait(3000); await press('Control+Pause'); await wait(2500);
      const a = screen(id); await wait(3000); const b = screen(id); say(`${label}: Ctrl+Break on a running ping: ${a === b ? 'nothing more is printed' : 'it goes on'}; statistics ${/statistics/i.test(b)}`); console.log(b); await press('Control+c'); await wait(800);
    }
  },
  async card() {
    await open(/[\\/]pwsh\.exe$/i); const rows = await page.locator('[data-sidebar-row]').count(); say('workspaces', rows);
    await start(0, home, 'claude limit'); const chip = page.locator('[data-usage-limit-action="card"]:visible').first(); await chip.waitFor({ timeout: 30_000 }); await wait(1500);
    const card = page.locator('[data-usage-limit-card]'); if (!await card.count()) await chip.click(); await wait(800); check(await card.count() === 1, 'the card is open'); await shot('card - 1 its pane in front');
    await page.keyboard.press(`${mod}+1`); await wait(1200); check(await card.count() === 0, 'the card is gone with its pane'); await shot('card - 2 another workspace in front');
  },
  async startup() {
    const run_ = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'; const approved = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'; const reg = (...a) => execFileSync('reg.exe', a, { encoding: 'utf8' });
    reg('add', run_, '/v', 'wmux', '/t', 'REG_SZ', '/d', `"${app}"`, '/f'); reg('add', approved, '/v', 'wmux', '/t', 'REG_BINARY', '/d', '030000001122334455667788', '/f');
    try {
      await settings('general'); const sw = page.getByRole('switch', { name: 'Start at login' }); await sw.scrollIntoViewIfNeeded(); await wait(800); await shot('startup - 1 off in Windows');
      check(await sw.getAttribute('aria-checked') === 'false', 'startup: off when Windows has it off'); check(/Windows Settings › Apps › Startup/.test(await page.evaluate(() => document.body.innerText)), 'startup: says that it is Windows');
      reg('add', approved, '/v', 'wmux', '/t', 'REG_BINARY', '/d', '020000000000000000000000', '/f'); await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await wait(1500); await shot('startup - 2 on again');
      check(await sw.getAttribute('aria-checked') === 'true', 'startup: on again after Windows has it on');
    } finally { for (const k of [run_, approved]) try { reg('delete', k, '/v', 'wmux', '/f'); } catch { /* gone */ } }
  },
  async presets() {
    await wait(7000); await browser.close().catch(() => undefined); page = undefined; say('stop', control('stop').steps);
    const find = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => { const p = path.join(dir, e.name); return e.isDirectory() ? (/Cache|blob|Storage|node_modules/i.test(e.name) ? [] : find(p)) : e.name === 'session.json' ? [p] : []; });
    const files = find(home); say('session files', files); if (!files.length) throw new Error('no session.json');
    for (const f of files) { const d = JSON.parse(fs.readFileSync(f, 'utf8')); say('marker as saved by the first run', d.tokenProfileShortNames); delete d.tokenProfileShortNames;
      const old = (effort) => ({ agent: 'claude', model: 'claude-sonnet-5-5', effort, tools: 'core' }); d.orchestratorRoleBindings = { Planner: old('high'), Builder: old('medium'), Reviewer: old('medium') }; fs.writeFileSync(f, JSON.stringify(d)); }
    const l = launch(); await connect(l.cdpPort); await wait(3000); await dismiss(); await settings('tokens'); await wait(1500); const badge = await page.locator('[data-testid=token-profile-current]').innerText(); await shot('presets - 1 token usage');
    check(badge === 'Coding', `presets: a profile of 4.20.0 still reads as its name (${badge})`);
    await page.locator('[data-testid=token-profile-picker]').getByText('Full', { exact: true }).click(); await wait(600); const changes = await page.locator('[data-testid=token-profile-changes]').innerText(); console.log(changes); await shot('presets - 2 what Full would change');
    check(/Planner: sonnet \(latest\) · high .*→ opus \(latest\) · high/.test(changes), 'presets: names from the list');
    await settings('roles'); await wait(800); const values = await page.locator('[data-role-binding-row="Planner"] input[role=combobox]').inputValue(); check(values === 'sonnet', `presets: Planner now runs ${values}`);
    await page.locator('[data-role-binding-row="Planner"] input[role=combobox]').click(); await press('ArrowDown'); await wait(600); await shot('presets - 3 the model list');
  },
};
async function settings(tab) {
  if (!await page.locator('[data-settings-tab]').count()) { await page.keyboard.press(`${mod}+Comma`); await wait(1200); }
  if (!await page.locator('[data-settings-tab]').count()) { await page.locator('[data-rail-more]').first().click(); await wait(400); await page.getByText('Settings', { exact: false }).first().click(); await wait(1200); }
  await page.locator(`[data-settings-tab="${tab}"]`).click(); await wait(900);
}

let failed;
try {
  say('platform', process.platform, os.release(), 'app', app, 'home', home);
  const l = launch(); say('app', l.pid, 'daemon', daemonPid()); await connect(l.cdpPort); await wait(3000); await dismiss(); await wait(1500); await dismiss();
  for (const [name, run_] of Object.entries(parts).filter(([n]) => !process.env.ONLY || process.env.ONLY.split(',').includes(n))) {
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
