// A stand-in agent for the rows of agents.mjs. wmux names a pane's agent after
// the script it runs, so agents.mjs starts this one through a file `claude.mjs`.
// It draws the prompt box wmux reads (a rule, `❯`, continuation rows, a rule),
// reports its turns with wmux's own hook bridge, and keeps an MCP server of its
// own pane (agent.mjs) for the script outside. It never calls a model.
//
// Files in AGENTS_DIR, all named after the pane's terminal id:
//   <id>.log    one JSON line per event: start, paste, erase, prompt, turn_end
//   <id>.box    what the prompt box holds now
//   <id>.port   where agent.mjs listens
//   <id>.hide   while it is there, a paste is taken but not drawn: an agent too
//               busy to redraw. wmux then does not find its text in the box and
//               does not press Enter ("could not be submitted")
//   <id>.end    ends a turn whose prompt says KEEP-WORKING
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { answerProbe, parseFakeAgentArgs } from '../../fixtures/fake-agents/fakeAgentCli.mjs';

const { AGENTS_DIR: DIR, AGENTS_RESOURCES: RESOURCES, AGENTS_HOOKS: HOOKS } = process.env;
const id = (process.env.WMUX_PTY_ID || `pid-${process.pid}`).replace(/[^\w-]/g, '_');
const base = path.join(DIR, id);
const log = (event, more = {}) => { try { fs.appendFileSync(`${base}.log`, `${JSON.stringify({ t: Date.now(), event, ...more })}\n`); } catch { /* the folder is gone */ } };
const cli = parseFakeAgentArgs('claude', process.argv.slice(2));

// The prompt of a fan-out task is told by its mark: flags with values stand before it.
if (cli.kind === 'tui') tui(process.argv.slice(2).find((a) => a.includes('KEEP-WORKING')) ?? cli.prompt);
else if (!answerProbe('claude', cli, () => {})) process.exitCode = 1;

