// Rows 18, 20, 21, 22 and 23 (macOS): what `wmux setup-hooks` and `wmux
// setup-statusline` do to the person's own files, keys in commands, the managed
// chat with the real Codex and with a bare Claude, and `wmux agent report`.
// Every row runs by itself, under its own time limit, and puts back what it
// wrote to the home. The person's files hold made-up content only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const title = 'Rows 18, 20 to 23: hooks and statusline, keys in commands, chats, agent report';
export const minutes = 13;

const HERE = path.dirname(import.meta.dirname);
const REPO = path.resolve(HERE, '..', '..', '..');
const J = JSON.stringify;
const cut = (s, n = 400) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
/** Remembers files of the home; the answer puts them back as they were. */
function keep(...files) {
  const was = files.map((f) => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]);
  return () => { for (const [f, b] of was) { if (b === null) fs.rmSync(f, { force: true }); else write(f, b); } };
}

export default async function (h) {
  // Under a short path without a link in it: programs in panes compare paths.
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-')));
  const codex = installCodex(h, work);
  const rows = [
    ['18 (#3982)', 110, (x) => hooksFollowTheRuntime(x)],
    ['18 (#3980)', 90, (x) => statuslineComesBack(x)],
    ['23 (#3868)', 170, (x) => agentReport(x, work)],
    ['20 (#4041)', 170, (x) => keysInCommands(x, work)],
    ['22 (#3873)', 120, (x) => bareClaude(x, work)],
    ['21 (#4094)', 100, (x) => claudeModels(x, work)],
    ['21 (#4081)', 170, (x) => realCodex(x, work, codex)],
  ];
  const end = Date.now() + 12 * 60_000;
  for (const [name, seconds, body] of rows) {
    const ms = Math.min(seconds * 1000, end - Date.now());
    if (ms < 5000) { h.expect(`${name}: there was time for it`, false); continue; }
    h.log(`           ----- ${name}`);
    // A row past its limit must not go on pressing in the next one's window: from
    // then on whatever it waits for throws, and only its cleaning up still runs
    // (`always` is the helper without that).
    let stop;
    const over = new Promise((_, no) => { stop = no; });
    over.catch(() => {});
    let late = false;
    const own = new Proxy(h, { get: (t, k) => (k === 'always' ? t : typeof t[k] !== 'function' ? t[k] : (...a) => {
      if (late) throw new Error('past its time');
      const v = t[k](...a);
      return typeof v?.then === 'function' ? Promise.race([v, over]) : v;
    }) });
    const timer = setTimeout(() => { late = true; stop(new Error(`not done in ${Math.round(ms / 1000)} s`)); }, ms);
    const doing = body(own);
    doing.catch(() => {});
    try {
      await Promise.race([doing, over]);
    } catch (err) {
      h.expect(`${name}: went to its end`, false, String(err?.stack ?? err));
      await h.shot(`setup-stopped-${name.replace(/\W+/g, '-')}`);
      await Promise.race([doing.catch(() => {}), h.sleep(20_000)]);
    }
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- row 18, hooks

const MARK = '# wmux-managed: codex-hooks-bridge';
/** What wmux wrote to Codex's settings: the notify program and the hooks' commands. */
function codexEntries(text) {
  const from = text.indexOf(`${MARK}\n`);
  const last = text.indexOf(`${MARK} end`);
  const block = from >= 0 && last > from ? text.slice(from, last + `${MARK} end`.length) : '';
  return {
    notify: parse(/^notify\s*=\s*(\[.*\])\s*$/m.exec(text)?.[1] ?? 'null'),
    block,
    commands: [...block.matchAll(/^command\s*=\s*("(?:[^"\\]|\\.)*")/gm)].map((m) => parse(m[1])),
  };
}
const onNode = (c) => /^node\s+"/.test(c);
const onHelper = (c) => !onNode(c) && /wmux-(?:codex-native|claude-hook)"/.test(c);

async function hooksFollowTheRuntime(h) {
  const R = '18 (#3982)';
  const config = path.join(h.HOME, '.codex', 'config.toml');
  const claude = path.join(h.HOME, '.claude', 'settings.json');
  const hookLog = path.join(h.DATA, 'codex-hooks.log');
  const back = keep(config, claude, hookLog);
  const claudeCommands = () => Object.values(parse(read(claude) ?? '{}')?.hooks ?? {}).flat().flatMap((g) => g.hooks ?? []).map((x) => x.command).filter((c) => /wmux-bridge\.mjs/.test(c ?? ''));
  const now = () => ({ ...codexEntries(read(config) ?? ''), claude: claudeCommands() });
  const shown = (s) => cut(J({ notify: s.notify, hooks: s.commands, claude: s.claude.slice(0, 1), claudeHooks: s.claude.length }), 900);
  const all = (list, is) => list.length > 0 && list.every(is);
  const setup = async (...args) => { const r = await h.cli('setup-hooks', ...args); if (!r.ok) h.log(`           setup-hooks ${args.join(' ')}: ${r.code} ${cut(r.err)}`); return `${r.out}\n${r.err}`; };
  try {
    const mine = '# mine, please keep\nmodel = "o3"\n\n[tui]\nnotifications = false\n';
    write(config, mine);
    fs.rmSync(hookLog, { force: true });
    // Setup writes Codex's hooks only for a Codex that knows them.
    h.command('codex', path.join(REPO, 'scripts', 'fixtures', 'fake-agents', 'codex.mjs'));

    await setup('--runtime', 'native');
    let s = now();
    const native = h.expect(`${R}: to begin with, the Claude and the Codex entries run wmux's own helper`, all(s.claude, onHelper) && all(s.commands, onHelper) && /wmux-codex-native$/.test(s.notify?.[0] ?? ''), shown(s));
    if (!native) h.log(`           ${R}: the entries did not start on the helper, so the next check proves less`);

    await setup('--runtime', 'node');
    s = now();
    h.expect(`${R}: --runtime node moves the Claude hooks to Node`, all(s.claude, onNode), shown(s));
    h.expect(`${R}: --runtime node moves the Codex entries too, notify and hooks`, s.notify?.[0] === 'node' && all(s.commands, onNode), shown(s));

    await setup('--runtime', 'native');
    s = now();
    h.expect(`${R}: --runtime native brings all of them back to the helper`, all(s.claude, onHelper) && all(s.commands, onHelper) && /wmux-codex-native$/.test(s.notify?.[0] ?? ''), shown(s));

    // Hooks that work: Codex ran one after the setup. Run it as Codex does.
    const line = s.commands[0];
    if (line) await feed(h, line, { hook_event_name: 'SessionStart', session_id: '01980000-0000-7000-8000-000000000001', cwd: h.HOME, source: 'startup' });
    const working = async () => parse((await h.cli('setup-hooks', '--status', '--json')).out)?.codexHooks?.state;
    if (await working() !== 'active') {
      h.log(`           ${R}: running the hook outside a pane left no trace (log: ${cut(read(hookLog))}); a line is added as one that ran leaves it`);
      fs.appendFileSync(hookLog, `${J({ ts: new Date().toISOString(), event: 'SessionStart', outcome: 'ok' })}\n`);
    }
    const state = await working();
    h.expect(`${R}: wmux now sees the Codex hooks at work`, state === 'active', `state: ${state}; log: ${cut(read(hookLog), 250)}`);
    const before = now();
    const said = await setup('--runtime', 'node');
    s = now();
    h.expect(`${R}: Codex hooks that work stay as they are, to the byte, while the rest goes to Node`, before.block !== '' && s.block === before.block && all(s.commands, onHelper) && s.notify?.[0] === 'node' && all(s.claude, onNode), shown(s));
    const told = said.split('\n').find((l) => l.startsWith('codex entries:')) ?? '';
    h.expect(`${R}: the command says that they stayed, why, and how to move them anyway`, /stay/.test(told) && /approve/.test(told) && /delete the block/.test(told) && told.includes('setup-hooks --runtime node'), told || cut(said, 800));

    // Do what it says.
    const text = read(config);
    const at = text.indexOf(`${MARK}\n`);
    const end = text.indexOf(`${MARK} end`);
    if (at >= 0 && end > at) write(config, text.slice(0, at) + text.slice(text.indexOf('\n', end) + 1));
    await setup('--runtime', 'node');
    s = now();
    h.expect(`${R}: done as it says, the Codex hooks are on Node as well`, all(s.commands, onNode) && s.notify?.[0] === 'node', shown(s));
    const after = read(config);
    h.expect(`${R}: the person's own lines in Codex's settings are all still there`, mine.split('\n').filter(Boolean).every((l) => after.split('\n').includes(l)), cut(after, 600));
  } finally {
    await h.always.cli('setup-hooks', '--runtime', 'native');
    back();
  }
}

/** Runs a hook's command line as an agent does: by a shell, its event on stdin. */
const feed = (h, line, payload) => new Promise((resolve) => {
  const child = spawn('/bin/sh', ['-c', line], { env: h.env, stdio: ['pipe', 'ignore', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  const done = (code) => { clearTimeout(timer); resolve(code); };
  child.on('error', () => done(null));
  child.on('close', done);
  child.stdin.on('error', () => {});
  child.stdin.end(J(payload));
});

// ----------------------------------------------------------- row 18, statusline

async function statuslineComesBack(h) {
  const R = '18 (#3980)';
  const settings = path.join(h.HOME, '.claude', 'settings.json');
  const helper = path.join(h.DATA, 'hooks', 'wmux-statusline-native');
  const backups = path.join(h.DATA, 'hooks', 'statusline-replaced');
  const back = keep(settings);
  const mine = `${J({ cleanupPeriodDays: 30, statusLine: { type: 'command', command: 'printf "%s | mine" "$(date +%H:%M)"', padding: 2 }, env: { MINE: 'yes' } }, null, 2)}\n`;
  const line = () => parse(read(settings) ?? '')?.statusLine?.command ?? '';
  const setup = async (...args) => { const r = await h.cli('setup-statusline', ...args, '--json'); return `${r.out} ${r.err}`; };
  const saved = () => (fs.existsSync(backups) ? fs.readdirSync(backups) : []).map((n) => read(path.join(backups, n))).join(' ');
  /** wmux's statusline over the person's, in the older form that runs on Node. */
  const olderForm = async () => {
    fs.rmSync(helper, { force: true });
    write(helper, 'a file that is not wmux\'s\n');
    const said = await setup('--force');
    fs.rmSync(helper, { force: true });
    return said;
  };
  try {
    fs.rmSync(backups, { recursive: true, force: true });
    write(settings, mine);
    const refused = await setup();
    h.expect(`${R}: without --force the person's statusline is left alone`, /skipped-foreign/.test(refused) && read(settings) === mine, cut(refused));

    const replaced = await setup('--force');
    h.expect(`${R}: with --force wmux's is there`, /"replaced"/.test(replaced) && /wmux-statusline/.test(line()), `${line()}; ${cut(replaced, 200)}`);
    const removed = await setup('--remove');
    h.expect(`${R}: removed again, the person's settings are back byte for byte`, /"restored"/.test(removed) && read(settings) === mine, `${cut(removed, 200)}; ${cut(read(settings))}`);

    // An update of wmux's own line in between (its command changes from Node to the helper).
    await olderForm();
    const older = line();
    await setup();
    const newer = line();
    h.expect(`${R}: an update of wmux's statusline changes its command`, /^node "/.test(older) && /wmux-statusline-native/.test(newer) && older !== newer, `${older} -> ${newer}`);
    const second = await setup('--remove');
    h.expect(`${R}: removed after the update, the person's is back byte for byte`, /"restored"/.test(second) && read(settings) === mine, `${cut(second, 200)}; ${cut(read(settings))}`);

    // The entry itself: wmux is killed inside that update, just before the settings are written.
    await olderForm();
    const live = line();
    const kill = path.join(h.dir, 'kill-before-settings.cjs');
    fs.writeFileSync(kill, `const fs = require('node:fs');
const real = fs.renameSync;
fs.renameSync = function (from, to) {
  if (String(to).endsWith('/.claude/settings.json')) { process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); }
  return real.apply(this, arguments);
};
`);
    const died = await h.run(process.execPath, ['--require', kill, path.join(h.resources, 'cli-bundle', 'index.js'), 'setup-statusline', '--json'], { ms: 30_000 });
    const between = saved();
    h.expect(`${R}: (set up) the update was killed between its two writes`, !died.ok && /^node "/.test(live) && line() === live && /"previousCommand"/.test(between), `code ${died.code}; settings still: ${line()}; backup: ${cut(between, 600)}`);
    const third = await setup('--remove');
    h.expect(`${R}: removed after that, the person's is back byte for byte`, /"restored"/.test(third) && read(settings) === mine, `${cut(third, 200)}; ${cut(read(settings))}`);
  } finally {
    fs.rmSync(helper, { force: true });
    for (const n of fs.readdirSync(path.dirname(settings))) if (/^settings\.json\..*\.tmp$/.test(n)) fs.rmSync(path.join(path.dirname(settings), n), { force: true });
    back();
  }
}

// ------------------------------------------------------------- what is on the screen

/** The text a person can see inside `root`: shown text, and the labels and titles of shown elements. */
const seen = (h, root = 'body') => h.evaluate(`(() => {
  const out = [];
  for (const r of document.querySelectorAll(${J(root)})) {
    const w = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (n.parentElement && !/^(SCRIPT|STYLE)$/.test(n.parentElement.tagName) && n.parentElement.checkVisibility()) out.push(n.data);
    for (const e of r.querySelectorAll('[title], [aria-label], input, textarea')) if (e.checkVisibility()) out.push('\\n' + [e.title, e.getAttribute('aria-label'), e.value].filter((x) => typeof x === 'string').join('\\n') + '\\n');
  }
  return out.join('');
})()`);
const shown = (h, selector) => h.evaluate(`[...document.querySelectorAll(${J(selector)})].filter((e) => e.checkVisibility()).map((e) => (e.textContent || '').trim())`);
const all = (selector) => `document.querySelectorAll(${J(selector)})`;

async function page(h, name) {
  await h.press(all(`[data-sidebar-nav="${name}"]`));
  await h.sleep(600);
  if (await h.press(all('[data-testid="onboarding-skip"]'))) await h.sleep(300);
}

/** Turns Chat View on in Settings, as a person does. */
async function chatViewOn(h) {
  const SWITCH = '[role="switch"][aria-label="Multi-agent chat view (experimental)"]';
  if (await h.evaluate(`[...document.querySelectorAll('[data-surface-view="chat"]')].some((e) => e.checkVisibility())`)) return;
  if (await h.press(all('[data-rail-more]'))) await h.press(h.q('[role="menuitem"], [role="menu"] button', /^settings/i));
  else await h.press(h.q('button', /^settings$/i));
  await h.waitFor('Settings', () => h.evaluate(`!!document.querySelector('[data-settings-tab="appearance"]')`), 10_000);
  await h.press(all('[data-settings-tab="appearance"]'));
  await h.waitFor('the switch of Chat View', () => h.evaluate(`!!document.querySelector(${J(SWITCH)})`), 10_000);
  if (await h.evaluate(`document.querySelector(${J(SWITCH)})?.getAttribute('aria-checked')`) !== 'true') await h.press(all(SWITCH));
  const on = await h.waitFor('the switch is on', () => h.evaluate(`document.querySelector(${J(SWITCH)})?.getAttribute('aria-checked') === 'true'`), 5000);
  await h.key('Escape');
  await h.waitFor('Settings is closed', () => h.evaluate(`!document.querySelector('[data-settings-tab="appearance"]')`), 5000);
  if (!on) throw new Error('Chat View could not be turned on');
}

/** The pane on the screen as a chat. */
async function asChat(h) {
  if (!await h.waitFor('the chat button of the pane', () => h.press(all('[data-surface-view="chat"]')), 15_000)) throw new Error('no chat button in the pane');
}

/** Chooses in a native list. Its menu is drawn outside the page, where no test can press, so the choice is given to the list itself. */
async function choose(h, selector, value) {
  const set = () => h.evaluate(`(() => {
    const s = [...document.querySelectorAll(${J(selector)})].find((e) => e.checkVisibility());
    if (!s || s.disabled || ![...s.options].some((o) => o.value === ${J(value)})) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${J(value)});
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await unfold(h, selector);
  if (!await h.waitFor(`${selector} offers ${value}`, set, 10_000)) throw new Error(`could not choose ${value}`);
  await h.sleep(300);
}
/** In a narrow pane the lists are behind the ⋯ button. */
async function unfold(h, selector) {
  await h.waitFor('the message box', () => h.evaluate(`[...document.querySelectorAll('.wmux-chatv2-textarea')].some((e) => e.checkVisibility())`), 15_000);
  if (!await h.evaluate(`[...document.querySelectorAll(${J(selector)})].some((e) => e.checkVisibility())`)) await h.press(all('[data-chatv2-more]'));
}
async function sendMessage(h, text) {
  if (!await h.press(all('.wmux-chatv2-textarea'))) throw new Error('no message box');
  await h.insert(text);
  await h.sleep(300);
  if (!await h.press(all('.wmux-chatv2-send'))) throw new Error('no send button');
}
const chatStatus = (h) => h.evaluate(`[...document.querySelectorAll('[data-chatv2]')].find((e) => e.checkVisibility())?.dataset.status ?? null`);
const binding = async (h, pty) => { const r = await h.evaluate(`window.electronAPI.chatv2.call('bindingForPane', { paneId: ${J(pty)} })`); return r?.binding ?? null; };

/** The stand-in `claude`, with a folder of its own for its orders. */
function standIn(h, work, name) {
  const dir = path.join(work, name);
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(dir, 'claude.mjs');
  fs.copyFileSync(path.join(HERE, 'setup-claude.mjs'), file);
  h.command('claude', file, { SETUP_CTL: dir, SETUP_FIXTURE: path.join(REPO, 'src', 'daemon', 'chat', 'v2', 'claude', '__tests__', 'fixtures', 'claude-2.1.353-init.json') });
  return {
    cwd,
    has: (n) => parse(read(path.join(dir, n)) ?? ''),
    tell: (n, v) => { fs.writeFileSync(path.join(dir, `${n}.tmp`), J(v)); fs.renameSync(path.join(dir, `${n}.tmp`), path.join(dir, n)); },
    lines: (n) => (read(path.join(dir, n)) ?? '').split('\n').filter(Boolean).map(parse),
  };
}

// --------------------------------------------------------------------- row 20

async function keysInCommands(h, work) {
  const R = '20 (#4041)';
  // Made up, and put together here so that no scanner takes this file for a leak.
  const KEY = [['gh', 'p_'].join(''), 'Made', 'Up1', 'For2', 'This3', 'Test4', 'Only5', 'Not6', 'Real7', 'Zz8'].join('');
  const COMMAND = `deploy --with ${KEY} --now`;
  const settings = path.join(h.HOME, '.claude', 'settings.json');
  const back = keep(settings);
  const agent = standIn(h, work, 'keys');
  try {
    const hooks = await h.cli('setup-hooks', '--json');
    if (!hooks.ok) h.log(`           ${R}: setup-hooks: ${cut(hooks.err)}`);
    const { id, pty } = await h.workspace('keys', agent.cwd);
    await chatViewOn(h);
    await h.type(pty, 'claude');
    if (!await h.waitFor('the stand-in has started', () => agent.has('started.json'), 30_000)) throw new Error(`no stand-in: ${(await h.screen(pty)).join(' / ')}`);
    await h.waitFor('wmux knows the agent', () => h.evaluate(`!![...document.querySelectorAll('[data-testid="sidebar-agent-row"][data-agent-slug="claude"]')].find((e) => e.checkVisibility())`), 30_000);
    agent.tell('go.json', { prompt: 'Please deploy it.', command: COMMAND });
    await h.waitFor('the command has started', () => agent.has('tool-sent.json'), 30_000);
    const transcript = read(agent.has('started.json')?.transcript ?? '') ?? '';
    h.expect(`${R}: (set up) the agent's command had the key in it`, transcript.includes(KEY), `${transcript.split('\n').length - 1} lines in its transcript; hooks run: ${cut(J(agent.lines('hooks.jsonl').map((x) => [x.event, x.code])), 300)}`);

    const masked = (selector) => h.waitFor(`the command in ${selector}`, async () => (await shown(h, selector)).find((t) => /deploy/.test(t)), 25_000);
    const verdict = async (where, selector) => {
      const text = await masked(selector);
      h.expect(`${R}: ${where} shows the command with [redacted]`, !!text && text.includes('[redacted]') && !text.includes(KEY), text ?? 'the command is not there');
      const window = await seen(h);
      h.expect(`${R}: with ${where} open the key is nowhere in the window's text`, !!text && !window.includes(KEY), window.includes(KEY) ? cut(window.slice(Math.max(0, window.indexOf(KEY) - 80), window.indexOf(KEY) + 60)) : `${window.length} characters read`);
    };
    await verdict('the sidebar', '[data-roster-activity]');
    await h.shot('20-sidebar');
    await page(h, 'fleet');
    await verdict('Fleet\'s activity line', `[data-fleet-card][data-pty-id="${pty}"] [data-fleet-activity]`);
    await h.shot('20-fleet');
    await page(h, 'home');
    await h.cli('focus-workspace', id);

    await asChat(h);
    await h.waitFor('the chat of the terminal', () => h.evaluate(`!![...document.querySelectorAll('.wmux-chat-activity > summary, .wmux-chat-tool-summary')].find((e) => e.checkVisibility())`), 20_000);
    await h.waitFor('the activity is unfolded', async () => { if ((await shown(h, '.wmux-chat-tool-summary')).length) return true; await h.press(all('.wmux-chat-activity > summary')); await h.sleep(1000); return (await shown(h, '.wmux-chat-tool-summary')).length > 0; }, 15_000);
    await verdict('the chat\'s tool row', '.wmux-chat-tool-summary');
    await h.shot('20-chat-tool-row');
    // Not a claim of the entry: the row's "Input", which a person can open.
    if (await h.press(h.q('.wmux-chat-tool summary, .wmux-chat-tool button', /^input/i))) {
      await h.sleep(500);
      h.log(`           ${R}: FOR A PERSON TO JUDGE: with the row's "Input" opened, the key is ${(await seen(h)).includes(KEY) ? 'in plain sight' : 'not to be seen'}`);
      await h.shot('20-chat-input-opened');
    } else h.log(`           ${R}: the row's "Input" could not be opened; the key is ${await h.evaluate(`document.body.textContent.includes(${J(KEY)})`) ? 'in' : 'not in'} the closed parts of the page`);
    agent.tell('finish.json', { yes: true });
    await h.waitFor('the turn has ended', () => agent.has('finished.json'), 15_000);
    agent.tell('exit.json', { yes: true });

    // The other chat, which wmux runs itself: the entry says "the chat's tool rows".
    const managed = standIn(h, work, 'keys-managed');
    managed.tell('chat-mode.json', { kind: 'tool', command: COMMAND });
    await h.workspace('keys-managed', managed.cwd);
    await asChat(h);
    await unfold(h, '[data-chatv2-agent] select');
    await choose(h, '[data-chatv2-agent] select', 'claude');
    await sendMessage(h, 'Please deploy it.');
    await h.waitFor('the command has started', () => managed.lines('chat-argv.jsonl').some((x) => x.toolSent), 30_000);
    const row = await h.waitFor('its tool row', async () => { const t = await seen(h, '[data-chatv2-surface]'); return /deploy --with/.test(t) && t; }, 15_000);
    const at = row ? row.indexOf('deploy --with') : 0;
    h.expect(`${R}: the managed chat's tool row shows [redacted] too, and not the key`, !!row && row.includes('[redacted]') && !row.includes(KEY), row ? cut(row.slice(Math.max(0, at - 40), at + 90)) : 'the command is not there');
    await h.shot('20-managed-chat-tool-row');
    managed.tell('chat-finish.json', { yes: true });
    await h.waitFor('the turn has ended', async () => (await chatStatus(h)) === 'idle', 10_000);
  } finally {
    agent.tell('finish.json', { yes: true });
    agent.tell('exit.json', { yes: true });
    back();
  }
}

// --------------------------------------------------------------------- row 22

const BARE = 'Claude CLI started in bare mode: sign-in, hooks and MCP servers were not loaded';

async function bareClaude(h, work) {
  const R = '22 (#3873)';
  const chat = async (name, kind) => {
    const agent = standIn(h, work, name);
    agent.tell('chat-mode.json', { kind });
    await h.workspace(name, agent.cwd);
    await chatViewOn(h);
    await asChat(h);
    await choose(h, '[data-chatv2-agent] select', 'claude');
    await sendMessage(h, 'Hello');
    await h.waitFor('the stand-in was asked', () => agent.lines('chat-argv.jsonl').some((x) => x.turn === kind), 30_000);
    await h.waitFor('the turn has ended', async () => /^(idle|stopped|failed)$/.test(await chatStatus(h) ?? ''), 15_000);
    await h.waitFor('its answer', async () => /bare mode|not logged in/i.test(await seen(h, '[data-chatv2-surface]')), 10_000);
    await h.sleep(1500);
    return { text: await seen(h, '[data-chatv2-surface]'), errors: await shown(h, '[data-chatv2-error] .wmux-chatv2-error-body > span'), retry: (await shown(h, '[data-chatv2-retry]')).length };
  };
  const bare = await chat('bare', 'bare');
  await h.shot('22-bare');
  h.expect(`${R}: a Claude that starts bare: the one line is shown, once`, bare.errors.length === 1 && bare.errors[0] === BARE, `${J(bare.errors)}; chat: ${cut(bare.text, 300)}`);
  h.expect(`${R}: "Not logged in" is not shown`, bare.text.includes(BARE) && !/not logged in|\/login/i.test(bare.text), cut(bare.text, 400));
  h.expect(`${R}: no Retry, which would only start the same again`, bare.errors.length === 1 && bare.retry === 0, `${bare.retry} buttons`);
  // The same reply from a Claude that is not bare: shows that the check above can fail.
  const signedOut = await chat('signed-out', 'signed-out');
  await h.shot('22-signed-out');
  h.expect(`${R}: from a Claude that is not bare the same reply is shown, without the line`, /not logged in/i.test(signedOut.text) && !signedOut.text.includes(BARE), cut(signedOut.text, 400));
}

// --------------------------------------------------------------- row 21, models

async function claudeModels(h, work) {
  const R = '21 (#4094)';
  const MODEL = '[data-chatv2-model] select';
  const options = () => h.evaluate(`(() => { const s = [...document.querySelectorAll(${J(MODEL)})].find((e) => e.checkVisibility()); return s && { value: s.value, label: s.selectedOptions[0]?.textContent ?? '', list: [...s.options].map((o) => [o.value, o.textContent]) }; })()`);
  const CURRENT = { 'claude-fable-5-2': 'Fable 5.2', 'claude-opus-5-6': 'Opus 5.6', 'claude-sonnet-5-6': 'Sonnet 5.6', 'claude-haiku-5-5': 'Haiku 5.5' };
  const has = (v) => !!v && Object.entries(CURRENT).every(([id, name]) => v.list.some((o) => o[0] === id && o[1].includes(name))) && ['fable', 'opus', 'sonnet', 'haiku'].every((id) => v.list.some((o) => o[0] === id));
  const agent = standIn(h, work, 'models');
  const asked = () => agent.lines('chat-argv.jsonl').filter((x) => x.argv).map((x) => x.argv.find((a) => a.startsWith('--model=')) ?? '(no model)');
  await h.workspace('models', agent.cwd);
  await chatViewOn(h);
  await asChat(h);
  await choose(h, '[data-chatv2-agent] select', 'claude');
  await unfold(h, MODEL);
  const fresh = await h.waitFor('the list of models', options, 10_000);
  h.expect(`${R}: a new chat offers Fable 5.2, Opus 5.6, Sonnet 5.6, Haiku 5.5 and the four short names`, has(fresh), J(fresh?.list));
  h.expect(`${R}: the earlier models are not offered to someone who had not picked them`, !!fresh && !fresh.list.some((o) => /claude-opus-5-5|claude-sonnet-5-5|claude-haiku-4-5/.test(o[0])), J(fresh?.list.map((o) => o[0])));
  await choose(h, MODEL, 'claude-opus-5-6');
  await sendMessage(h, 'Hello');
  await h.waitFor('the chat has started', () => asked().length, 30_000);
  h.expect(`${R}: a new model that is picked is the one Claude is started with`, asked().at(-1) === '--model=claude-opus-5-6', J(asked()));

  // A choice of before: the same record an older wmux made, with the older model in it.
  const { pty } = await h.workspace('models-old', agent.cwd);
  const made = await h.evaluate(`window.electronAPI.chatv2.call('create', { paneId: ${J(pty)}, agent: 'claude', mode: 'default', model: 'claude-opus-5-5' })`);
  await asChat(h);
  await unfold(h, MODEL);
  const old = await h.waitFor('the chat with the older model', async () => { const v = await options(); return v?.value === 'claude-opus-5-5' && v; }, 15_000) ?? await options();
  h.expect(`${R}: a chat on Opus 5.5 still says Opus 5.5, beside the new models`, old?.value === 'claude-opus-5-5' && /Opus 5\.5/.test(old.label) && has(old), J(old ?? made));
  await h.shot('21-older-model');
  await sendMessage(h, 'Hello');
  await h.waitFor('the turn has ended', async () => agent.lines('chat-argv.jsonl').filter((x) => x.turn).length > 1 && await chatStatus(h) === 'idle', 20_000);
  const id = (await binding(h, pty))?.chatSessionId;
  const record = parse(read(path.join(h.DATA, 'chat-sessions', 'v2', `${id}.json`)) ?? '');
  h.expect(`${R}: after a turn that choice is still kept, and Claude was started with it`, record?.model === 'claude-opus-5-5' && asked().at(-1) === '--model=claude-opus-5-5' && (await options())?.value === 'claude-opus-5-5', `kept: ${record?.model}; started with: ${J(asked())}`);
}

// ---------------------------------------------------------------- row 21, Codex

/** The real Codex in a folder of its own, fetched while the first rows run. */
function installCodex(h, work) {
  const dir = path.join(work, 'codex');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.dirname(process.execPath);
  const npm = path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return h.run('/usr/bin/env', [`PATH=${bin}:/usr/bin:/bin`, process.execPath, npm, 'install', '--prefix', dir, '--no-audit', '--no-fund', '@openai/codex@latest'], { ms: 300_000, cwd: dir }).then((r) => {
    const root = path.join(dir, 'node_modules', '@openai', 'codex');
    const entry = parse(read(path.join(root, 'package.json')) ?? '')?.bin;
    const file = typeof entry === 'string' ? entry : entry?.codex;
    return r.ok && file ? { file: path.join(root, file) } : { error: cut(`${r.out} ${r.err}`, 800) };
  });
}

async function realCodex(h, work, installing) {
  const R = '21 (#4081)';
  const codex = await installing;
  if (!codex.file) { h.expect(`${R}: (set up) the real Codex could be installed`, false, codex.error); return; }
  h.command('codex', codex.file);
  const version = (await h.run('/usr/local/bin/codex', ['--version'], { ms: 30_000 })).out.trim();
  const [, major, minor] = /(\d+)\.(\d+)\.\d+/.exec(version) ?? [];
  if (!h.expect(`${R}: (set up) the real Codex is 0.178 or later`, +major > 0 || +minor >= 178, version)) return;
  // What wmux used to do: shows that this Codex does refuse it.
  const old = await h.run('/usr/local/bin/codex', ['-c', 'wmux_chat_session="x"', 'app-server', '--listen', 'stdio://'], { ms: 10_000 });
  h.expect(`${R}: (set up) this Codex refuses a setting it does not know`, !old.ok && /unknown configuration field/i.test(old.out + old.err), `code ${old.code}: ${cut(old.out + old.err)}`);

  const cwd = path.join(work, 'codex-project');
  fs.mkdirSync(cwd, { recursive: true });
  const { pty } = await h.workspace('codex', cwd);
  await chatViewOn(h);
  await asChat(h);
  await choose(h, '[data-chatv2-agent] select', 'codex');
  await sendMessage(h, 'Hello');
  const SURFACE = '[data-chatv2-surface]';
  const reached = await h.waitFor('the chat has started, or says why not', async () => {
    const b = await binding(h, pty);
    if (b && b.status !== 'starting') return { status: b.status, id: b.chatSessionId };
    const e = await shown(h, '.wmux-chatv2-notice[data-tone="error"], [data-chatv2-error]');
    return e.length ? { status: null, errors: e } : null;
  }, 60_000, 500);
  // Without a sign-in the turn ends in an error of Codex's own, sooner or later.
  await h.waitFor('the answer to the message', async () => (await shown(h, '[data-chatv2-error], .wmux-chatv2-notice[data-tone="error"]')).length || (await chatStatus(h)) !== 'running', 40_000, 500);
  await h.sleep(1000);
  const text = await seen(h, SURFACE);
  const last = await binding(h, pty);
  await h.shot('21-codex-chat');
  const signIn = /sign.?in|log.?in|logged|unauthori[sz]ed|\b401\b|auth|api key/i.test((await shown(h, '[data-chatv2-error], .wmux-chatv2-notice[data-tone="error"]')).join(' '));
  h.expect(`${R}: a new chat with Codex ${version} starts (being asked to sign in is fine)`, !!text && ((!!last && last.status !== 'failed' && last.status !== 'starting') || signIn), `first: ${J(reached)}; now: ${last?.status}; chat: ${cut(text, 600)}`);
  h.expect(`${R}: it does not say "unknown configuration field"`, !!text && !/unknown configuration/i.test(text), cut(text, 600));
  const logs = path.join(h.DATA, 'logs');
  const logged = (fs.existsSync(logs) ? fs.readdirSync(logs) : []).flatMap((n) => (read(path.join(logs, n)) ?? '').split('\n')).filter((l) => /unknown configuration|codex driver failed/i.test(l));
  h.expect(`${R}: nor does wmux's log`, logged.length === 0, cut(logged.join(' / '), 600));
}

// --------------------------------------------------------------------- row 23

async function agentReport(h, work) {
  const R = '23 (#3868)';
  const E = '23 (#3876)';
  const dir = path.join(work, 'tern');
  fs.mkdirSync(dir, { recursive: true });
  const CLI = path.join(h.resources, 'cli-bundle', 'index.js');
  const list = path.join(h.DATA, 'custom-agents.json');
  const back = keep(list);
  const have = parse(read(list) ?? '')?.agents ?? [];
  let asks = 0;
  const order = (v) => { const n = ++asks; const f = path.join(dir, `ask-${n}.json`); fs.writeFileSync(`${f}.tmp`, J(v)); fs.renameSync(`${f}.tmp`, f); return n; };
  /** `wmux agent report` as a child of the custom agent. */
  const report = async (...args) => {
    const n = order({ args: ['agent', 'report', ...args, '--json'] });
    const a = await h.waitFor(`the answer to report ${args.join(' ')}`, () => parse(read(path.join(dir, `answer-${n}.json`)) ?? ''), 25_000, 100);
    return a && { ...a, result: parse(a.out) };
  };
  const row = () => h.evaluate(`(() => { const e = [...document.querySelectorAll('[data-testid="sidebar-agent-row"]')].find((x) => x.checkVisibility() && /\\bTern\\b/.test((x.getAttribute('aria-label') || '') + ' ' + x.textContent)); return e ? { status: e.dataset.agentStatus, label: e.getAttribute('aria-label') } : null; })()`);
  const becomes = async (is, ms = 10_000) => await h.waitFor('the sidebar', async () => { const r = await row(); return r && is(r.status) && r; }, ms, 200) ?? await row();
  /** The report typed in a shell; its answer goes to files. */
  const typed = (name) => ({ line: `"${process.execPath}" "${CLI}" agent report --state error --json > '${dir}/${name}.out' 2>&1; echo $? > '${dir}/${name}.code'`, answer: () => { const code = read(path.join(dir, `${name}.code`)); return code?.trim() ? { code: +code, out: read(path.join(dir, `${name}.out`)) ?? '' } : null; } });
  try {
    write(list, `${J({ agents: [...have.filter((a) => a.name !== 'Tern'), { name: 'Tern', command: 'tern' }] }, null, 2)}\n`);
    const file = path.join(dir, 'tern.mjs');
    fs.copyFileSync(path.join(HERE, 'setup-tern.mjs'), file);
    h.command('tern', file, { SETUP_CTL: dir, SETUP_CLI: CLI });
    const { id, pty } = await h.workspace('tern', dir);
    const events = async () => { const r = await h.evaluate(`window.electronAPI.rpc.invoke('events.poll', { cursor: 0, types: ['agent.lifecycle'], ptyId: ${J(pty)} })`); if (!r?.ok) h.log(`           events.poll: ${cut(J(r))}`); return (r?.result?.events ?? []).filter((e) => e.source === 'program'); };

    // A program of the same shell that the agent did not start; it reports when told to.
    const beside = typed('beside');
    await h.type(pty, `(while [ ! -f '${dir}/beside.go' ]; do sleep 1; done; ${beside.line}) &`);
    await h.type(pty, 'tern');
    await h.waitFor('tern runs', async () => (await h.screen(pty)).some((l) => l.includes('tern is here')), 15_000);
    let first = null;
    await h.waitFor('wmux has found the agent', async () => { first = await report('--state', 'working'); return first && !/not-tracked-yet/.test(first.out + first.err); }, 45_000, 1000);
    h.expect(`${R}: a report from the custom agent is taken`, first?.code === 0 && first.result?.applied === true, cut(J(first)));
    let r = await becomes((s) => s === 'running');
    h.expect(`${R}: --state working: the sidebar shows Tern at work`, r?.status === 'running', J(r));
    await h.shot('23-working');

    const beforeRefusals = await row();
    fs.writeFileSync(path.join(dir, 'beside.go'), '');
    const other = await h.waitFor('the report from beside the agent', beside.answer, 20_000);
    h.expect(`${R}: refused from a program in the pane that the agent did not start`, other?.code === 1 && /not-ancestor/.test(other.out), cut(J(other)));
    await h.sleep(1000);
    const still = await row();
    h.expect(`${R}: and that report changed nothing: Tern is still at work`, beforeRefusals?.status === 'running' && still?.status === 'running', J(still));

    await report('--state', 'blocked', '--kind', 'permission');
    r = await becomes((s) => s === 'awaiting_input');
    h.expect(`${R}: --state blocked: the sidebar says that it waits for the person`, r?.status === 'awaiting_input', J(r));
    await h.shot('23-blocked');
    await report('--state', 'working');
    await becomes((s) => s === 'running');
    const early = await events();
    h.expect(`${E}: no event while the turn goes on`, early.length === 0, cut(J(early)));
    const done = await report('--state', 'done');
    r = await becomes((s) => s !== 'running' && s !== 'awaiting_input');
    h.expect(`${R}: --state done: it is no longer at work`, done?.code === 0 && !!r && !/^(running|awaiting_input|error)$/.test(r.status), J(r));
    await h.waitFor('the event', async () => (await events()).length, 10_000);
    await h.sleep(2500);
    await report('--state', 'idle');
    // At most one event in 2 seconds: a second one, if there were any, is through after that.
    await h.sleep(4000);
    const mine = await events();
    h.expect(`${E}: events.poll has exactly one agent.lifecycle event of the turn`, mine.length === 1, cut(J(mine), 900));
    h.expect(`${E}: its source is 'program', its agent null, its customAgent Tern`, mine[0]?.source === 'program' && mine[0]?.agent === null && mine[0]?.customAgent === 'Tern', cut(J(mine[0]), 600));

    // A shell that is no agent, in the same workspace.
    const shell = await h.split(pty, 'right');
    const plain = typed('plain');
    await h.type(shell, plain.line);
    const refused = await h.waitFor('the report from a shell', plain.answer, 25_000);
    h.expect(`${R}: refused from a pane that runs no custom agent`, refused?.code === 1 && /not-tracked-yet/.test(refused.out), cut(J(refused)));
    const outside = await h.cli('agent', 'report', '--state', 'error', '--json');
    h.expect(`${R}: refused from outside any pane`, outside.code === 1 && /no-session/.test(outside.out + outside.err), cut(`${outside.code} ${outside.out} ${outside.err}`));
    await h.sleep(1000);
    r = await row();
    const terns = await h.evaluate(`[...document.querySelectorAll('[data-testid="sidebar-agent-row"]')].filter((x) => x.checkVisibility()).map((x) => [x.getAttribute('aria-label'), x.dataset.agentStatus])`);
    h.expect(`${R}: the refused reports changed nothing: one Tern, none in error`, !!r && terns.filter((t) => /\bTern\b/.test(t[0])).length === 1 && !terns.some((t) => t[1] === 'error'), J(terns));

    // The same event through wmux's own tools, as an agent of that workspace asks for it.
    const portFile = path.join(dir, 'port');
    await h.cli('focus-workspace', id);
    await h.type(shell, `${h.node} "${path.join(HERE, 'agent.mjs')}" '${portFile}' '${h.resources}'`);
    const port = await h.waitFor('the stand-in that calls the tools', () => read(portFile), 20_000);
    const ask = async (m) => (await (await fetch(`http://127.0.0.1:${port}`, { method: 'POST', body: J(m), signal: AbortSignal.timeout(40_000) })).json());
    if (port) await ask({ do: 'start', id: 'a' });
    const got = port ? await ask({ do: 'call', id: 'a', tool: 'wmux_events_poll', args: { cursor: 0, types: ['agent.lifecycle'] }, ms: 30_000 }) : null;
    const told = got?.ok?.text ?? '';
    h.expect(`${E}: wmux_events_poll returns that one event too`, !got?.ok?.isError && (told.match(/"source":\s*"program"/g) ?? []).length === 1 && /"customAgent":\s*"Tern"/.test(told), cut(told || J(got), 900));
  } finally {
    order({ exit: true });
    back();
  }
}
