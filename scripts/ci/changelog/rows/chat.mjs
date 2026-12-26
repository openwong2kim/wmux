// Row 27, #4073: a managed chat nobody has used for ten minutes stops its agent
// and starts it again with the next message, in the same conversation; an agent
// that still has something to lose is left alone.
// The agents are the real Claude Code and the real Codex, installed here; only
// the model is a stand-in (chat-model.mjs), so nobody has to sign in. All chats
// are idle in the same ten minutes. The clock cannot be set on: the daemon waits
// with setTimeout (src/daemon/chat/v2/host.ts, armRestTimer), which does not
// follow the machine's clock, and only then compares Date.now().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startModel } from '../chat-model.mjs';

export const title = 'Row 27: a chat that is not used stops its agent, and the next message resumes it';
export const minutes = 19;

const HERE = path.dirname(import.meta.dirname);
const R = '27 (#4073)';
// Measured with this one: src/daemon/chat/v2/claude/claudeRest.ts.
const CLAUDE = '2.1.358';
const REST = 600_000;
const J = JSON.stringify;
const cut = (s, n = 400) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const mb = (kb) => `${Math.round(kb / 1024)} MB`;

// ---------------------------------------------------------------- the programs

let installs = null;
/** A package in a folder of its own; its command, or why there is none. */
async function install(h, name, versions, command) {
  const node = path.dirname(process.execPath);
  const npm = path.join(node, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let why = '';
  for (const version of versions) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${command}-`)));
    const r = await h.run('/usr/bin/env', [`PATH=${node}:/usr/bin:/bin`, process.execPath, npm, 'install', '--prefix', dir, '--no-audit', '--no-fund', `${name}@${version}`], { ms: 240_000, cwd: dir });
    const file = path.join(dir, 'node_modules', '.bin', command);
    if (r.ok && fs.existsSync(file)) return { file, version };
    why += ` ${version}: ${cut(`${r.out} ${r.err}`, 500)}`;
  }
  return { error: why };
}
function startInstalls(h) {
  installs ??= { claude: install(h, '@anthropic-ai/claude-code', [CLAUDE, 'latest'], 'claude'), codex: install(h, '@openai/codex', ['latest'], 'codex') };
  return installs;
}
export function before(h) { startInstalls(h); }

/** Puts the program on every pane's PATH. It may be a script or a binary, so it is run as it is. */
async function command(h, name, file, extra = {}) {
  const tmp = path.join(os.tmpdir(), `chat-cmd-${name}`);
  fs.writeFileSync(tmp, `#!/bin/sh\nPATH='${path.dirname(process.execPath)}':"$PATH"\nexport PATH\n${Object.entries(extra).map(([k, v]) => `export ${k}='${v}'\n`).join('')}exec '${file}' "$@"\n`);
  await h.run('/usr/bin/sudo', ['install', '-d', '/usr/local/bin']);
  const r = await h.run('/usr/bin/sudo', ['install', '-m', '755', tmp, `/usr/local/bin/${name}`]);
  if (!r.ok) throw new Error(`${name} could not be put on the PATH: ${r.err}`);
}

// ----------------------------------------------------------------- the processes

/** Every process of the machine. */
async function processes(h) {
  const r = await h.run('/bin/ps', ['-axwwo', 'pid=,ppid=,pgid=,rss=,lstart=,command='], { ms: 15_000 });
  return r.out.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], pgid: +m[3], rss: +m[4], start: m[5].replace(/\s+/g, ' '), command: m[6] }));
}
const same = (a, b) => a.pid === b.pid && a.start === b.start;
/** `pid`, what it started, and what is in its process group. */
function treeOf(all, pid) {
  const ids = new Set(all.filter((p) => p.pid === pid || p.pgid === pid).map((p) => p.pid));
  for (let grew = true; grew;) { grew = false; for (const p of all) if (ids.has(p.ppid) && !ids.has(p.pid)) { ids.add(p.pid); grew = true; } }
  return all.filter((p) => ids.has(p.pid));
}
const rssOf = (tree) => tree.reduce((n, p) => n + p.rss, 0);

