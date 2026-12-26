// A stand-in `claude` for rows 20 to 22 (rows/setup.mjs copies it to a file
// named claude.mjs: wmux knows an agent's process by the name of its script).
//   - in a pane: the launch screen, a transcript, and the hooks that
//     `wmux setup-hooks` wrote to ~/.claude/settings.json. The turn itself is
//     run on orders from files, so that nothing it works with is ever typed
//     into or printed in the terminal.
//   - with `--output-format stream-json`: the managed chat's program. The lines
//     about its start and sign-in are real ones, recorded by the unit tests.
//   - `--version` is answered; any other one-shot question ends at once.
// SETUP_CTL: the folder of the files; SETUP_FIXTURE: the recorded lines.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const CTL = process.env.SETUP_CTL;
const argv = process.argv.slice(2);
const at = (name) => path.join(CTL, name);
const read = (name) => { try { return JSON.parse(fs.readFileSync(at(name), 'utf8')); } catch { return null; } };
const put = (name, value) => { fs.writeFileSync(`${at(name)}.tmp`, JSON.stringify(value)); fs.renameSync(`${at(name)}.tmp`, at(name)); };
const note = (file, row) => fs.appendFileSync(at(file), `${JSON.stringify({ t: Date.now(), pid: process.pid, ...row })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (name) => { for (;;) { const v = read(name); if (v) return v; await sleep(200); } };
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

if (argv.includes('--version') || argv[0] === '-v') console.log('2.1.353 (Claude Code)');
else if (flag('--output-format') === 'stream-json') chat();
else if (argv.length === 0) await terminal();

// ---- the managed chat
function chat() {
  note('chat-argv.jsonl', { argv });
  const recorded = JSON.parse(fs.readFileSync(process.env.SETUP_FIXTURE, 'utf8'));
  const session = flag('--session-id') ?? flag('--resume') ?? crypto.randomUUID();
  const model = argv.find((a) => a.startsWith('--model='))?.slice(8) || 'claude-opus-5-6';
  const say = (m) => process.stdout.write(`${JSON.stringify({ ...m, session_id: session })}\n`);
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('close', () => process.exit(0));
  lines.on('line', async (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'control_request') {
      const response = m.request?.subtype === 'mcp_status' ? { mcpServers: [] } : {};
      process.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } })}\n`);
      return;
    }
    if (m.type !== 'user') return;
    const mode = read('chat-mode.json') ?? { kind: 'answer' };
    note('chat-argv.jsonl', { turn: mode.kind });
    say({ ...(mode.kind === 'bare' ? recorded.bareInit : recorded.nonBareInit), model, cwd: process.cwd() });
    if (mode.kind === 'bare' || mode.kind === 'signed-out') {
      say({ ...recorded.bareAuthFailed, uuid: crypto.randomUUID() });
      say({ ...recorded.bareResult, uuid: crypto.randomUUID() });
      return;
    }
    if (mode.kind === 'tool') {
      const id = `toolu_${crypto.randomUUID().slice(0, 8)}`;
      say({ type: 'assistant', uuid: crypto.randomUUID(), message: { id: `msg_${id}`, role: 'assistant', model, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: mode.command } }] } });
      note('chat-argv.jsonl', { toolSent: true });
      await until('chat-finish.json');
      say({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
    }
    say({ type: 'assistant', uuid: crypto.randomUUID(), message: { id: `msg_${crypto.randomUUID().slice(0, 8)}`, role: 'assistant', model, content: [{ type: 'text', text: 'The stand-in has answered.' }] } });
    say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 5, result: 'The stand-in has answered.', usage: { input_tokens: 10, output_tokens: 5 } });
  });
}

// ---- in a pane
async function terminal() {
  const id = crypto.randomUUID();
  const dir = path.join(os.homedir(), '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
  const transcript = path.join(dir, `${id}.jsonl`);
  fs.mkdirSync(dir, { recursive: true });
  let parentUuid = null;
  const entry = (type, content, extra = {}) => {
    const uuid = crypto.randomUUID();
    fs.appendFileSync(transcript, `${JSON.stringify({ parentUuid, isSidechain: false, type, sessionId: id, uuid, cwd: process.cwd(), version: '2.1.353', timestamp: new Date().toISOString(), message: { role: type, ...(type === 'assistant' && { id: `msg_${uuid.slice(0, 8)}`, model: 'claude-opus-5-6' }), content, ...extra } })}\n`);
    parentUuid = uuid;
  };
  /** Every installed hook of `event` that applies to `tool`, as the real program runs them. */
  const hooks = async (event, payload = {}) => {
    let groups = [];
    try { groups = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).hooks?.[event] ?? []; } catch { /* none */ }
    const mine = groups.filter((g) => !g.matcher || g.matcher === '*' || g.matcher === payload.tool_name).flatMap((g) => g.hooks ?? []);
    if (!mine.length) note('hooks.jsonl', { event, none: true });
    await Promise.all(mine.map((hook) => new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', hook.command], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' } });
      let out = '';
      for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { out += c; });
      child.on('error', (err) => { note('hooks.jsonl', { event, error: String(err) }); resolve(); });
      child.on('close', (code) => { note('hooks.jsonl', { event, command: hook.command, code, out: out.slice(0, 300) }); resolve(); });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ session_id: id, transcript_path: transcript, cwd: process.cwd(), permission_mode: 'default', hook_event_name: event, ...payload }));
    })));
  };

  process.stdout.write('\x1b]0;✳ Claude Code\x07');
  console.log(' ▐▛███▜▌   Claude Code v2.1.353\n▝▜█████▛▘  stand-in\n  ▘▘ ▝▝\n\n❯ ');
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on('data', (c) => { if (String(c).includes('\x03')) process.exit(0); });
  fs.closeSync(fs.openSync(transcript, 'a'));
  await hooks('SessionStart', { source: 'startup' });
  put('started.json', { id, transcript, pid: process.pid, pty: process.env.WMUX_PTY_ID ?? null });

  const { prompt, command } = await until('go.json');
  entry('user', prompt);
  await hooks('UserPromptSubmit', { prompt });
  // The follower of the transcript starts at its end: what comes next must come later.
  await sleep(5000);
  const tool = `toolu_${crypto.randomUUID().slice(0, 8)}`;
  entry('assistant', [{ type: 'tool_use', id: tool, name: 'Bash', input: { command } }], { stop_reason: 'tool_use' });
  const asked = hooks('PreToolUse', { tool_name: 'Bash', tool_input: { command }, tool_use_id: tool });
  put('tool-sent.json', { tool });

  await until('finish.json');
  await asked;
  entry('user', [{ type: 'tool_result', tool_use_id: tool, content: 'done' }]);
  entry('assistant', [{ type: 'text', text: 'The stand-in is done.' }], { stop_reason: 'end_turn' });
  await hooks('Stop', { stop_hook_active: false });
  put('finished.json', { done: true });
  await until('exit.json');
  process.exit(0);
}
