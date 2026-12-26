#!/usr/bin/env node
// Throwaway, never merged: Ctrl+Break in the packaged app on Windows.
//   node scripts/throwaway-ctrl-break.mjs <packaged executable>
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

const conctl = path.resolve('conctl.exe'); let mainPid = 0;
/** A real key press into the window (SendInput), as from a keyboard. */
const real = async (...keys) => { const r = spawnSync(conctl, [`@${mainPid}`, 'keys', ...keys], { encoding: 'utf8', timeout: 30_000 }); if (r.status) say('conctl', keys, r.status, r.stderr.trim()); await wait(500); return r.status === 0; };
const own = path.join(home, 'own.mjs'); fs.writeFileSync(own, "process.on('SIGBREAK', () => console.log('HANDLER GOT BREAK')); console.log('OWN READY'); setInterval(() => undefined, 1000);\n");
const plain = path.join(home, 'plain.mjs'); fs.writeFileSync(plain, "console.log('PLAIN READY'); setInterval(() => undefined, 1000);\n");
const flood = path.join(home, 'flood.mjs'); fs.writeFileSync(flood, "process.title = 'flooder'; let n = 0; const go = () => { while (process.stdout.write('flood ' + n++ + ' ' + 'x'.repeat(60) + '\\n')) ; process.stdout.once('drain', go); }; go();\n");
const running = (what) => processes().filter((p) => (p.command ?? p.args ?? JSON.stringify(p)).includes(what)).length;
const SHELLS = [['cmd', /[\\/]cmd\.exe$/i], ['PowerShell 5.1', /[\\/]powershell\.exe$/i], ['PowerShell 7', /[\\/]pwsh\.exe$/i], ['Git Bash', /bash\.exe$/i]];
const line = async (text) => { await type(text); await press('Enter'); };
const count = (id, re) => (screen(id, 60).match(re) ?? []).length;
const parts = Object.fromEntries(SHELLS.map(([label, exe]) => [label, async () => {
  const id = await open(exe); const must = label !== 'Git Bash'; const judge = (ok, what) => must ? check(ok, `${label}: ${what}`) : say('measured', ok, `${label}: ${what}`);
  await page.evaluate(() => { window.__keys = []; window.addEventListener('keydown', (e) => { if (e.key !== 'Control') window.__keys.push([e.key, e.code, e.keyCode, e.ctrlKey, e.isTrusted]); }, true); });
  const alive_ = async (what) => { const m = `alive${Date.now() % 100000}`; await line(`echo ${m}`); await wait(1200); judge(count(id, new RegExp(`^${m}\\s*$`, 'm')) === 1, `${what}, the shell still answers`); };
  if (!must) {
    await line('ping -t 127.0.0.1'); await wait(3000); await real('ctrl+break'); await wait(1500); const a = screen(id, 60); await wait(2500);
    check(count(id, /Control-Break/g) === 0 && screen(id, 60) !== a, `${label}: the key does nothing there, as before`); await press('Control+c'); await wait(1500);
    const m = `alive${Date.now() % 100000}`; await line(`echo ${m}`); await wait(1200); check(count(id, new RegExp(`^${m}\\s*$`, 'm')) === 1, `${label}: the shell still answers`); await shot(`${label} - end`); return;
  }
  // ping prints its statistics on this key and goes on.
  await line('ping -t 127.0.0.1'); await wait(3000); await page.evaluate(() => { window.__keys.length = 0; }); await real('ctrl+break'); await wait(1500); say(label, 'the window saw', JSON.stringify(await page.evaluate(() => window.__keys)));
  await shot(`${label} - ping`); judge(count(id, /Control-Break/g) === 1, 'a real Ctrl+Break reaches ping'); const a = screen(id, 60); await wait(2500); judge(screen(id, 60) !== a, 'ping goes on, as it does with this key');
  await press('Control+Pause'); await wait(1500); judge(count(id, /Control-Break/g) === 2, 'the key by its Pause name too'); await press('Control+c'); await wait(1500); await alive_('after ping');
  await line(`node "${own.replace(/\\/g, '/')}"`); await until(() => screen(id).includes('OWN READY')); await wait(500); await real('ctrl+break'); await wait(1200); await real('ctrl+break'); await wait(1200); await shot(`${label} - own handler`);
  judge(count(id, /HANDLER GOT BREAK/g) === 2, `a program with its own handler hears it each time (${count(id, /HANDLER GOT BREAK/g)})`); judge(running('own.mjs') > 0, 'and it goes on'); await press('Control+c'); await wait(1500); judge(running('own.mjs') === 0, 'Ctrl+C still ends it');
  await line(`node "${plain.replace(/\\/g, '/')}"`); await until(() => screen(id).includes('PLAIN READY')); await wait(500); await real('ctrl+break'); await wait(1800); judge(running('plain.mjs') === 0, 'a program without a handler ends'); await alive_('after a program ended by it');
  await line(`node "${flood.replace(/\\/g, '/')}"`); await wait(5000); say(label, 'flooding', running('flood.mjs')); const t = Date.now(); await real('ctrl+break'); const gone = await until(() => running('flood.mjs') === 0, 15_000); judge(!!gone, `a flooding program ends (${Date.now() - t} ms, process list included)`); await wait(2500); await alive_('after the flood');
  await real('ctrl+break'); await wait(1000); await alive_('Ctrl+Break at an empty prompt'); await shot(`${label} - end`); console.log(screen(id, 30));
}]));