function tui(first) {
  const ESC = '\x1b';
  const session = { id: randomUUID() };
  const said = [];
  let box = '';
  let busy = null;
  let pasting = false;
  let rest = '';
  let hidden = false;
  let drawn = '';
  let lastCtrlC = 0;

  const hook = (name, more = {}) => {
    const child = spawn(process.execPath, [HOOKS, name], { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli' } });
    child.on('error', (err) => log('hook_error', { name, error: String(err) }));
    child.on('exit', (code) => log('hook', { name, code }));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ session_id: session.id, cwd: process.cwd(), hook_event_name: name, permission_mode: 'default', ...more }));
  };

  /** The box as rows of the screen, each with where it starts in the text. */
  const rowsOf = (text) => {
    const width = Math.max(20, (process.stdout.columns || 80) - 4);
    const out = [];
    let at = 0;
    for (const line of text.split('\n')) {
      const chars = [...line];
      if (!chars.length) out.push({ at, text: '' });
      for (let i = 0, from = at; i < chars.length; i += width) { const part = chars.slice(i, i + width).join(''); out.push({ at: from, text: part }); from += part.length; }
      at += line.length + 1;
    }
    return out;
  };
  function render() {
    fs.writeFileSync(`${base}.box`, box);
    if (!hidden) drawn = box;
    const rule = '─'.repeat(Math.max(10, (process.stdout.columns || 80) - 1));
    const rows = rowsOf(drawn);
    const above = [' ▐▛███▜▌   Claude Code v9.9.9', '▝▜█████▛▘  Stand-in model', `  ▘▘ ▝▝    ${process.cwd()}`, '', ...said];
    if (busy) above.push(`${'✻✶✳✢·'[busy.frame % 5]} Working… (${Math.round((Date.now() - busy.since) / 1000)}s · esc to interrupt)`);
    const below = [rule, ...rows.map((r, i) => `${i ? ' ' : '❯'} ${r.text}`), rule, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
    const height = process.stdout.rows || 30;
    const fit = above.map((l) => [...l].slice(0, (process.stdout.columns || 80) - 1).join(''));
    const room = height - below.length - 1;
    const shown = [...(room > 0 ? fit.slice(-room) : []), '', ...below];
    const row = shown.length - 2;
    const title = busy ? `${Math.floor(busy.frame / 5) % 2 ? '◑' : '◐'} Claude Code` : '✳ Claude Code';
    process.stdout.write(`${ESC}[H${ESC}[2J${ESC}]0;${title}\x07${shown.join('\r\n')}${ESC}[${row};${3 + [...rows.at(-1).text].length}H`);
  }
  function submit(text) {
    log('prompt', { text });
    said.push(`❯ ${text.replace(/\s+/g, ' ').trim().slice(0, 60)}`);
    busy = { text, since: Date.now(), frame: 0, waits: text.includes('KEEP-WORKING') };
    hook('UserPromptSubmit', { prompt: text });
    render();
  }
  function turnEnds() {
    said.push('● Done.', '');
    said.splice(0, said.length - 40);
    busy = null;
    log('turn_end');
    hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
    render();
  }
  const queue = [];
  function enter() {
    const text = box;
    box = '';
    if (['/clear', '/new', '/reset'].includes(text.trim())) {
      said.length = 0;
      session.id = randomUUID();
      log('clear');
      hook('SessionStart', { source: 'clear' });
    } else if (text.trim()) {
      if (busy) { queue.push(text); log('queued', { text }); } else { submit(text); return; }
    }
    render();
  }
  function key(ch) {
    if (ch === '\r' || ch === '\n') { log('enter', { box }); enter(); return; }
    if (ch === '\x15') { // one row of the screen, as the real one does
      const last = rowsOf(box).at(-1);
      box = box.slice(0, last.at).replace(/\n$/, '');
      log('erase', { left: box });
    } else if (ch === '\x7f' || ch === '\b') box = [...box].slice(0, -1).join('');
    else if (ch === '\x03') {
      if (!box && Date.now() - lastCtrlC < 1000) { log('exit'); process.stdout.write(`${ESC}[?2004l\r\n`); process.exit(0); }
      lastCtrlC = Date.now();
      box = '';
    } else if (ch >= ' ') box += ch;
    else return;
    render();
  }
  function feed(data) {
    let s = rest + data;
    rest = '';
    while (s) {
      if (pasting) {
        const end = s.indexOf(`${ESC}[201~`);
        // The end mark can be cut in two by a read: wait for the rest of it.
        if (end < 0) { rest = s; return; }
        const text = s.slice(0, end).replace(/\r\n?/g, '\n');
        box += text;
        pasting = false;
        s = s.slice(end + 6);
        log('paste', { text, hidden });
        render();
      } else if (s.startsWith(`${ESC}[200~`)) { pasting = true; s = s.slice(6); } else if (s[0] === ESC) {
        // eslint-disable-next-line no-control-regex -- ESC is the byte being read
        const m = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\))/.exec(s);
        // eslint-disable-next-line no-control-regex -- the same
        if (!m && /^\x1b(?:\[[0-?]*[ -/]*)?$/.test(s) && s.length > 1) { rest = s; return; }
        s = s.slice(m ? m[0].length : 1);
      } else { const ch = String.fromCodePoint(s.codePointAt(0)); s = s.slice(ch.length); key(ch); }
    }
  }

  setInterval(() => {
    const now = fs.existsSync(`${base}.hide`);
    if (now !== hidden) { hidden = now; log(now ? 'hides' : 'draws'); render(); }
  }, 100);
  setInterval(() => {
    if (!busy) return;
    busy.frame += 1;
    const over = busy.waits ? fs.existsSync(`${base}.end`) : Date.now() - busy.since > 1200;
    if (!over) { render(); return; }
    fs.rmSync(`${base}.end`, { force: true });
    turnEnds();
    if (queue.length) submit(queue.shift());
  }, 200);

  const calls = spawn(process.execPath, [path.join(import.meta.dirname, 'agent.mjs'), `${base}.port`, RESOURCES], { stdio: 'ignore' });
  calls.on('error', (err) => log('calls_error', { error: String(err) }));
  process.on('exit', () => calls.kill());
  for (const sig of ['SIGHUP', 'SIGTERM']) process.on(sig, () => process.exit(0));

  process.stdout.write(`${ESC}[?2004h`);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', feed);
  process.stdin.on('end', () => process.exit(0));
  process.stdout.on('resize', render);
  log('start', { cwd: process.cwd(), workspace: process.env.WMUX_WORKSPACE_ID });
  hook('SessionStart', { source: 'startup' });
  render();
  if (first) submit(first);
}