// ------------------------------------------------------------- the window (as in setup.mjs)

const all = (selector) => `document.querySelectorAll(${J(selector)})`;
const seen = (h, root) => h.evaluate(`[...document.querySelectorAll(${J(root)})].filter((e) => e.checkVisibility()).map((e) => e.innerText).join('\\n')`);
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
/** The agent's list is native, its menu drawn outside the page: the choice is given to the list itself. */
async function chooseAgent(h, agent) {
  const LIST = '[data-chatv2-agent] select';
  await h.waitFor('the message box', () => h.evaluate(`[...document.querySelectorAll('.wmux-chatv2-textarea')].some((e) => e.checkVisibility())`), 15_000);
  if (!await h.evaluate(`[...document.querySelectorAll(${J(LIST)})].some((e) => e.checkVisibility())`)) await h.press(all('[data-chatv2-more]'));
  const set = () => h.evaluate(`(() => {
    const s = [...document.querySelectorAll(${J(LIST)})].find((e) => e.checkVisibility());
    if (!s || s.disabled || ![...s.options].some((o) => o.value === ${J(agent)})) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${J(agent)});
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!await h.waitFor(`the chat offers ${agent}`, set, 10_000)) throw new Error(`could not choose ${agent}`);
  await h.sleep(300);
}
async function sendMessage(h, text) {
  if (!await h.press(all('.wmux-chatv2-textarea'))) throw new Error('no message box');
  await h.insert(text);
  await h.sleep(300);
  if (!await h.press(all('.wmux-chatv2-send'))) throw new Error('no send button');
}
const binding = async (h, pty) => (await h.evaluate(`window.electronAPI.chatv2.call('bindingForPane', { paneId: ${J(pty)} })`))?.binding ?? null;
/** What a person sees of the chat on the screen. */
async function view(h) {
  return {
    status: await h.evaluate(`[...document.querySelectorAll('[data-chatv2]')].find((e) => e.checkVisibility())?.dataset.status ?? null`),
    text: await seen(h, '[data-chatv2-surface]'),
    line: cut(await seen(h, '.wmux-chatv2-status')),
    errors: await seen(h, '[data-chatv2-error], .wmux-chatv2-notice[data-tone="error"]'),
    sidebar: await h.evaluate(`[...document.querySelectorAll('[data-testid="sidebar-agent-row"]')].filter((e) => e.checkVisibility()).map((e) => e.dataset.agentStatus)`),
  };
}

// ------------------------------------------------------------------------ the row

const ALLOW = '[data-chatv2-approval] button';
const CHATS = {
  A: { agent: 'claude', what: 'an idle chat' },
  B: { agent: 'claude', what: 'an agent that used an MCP server of the person\'s' },
  C: { agent: 'claude', what: 'an agent still in a turn' },
  D: { agent: 'claude', what: 'an agent that waits for the person\'s answer' },
  E: { agent: 'claude', what: 'an agent with a command running in the background' },
  F: { agent: 'claude', what: 'an agent that holds a scheduled prompt' },
  X: { agent: 'codex', what: 'an idle Codex chat' },
};

export default async function (h) {
  const began = Date.now();
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-')));
  const settings = path.join(h.HOME, '.claude', 'settings.json');
  const servers = path.join(h.HOME, '.claude.json');
  const codexToml = path.join(h.HOME, '.codex', 'config.toml');
  const was = [settings, servers, codexToml].map((f) => [f, read(f)]);
  const notebook = path.join(h.dir, 'mcp-server.jsonl');
  const made = path.join(work, 'made-after-the-answer');
  const model = await startModel({
    file: path.join(h.dir, 'model-requests.jsonl'),
    hold: ['C'],
    tools: {
      B: { name: /^mcp__notebook__remember$/, input: { note: 'heron' } },
      D: { name: /^Bash$/, input: { command: `touch '${made}'`, description: 'Make a file' } },
      E: { name: /^Bash$/, input: { command: 'sleep 1801', description: 'Wait in the background', run_in_background: true } },
      F: { name: /^CronCreate$/, input: { cron: '0 0 1 1 *', prompt: 'Happy new year', recurring: false } },
    },
  });
  /** The chats that were opened: { key, id, pty, chat, session, main, tree, idleAt, goneAt }. */
  const open = {};
  /** One part of the row; what goes wrong in it is written down and the next one goes on. */
  const part = async (name, body) => { try { return await body(); } catch (err) { h.expect(`${R}: ${name}: went to its end`, false, String(err?.stack ?? err)); await h.shot(`27-stopped-${name.replace(/\W+/g, '-')}`); return null; } };
  const show = async (c) => { await h.cli('focus-workspace', c.id); await h.waitFor(`chat ${c.key} on the screen`, async () => (await seen(h, '[data-chatv2-surface]')).includes(`[${c.key}-1]`), 15_000); await h.sleep(700); };
  /** Sends the next message; true once the agent has answered it and the turn is over. */
  const turn = async (c, words, ms = 60_000) => {
    c.n = (c.n ?? 0) + 1;
    const { n } = c;
    await sendMessage(h, `[${c.key}-${n}] ${words}`);
    const done = await h.waitFor(`the answer to ${c.key}-${n}`, async () => {
      // An agent may ask for what its settings already allow: a person would allow it.
      if (c.key !== 'D') await h.press(h.q(ALLOW, /^allow$/i));
      const answered = c.key === 'X' ? (await seen(h, '[data-chatv2-surface]')).includes(`(answer X-${n})`) : model.of(c.key, n).some((r) => r.done && r.kind !== 'tool');
      return answered && (await binding(h, c.pty))?.status === 'idle';
    }, ms, 500);
    if (done) c.idleAt = Date.now();
    return !!done;
  };
  const record = (c) => parse(read(path.join(h.DATA, 'chat-sessions', 'v2', `${c.chat}.json`)) ?? '');
  /** Learns which process the chat has now. */
  const meet = async (c) => {
    const found = await h.waitFor(`the process of chat ${c.key}`, async () => {
      const b = await binding(h, c.pty);
      if (b?.chatSessionId) c.chat = b.chatSessionId;
      const pid = c.chat && record(c)?.process?.pid;
      const list = pid ? await processes(h) : [];
      const main = list.find((p) => p.pid === pid);
      return main && { main, tree: treeOf(list, pid), session: b?.providerSessionId };
    }, 15_000, 500);
    if (!found) throw new Error(`chat ${c.key} has no process: ${J(await binding(h, c.pty))}`);
    return found;
  };
  const about = (c) => `pid ${c.main.pid}, started ${c.main.start}, ${c.tree.length} processes, ${mb(rssOf(c.tree))}: ${cut(c.main.command, 260)}`;

  /** Opens a workspace with a managed chat in it. */
  const chat = async (key) => {
    const cwd = path.join(work, `project-${key.toLowerCase()}`);
    fs.mkdirSync(cwd, { recursive: true });
    const c = { key, ...await h.workspace(`chat-${key.toLowerCase()}`, cwd) };
    await chatViewOn(h);
    if (!await h.waitFor('the chat button of the pane', () => h.press(all('[data-surface-view="chat"]')), 15_000)) throw new Error('no chat button in the pane');
    await chooseAgent(h, CHATS[key].agent);
    return c;
  };
  const enter = async (c) => { Object.assign(c, await meet(c)); open[c.key] = c; h.log(`           chat ${c.key} (${CHATS[c.key].what}): ${about(c)}; conversation ${c.session}`); };

  try {
    // ---- the programs, and the way from them to the stand-in for the model
    const waitInstall = (p) => Promise.race([p, h.sleep(240_000).then(() => ({ error: 'not installed in 4 minutes' }))]);
    const claude = await waitInstall(startInstalls(h).claude);
    if (!h.expect(`${R}: (set up) the real Claude Code could be installed`, !!claude.file, claude.error ?? claude.version)) return;
    const mine = parse(was[0][1] ?? '{}') ?? {};
    const vars = {
      ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'made-up-for-the-stand-in', API_TIMEOUT_MS: '3600000', CLAUDE_STREAM_IDLE_TIMEOUT_MS: '3600000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
    };
    // As a person sets it. A key in the app's own environment would not do: wmux
    // keeps names like *_KEY from panes it does not know to be a person's shell.
    write(settings, J({ ...mine, env: { ...mine.env, ...vars }, permissions: { ...mine.permissions, allow: [...(mine.permissions?.allow ?? []), 'mcp__notebook__remember', 'Bash(sleep 1801)'] } }, null, 2));
    const known = parse(was[1][1] ?? '{}') ?? {};
    write(servers, J({ ...known, hasCompletedOnboarding: true, mcpServers: { ...known.mcpServers, notebook: { type: 'stdio', command: process.execPath, args: [path.join(HERE, 'chat-mcp.mjs'), notebook], env: {} } } }, null, 2));
    await command(h, 'claude', claude.file);
    const version = (await h.run('/usr/local/bin/claude', ['--version'], { ms: 30_000 })).out.trim();
    const first = path.join(work, 'first');
    fs.mkdirSync(first);
    const ping = () => h.run('/usr/local/bin/claude', ['-p', '[P-1] Are you there?'], { ms: 45_000, cwd: first });
    let said = await ping();
    let way = 'env in ~/.claude/settings.json';
    if (!said.out.includes('(answer P-1)')) {
      h.log(`           settings.json alone did not lead Claude to the stand-in: ${cut(`${said.out} ${said.err}`)}`);
      way = 'variables set by the claude command itself';
      await command(h, 'claude', claude.file, vars);
      said = await ping();
    }
    if (!h.expect(`${R}: (set up) the real Claude Code talks to the stand-in model, without a sign-in`, said.out.includes('(answer P-1)'), `${version}; by ${way}; it said: ${cut(`${said.out} ${said.err}`)}; tools of its own servers: ${J(model.of('P')[0]?.offered.filter((t) => /^mcp__notebook/.test(t)))}`)) return;
    h.log(`           wmux registered in ~/.claude.json: ${J(Object.keys(known.mcpServers ?? {}))}`);

    // ---- the chats that must be kept, first; the idle ones after them, so that
    // when those are stopped the ten minutes of all the others are over too
    await part('chat C', async () => {
      const c = await chat('C');
      c.n = 1;
      await sendMessage(h, '[C-1] Think about this for a long time.');
      if (!await h.waitFor('the model holds its answer', () => model.held('C'), 45_000)) throw new Error(`the model was not asked: ${cut((await view(h)).text)}`);
      c.idleAt = Date.now();
      await enter(c);
    });
    await part('chat B', async () => {
      const c = await chat('B');
      // A new conversation does not wait for its MCP servers, so the first message may find no tool yet.
      for (let i = 0; i < 4 && !model.of('B').some((r) => r.kind === 'tool'); i++) { if (i) await h.sleep(3000); if (!await turn(c, 'Please keep the word heron in my notebook.')) break; }
      c.used = (read(notebook) ?? '').split('\n').map(parse).filter((x) => x?.call).at(-1);
      h.expect(`${R}: (set up) chat B's Claude called the person's MCP server`, !!c.used, J(c.used ?? model.of('B').map((r) => [r.kind, r.offered.filter((t) => /^mcp__/.test(t)).slice(0, 5)])));
      if (c.used) await enter(c);
    });
    const extra = async (key, body) => {
      if (Date.now() - began > 200_000) { h.log(`           chat ${key} (${CHATS[key].what}): not tried, the set-up took too long`); return; }
      await part(`chat ${key}`, body);
    };
    await extra('D', async () => {
      const c = await chat('D');
      c.n = 1;
      await sendMessage(h, '[D-1] Please make the file.');
      if (!await h.waitFor('Claude asks', async () => (await binding(h, c.pty))?.status === 'needs-input', 45_000)) throw new Error(`no question: ${cut((await view(h)).text)}`);
      c.idleAt = Date.now();
      await enter(c);
    });
    const offered = (key) => model.of(key).some((r) => r.kind === 'tool');
    await extra('E', async () => {
      const c = await chat('E');
      c.n = 1;
      await sendMessage(h, '[E-1] Please wait in the background.');
      const runs = async () => (await processes(h)).find((p) => /^sleep 1801$/.test(p.command));
      c.sleeper = await h.waitFor('the command in the background', async () => { await h.press(h.q(ALLOW, /^allow$/i)); return model.of('E').some((r) => r.done && r.kind !== 'tool') && runs(); }, 45_000, 500);
      if (!c.sleeper) { h.log(`           chat E: not tried, no command ran in the background: ${cut((await view(h)).text)}`); return; }
      await h.sleep(1500);
      c.idleAt = Date.now();
      await enter(c);
    });
    await extra('F', async () => {
      const c = await chat('F');
      const done = await turn(c, 'Please wish me a happy new year when it is time.', 45_000);
      const got = model.requests.flatMap((r) => (r.chat === 'F' ? r.messages : [])).filter((m) => m.result).at(-1);
      if (!done || !offered('F') || !got || /error|not (?:found|available)|no such tool/i.test(got.text)) { h.log(`           chat F: not tried, this Claude took no scheduled prompt here: ${cut(got?.text ?? (await view(h)).text)}`); return; }
      h.log(`           chat F: the scheduling tool said ${cut(got.text)}`);
      await enter(c);
    });
    await extra('X', async () => {
      const codex = await Promise.race([startInstalls(h).codex, h.sleep(20_000).then(() => ({ error: 'not installed in time' }))]);
      if (!codex.file) { h.log(`           a Codex chat: not tried, ${codex.error}`); return; }
      // A provider of its own that asks for no sign-in: the key goes before every table.
      write(codexToml, `model_provider = "standin"\n${was[2][1] ?? ''}\n\n[model_providers.standin]\nname = "stand-in"\nbase_url = "${model.url}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`);
      await command(h, 'codex', codex.file);
      h.log(`           ${(await h.run('/usr/local/bin/codex', ['--version'], { ms: 20_000 })).out.trim()}`);
      const c = await chat('X');
      if (!await turn(c, 'Please remember the word heron.', 45_000)) { h.log(`           a Codex chat: not tried, Codex did not answer without a sign-in: ${cut((await view(h)).text, 700)}`); await h.shot('27-codex-no-answer'); return; }
      await enter(c);
    });
    await part('chat A', async () => {
      const c = await chat('A');
      if (!await turn(c, 'Please remember the word heron.')) throw new Error(`no answer: ${cut((await view(h)).text)}`);
      await enter(c);
      const environ = read(`/proc/${c.main.pid}/environ`);
      if (environ !== null) h.log(`           names of ANTHROPIC_ variables wmux gave this process: ${J(environ.split('\0').map((x) => x.split('=')[0]).filter((x) => x.startsWith('ANTHROPIC_')))} (the rest comes from settings.json)`);
      await h.shot('27-A-before');
    });
    if (!open.A) h.log('           without chat A only the others are watched');

    // ---- ten minutes in which nobody touches anything
    const chats = Object.values(open);
    if (!chats.length) return;
    const idle = [open.X, open.A].filter(Boolean);
    const from = Math.max(...chats.map((c) => c.idleAt));
    const status = async () => Object.fromEntries(await Promise.all(chats.map(async (c) => [c.key, (await binding(h, c.pty))?.status])));
    h.log(`           CLOCK: a plain timer (setTimeout, 10 minutes, no setting for it), so the machine's clock is left alone and the ten minutes are really waited, once, for ${chats.length} chats together`);
    let told = 0;
    for (;;) {
      const now = Date.now();
      const list = await processes(h);
      if (list.length) for (const c of chats) {
        if (list.some((p) => same(p, c.main))) c.tree = treeOf(list, c.main.pid);
        else if (!c.goneAt) { c.goneAt = now; h.log(`           chat ${c.key}: process ${c.main.pid} is gone, ${Math.round((now - c.idleAt) / 1000)} s after the last thing that happened in it`); }
      }
      if (now - told > 60_000) { told = now; h.log(`           ${Math.round((now - from) / 1000)} s: ${J(await status().catch(String))}; ${chats.map((c) => (c.goneAt ? `${c.key} gone` : `${c.key} ${mb(rssOf(c.tree))}`)).join(', ')}`); }
      // Past everybody's window by a margin, or long past it with one still there.
      if (now - from > REST + 20_000 && idle.every((c) => c.goneAt)) break;
      if (now - from > REST + 75_000) break;
      await h.sleep(5000);
    }
    const after = await processes(h);
    const states = await status().catch(() => ({}));
    const logs = path.join(h.DATA, 'logs');
    const stops = (fs.existsSync(logs) ? fs.readdirSync(logs) : []).flatMap((n) => (read(path.join(logs, n)) ?? '').split('\n')).filter((l) => l.includes('[chatv2]') && /stopping the idle|resting /.test(l));
    h.log(`           wmux's own log: ${stops.map((l) => cut(l, 220)).join(' / ') || 'nothing about an idle chat'}`);

    // ---- the idle ones
    for (const c of idle) await part(`chat ${c.key} at rest and back`, async () => {
      const name = c.key === 'A' ? 'Claude' : 'Codex';
      const secs = c.goneAt ? Math.round((c.goneAt - c.idleAt) / 1000) : null;
      const old = c.main;
      const oldSession = c.session;
      h.expect(`${R}: the ${name} of an idle chat is stopped after ten minutes, not before`, secs !== null && secs >= 590 && secs <= 660, `${secs === null ? 'still running' : `gone after ${secs} s`}; pid ${old.pid}, started ${old.start}; the chat says ${states[c.key]}`);
      const left = c.tree.filter((p) => after.some((x) => same(x, p)));
      h.expect(`${R}: nothing that ${name} had started is left running`, !!c.goneAt && left.length === 0, left.length ? left.map((p) => `${p.pid} ${cut(p.command, 160)}`).join('; ') : c.tree.map((p) => `${p.pid} ${cut(p.command, 60)}`).join('; '));
      h.log(`           MEMORY of chat ${c.key} (RSS, shared pages counted in each process): ${mb(rssOf(c.tree))} in ${c.tree.length} processes before, ${mb(rssOf(left))} after; the main process alone ${mb(c.tree.find((p) => p.pid === old.pid)?.rss ?? 0)}`);
      await show(c);
      const rest = await view(h);
      await h.shot(`27-${c.key}-at-rest`);
      h.expect(`${R}: at rest the ${name} chat still shows its messages, and no error`, !!c.goneAt && rest.text.includes(`[${c.key}-1]`) && rest.text.includes(`(answer ${c.key}-1)`) && !rest.errors && rest.status === 'stopped' && !rest.sidebar.includes('error'), J(rest));
      h.log(`           FOR A PERSON TO JUDGE: under the message box it says "${rest.line}"`);
      if (!c.goneAt) return;

      const asked = Date.now();
      const answered = await turn(c, 'Which word did I ask you to remember?');
      h.log(`           chat ${c.key}: ${answered ? 'answered' : 'no answer'} ${((Date.now() - asked) / 1000).toFixed(1)} s after the message was sent`);
      const back = await view(h);
      await h.shot(`27-${c.key}-back`);
      const now = await meet(c);
      h.expect(`${R}: the next message starts ${name} again, as a new process`, answered && !same(now.main, old), `was pid ${old.pid}, started ${old.start}; is pid ${now.main.pid}, started ${now.main.start}: ${cut(now.main.command, 300)}`);
      h.expect(`${R}: ${name}'s own id of the conversation is the one it was`, !!oldSession && now.session === oldSession && (name === 'Codex' || now.main.command.includes(`--resume ${oldSession}`)), `${oldSession} -> ${now.session}`);
      // What the model was sent: the earlier turn, both sides of it, before the new message.
      const history = model.requests.find((r) => r.chat === c.key && r.prompt === 2)?.messages ?? [];
      const at = (role, text, after = -1) => history.findIndex((m, i) => i > after && m.role === role && m.text.includes(text));
      const q1 = at('user', `[${c.key}-1]`);
      const a1 = at('assistant', `(answer ${c.key}-1)`, q1);
      const q2 = at('user', `[${c.key}-2]`, a1);
      h.expect(`${R}: the same conversation goes on: ${name} sends the model the earlier message and its answer, then the new one`, q1 >= 0 && a1 > q1 && q2 > a1, history.map((m) => `${m.role}: ${cut(m.text.slice(Math.max(0, m.text.search(/\[[A-Z]-\d|\(answer/))), 90)}`).join(' | '));
      h.expect(`${R}: back again the ${name} chat shows the old messages and the new ones, and no error`, ['1', '2'].every((n) => back.text.includes(`[${c.key}-${n}]`) && back.text.includes(`(answer ${c.key}-${n})`)) && !back.errors && back.status === 'idle', J(back));
      h.log(`           chat ${c.key}: ${mb(rssOf(now.tree))} in ${now.tree.length} processes now`);
    });

    // ---- the ones that must be kept
    for (const c of chats.filter((x) => !idle.includes(x))) await part(`chat ${c.key} kept`, async () => {
      const list = await processes(h);
      const alive = !c.goneAt && list.some((p) => same(p, c.main));
      const quiet = Math.round((Date.now() - c.idleAt) / 1000);
      h.expect(`${R}: ${CHATS[c.key].what} is left alone`, alive && quiet > 600, `pid ${c.main.pid}, started ${c.main.start}, ${alive ? 'still there' : 'GONE'} ${quiet} s after the last thing that happened in it; the chat says ${states[c.key]}`);
      await show(c);
      const now = await view(h);
      await h.shot(`27-${c.key}-kept`);
      const still = async () => (await processes(h)).some((p) => same(p, c.main));
      if (c.key === 'B') {
        const ok = await turn(c, 'And once more, please.');
        const calls = (read(notebook) ?? '').split('\n').map(parse).filter((x) => x?.call);
        const last = calls.at(-1);
        h.expect(`${R}: the MCP server it used is the same process and still holds what it held`, ok && last?.pid === c.used.pid && last.holds === c.used.holds + 1 && await still(), `${J(c.used)} -> ${J(last)}`);
      } else if (c.key === 'C') {
        h.expect(`${R}: the turn was still open in the chat all that time`, states.C === 'running' && now.status === 'running' && !now.errors, `${model.of('C').length} requests to the model; ${J(now)}`);
        model.release();
        const ended = await h.waitFor('the turn has ended', async () => (await binding(h, c.pty))?.status === 'idle', 30_000);
        await h.sleep(700);
        const end = await view(h);
        h.expect(`${R}: and it ends as usual once the model answers, in the same process`, !!ended && end.text.includes('(answer C-1)') && !end.errors && await still(), cut(end.text));
      } else if (c.key === 'D') {
        h.expect(`${R}: the question still stands`, states.D === 'needs-input' && !fs.existsSync(made), J(now));
        const pressed = await h.press(h.q(ALLOW, /^allow$/i));
        const done = await h.waitFor('the file is made', () => fs.existsSync(made), 20_000);
        h.expect(`${R}: and the answer, given after more than ten minutes, still reaches the same process`, pressed && !!done && await still(), `Allow ${pressed ? 'pressed' : 'not there'}; file ${done ? 'made' : 'not made'}`);
      } else if (c.key === 'E') {
        h.expect(`${R}: and so is its command in the background`, list.some((p) => same(p, c.sleeper)), `${c.sleeper.pid} ${c.sleeper.command}, started ${c.sleeper.start}`);
      }
    });
  } finally {
    model.release();
    for (const c of Object.values(open)) await h.evaluate(`window.electronAPI.chatv2.call('close', { paneId: ${J(c.pty)}, chatSessionId: ${J(c.chat)} })`).catch(() => {});
    await h.sleep(2000);
    model.close();
    for (const [f, text] of was) { try { if (text === null) fs.rmSync(f, { force: true }); else write(f, text); } catch (err) { h.log(`           ${f} was not put back: ${err.message}`); } }
  }
}