// Is a bare Escape held back once a pane has been sent a key record?
const rawKeys = path.join(home, 'raw.mjs'); fs.writeFileSync(rawKeys, "process.on('SIGBREAK', () => console.log('BREAK')); process.stdin.setRawMode(true); console.log('RAW READY'); process.stdin.on('data', (d) => { console.log('BYTES ' + [...d].join(' ')); if (d[0] === 113) process.exit(); });\n");
const escapes = async (label, before) => {
  const id = await open(/[\\/]pwsh\.exe$/i); await line(`node "${rawKeys.replace(/\\/g, '/')}"`); await until(() => screen(id).includes('RAW READY')); await wait(500);
  const n = () => count(id, /^BYTES 27\s*$/gm); await real('esc'); await wait(1500); const first = n();
  if (before === 'break') await real('ctrl+break'); else await page.evaluate(([i, d]) => window.electronAPI.pty.write(i, d), [id, '\x1b[27;1;27;1;0;1_\x1b[27;1;0;0;0;1_']);
  await wait(1500); const mid = n(); await real('esc'); await wait(2000); const after = n(); await press('a'); await wait(800);
  console.log(screen(id, 30)); check(first === 1, `${label}: Escape arrives at first (${first})`); check(after === mid + 1, `${label}: Escape arrives alone afterwards (${after - mid})`); await shot(`Escape - ${before}`);
  await press('q'); await wait(1000); await line(`node "${rawKeys.replace(/\\/g, '/')}"`); await wait(2500); const k = n(); await real('esc'); await wait(1500); check(n() === k + 1, `${label}: and in the next program (${n() - k})`); await press('q'); await wait(800);
};
/** The whole way: an agent asks, the phone's route denies, then a real Escape key. */
parts['Deny from the phone'] = async () => {
  const held = process.env.EXPECT_HELD === '1'; const id = await open(/[\\/]pwsh\.exe$/i); await typeIn(0, 'claude ask'); await until(() => readStarts().length > 0, 20_000); await wait(4000); await shot('Deny - 1 the question'); console.log(screen(id, 24));
  const raw = wmux('web', '--port', '18991', '--allow-input', '--show-token', '--json'); let web; try { const j = JSON.parse(raw); web = j.result ?? j; } catch { throw new Error(`web: ${raw.slice(0, 300)}`); }
  const base = `http://127.0.0.1:${web.port ?? 18991}`; const headers = { Authorization: `Bearer ${web.token}`, 'Content-Type': 'application/json', 'X-Wmux-Client-Caps': 'terminal-prompt-answer, terminal-prompt-decline, decision-v2' };
  const pending = await until(async () => { const r = await fetch(`${base}/api/approvals`, { headers }).catch((e) => ({ status: String(e) })); if (r.status !== 200) { say('approvals', r.status); return null; } return (await r.json()).pending.find((x) => x.sessionId === id); }, 20_000);
  if (!pending) throw new Error('no pending question'); say('pending', pending.kind, pending.question);
  const got = (re) => count(id, re); const answer = await fetch(`${base}/api/approvals/${encodeURIComponent(pending.id)}`, { method: 'POST', headers, body: JSON.stringify({ decision: 'deny' }) });
  check(answer.status === 200, `the phone's Deny is taken (${answer.status} ${(await answer.text()).slice(0, 160)})`); await wait(1500); check(got(/^GOT 27\s*$/gm) === 1, 'the Deny reaches the agent as Escape'); await shot('Deny - 2 denied');
  await real('esc'); await wait(2500); const alone = got(/^GOT 27\s*$/gm) === 2; await shot('Deny - 3 a real Escape'); await press('a'); await wait(1000); console.log(screen(id, 24)); await shot('Deny - 4 and the next key');
  if (held) check(!alone && got(/^GOT 27 97\s*$/gm) === 1, 'WITHOUT the repair: Escape is held back and comes with the next key'); else check(alone && got(/^GOT 97\s*$/gm) === 1, 'Escape is there at once, the next key on its own'); await press('q'); wmux('web', '--stop');
};
parts['Escape after Ctrl+Break'] = () => escapes('after Ctrl+Break', 'break'); parts['Escape after a record'] = () => escapes("after wmux's own Escape record, as on main", 'record');
async function settings(tab) {
  if (!await page.locator('[data-settings-tab]').count()) { await page.keyboard.press(`${mod}+Comma`); await wait(1200); }
  if (!await page.locator('[data-settings-tab]').count()) { await page.locator('[data-rail-more]').first().click(); await wait(400); await page.getByText('Settings', { exact: false }).first().click(); await wait(1200); }
  await page.locator(`[data-settings-tab="${tab}"]`).click(); await wait(900);
}

let failed;
try {
  say('platform', process.platform, os.release(), 'app', app, 'home', home);
  const l = launch(); mainPid = l.pid; say('app', l.pid, 'daemon', daemonPid()); await connect(l.cdpPort); await wait(3000); await dismiss(); await wait(1500); await dismiss();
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
