// A long-lived program for a wmux pane, whose every copy can be counted.
//
// Each process writes beats/<name>-<pid>-<start>.json once a second, so the
// installer check can tell "the same process went on" from "it came back" and
// from "it runs twice". With `agent: true` it also does what a coding agent
// does around a pane: it runs the hooks named in ~/.claude/settings.json (both
// forms: a shell line, and command + args without a shell), and starts the
// wmux MCP server named in ~/.claude.json. Both are logged with their results,
// so a hook entry that stops working during an install shows up as a failure.
//
// `silent: true` prints nothing after its start, and `raw: true` reads keys in
// raw mode, as an agent does that waits at its prompt: such a program has no
// reason to notice that its terminal is gone. Told so by the close event of
// its console, it takes two seconds to end. How each process ended, as far as
// it can tell itself, goes to beats/ends.jsonl.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BEATS = path.join(import.meta.dirname, 'beats');
const startedAt = Date.now();

function append(file, row) {
  try { fs.appendFileSync(path.join(BEATS, file), `${JSON.stringify({ t: Date.now(), pid: process.pid, ...row })}\n`); } catch { /* next one */ }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

/** Run every hook entry of `event` that has no tool matcher, as the agent would. */
function fireHooks(event, session, extra = {}) {
  const groups = readJson(path.join(os.homedir(), '.claude', 'settings.json'))?.hooks?.[event];
  for (const group of Array.isArray(groups) ? groups : []) {
    if (group?.matcher && group.matcher !== '*') continue;
    for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
      if (hook?.type !== 'command' || typeof hook.command !== 'string') continue;
      const exec = Array.isArray(hook.args);
      const began = Date.now();
      let stderr = '';
      const done = (result) => append('hooks.jsonl', { event, form: exec ? 'exec' : 'shell', command: hook.command, args: hook.args, ms: Date.now() - began, stderr: stderr.slice(0, 300), ...result });
      const child = exec
        ? spawn(hook.command, hook.args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
        : spawn(hook.command, { shell: true, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      child.stderr?.on('data', (c) => { stderr += c; });
      child.on('error', (err) => done({ ok: false, error: String(err.code ?? err) }));
      child.on('close', (code) => done({ ok: code === 0, code }));
      child.stdin?.on('error', () => { /* it exited without reading */ });
      child.stdin?.end(JSON.stringify({ session_id: session.id, transcript_path: session.transcript, cwd: process.cwd(), hook_event_name: event, permission_mode: 'default', ...extra }));
    }
  }
}

/** Start the registered wmux MCP server and keep it open, as an agent does. */
function startMcp() {
  const entry = readJson(path.join(os.homedir(), '.claude.json'))?.mcpServers?.wmux;
  if (!entry?.command) { append('mcp.jsonl', { ok: false, error: 'no wmux entry' }); return; }
  const child = spawn(entry.command, entry.args ?? [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...entry.env } });
  let out = '';
  let answered = false;
  child.on('error', (err) => append('mcp.jsonl', { ok: false, command: entry.command, args: entry.args, error: String(err.code ?? err) }));
  child.on('exit', (code) => append('mcp.jsonl', { exited: code, command: entry.command }));
  child.stdout.on('data', (c) => {
    if (answered) return;
    out += c;
    if (!out.includes('\n')) return;
    answered = true;
    append('mcp.jsonl', { ok: out.includes('"result"'), mcpPid: child.pid, command: entry.command, args: entry.args, answer: out.slice(0, 200) });
  });
  child.stdin.on('error', () => { /* it ended */ });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.340' } } })}\n`);
}

function openSession(argv) {
  const at = argv.findIndex((a) => a === '--resume' || a === '-r');
  const id = (at >= 0 && argv[at + 1]) || crypto.randomUUID();
  const dir = path.join(os.homedir(), '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
  const transcript = path.join(dir, `${id}.jsonl`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user', sessionId: id, uuid: crypto.randomUUID(), cwd: process.cwd(), timestamp: new Date().toISOString(), message: { role: 'user', content: 'keep counting' } })}\n`);
  } catch { /* the session still runs */ }
  return { id, transcript, resumed: at >= 0 };
}

export function run({ name, agent = false, silent = false }) {
  const argv = process.argv.slice(2);
  if (agent && argv.includes('--version')) { console.log('2.1.340 (Claude Code)'); return; }
  // Any other one-shot question (`auth status`, `mcp list`) ends at once.
  if (argv.length > 0 && !argv.some((a) => /^(--resume|-r|--continue|-c)$/.test(a))) return;

  fs.mkdirSync(BEATS, { recursive: true });
  // What a case wants of the agent (run.mjs writes it): { silent, raw }.
  const mode = agent ? readJson(path.join(import.meta.dirname, 'mode.json')) ?? {} : { silent };
  const session = agent ? openSession(argv) : null;
  // Listeners that only watch: none of them changes how the process ends.
  process.on('uncaughtExceptionMonitor', (err) => append('ends.jsonl', { name, reason: `uncaught ${err.code ?? err.message} ${err.syscall ?? ''}`.trim() }));
  process.on('exit', (code) => append('ends.jsonl', { name, reason: `exit ${code}` }));
  const file = path.join(BEATS, `${name}-${process.pid}-${startedAt}.json`);
  let beat = 0;
  const tick = () => {
    beat += 1;
    const row = { name, pid: process.pid, ppid: process.ppid, startedAt, at: Date.now(), beat, argv, pty: process.env.WMUX_PTY_ID ?? null, cwd: process.cwd(), session };
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(row));
      fs.renameSync(`${file}.tmp`, file);
    } catch { /* next beat */ }
    if (beat % 5 === 1 && !mode.silent) console.log(`[${name} ${process.pid}] beat ${beat}`);
  };
  tick();
  setInterval(tick, 1000);
  if (!agent) return;

  process.stdout.write('\x1b]0;✳ Claude Code\x07');
  console.log(' ▐▛███▜▌   Claude Code v2.1.340\n▝▜█████▛▘  stand-in\n');
  startMcp();
  fireHooks('SessionStart', session, { source: session.resumed ? 'resume' : 'startup' });
  if (mode.raw) {
    process.stdin.setRawMode(true);
    process.stdin.on('data', (keys) => append('keys.jsonl', { name, keys: keys.toString('hex') }));
    process.stdin.on('end', () => append('ends.jsonl', { name, reason: 'its input ended' }));
    process.stdin.on('close', () => append('ends.jsonl', { name, reason: 'its input closed' }));
    process.on('SIGHUP', () => {
      append('ends.jsonl', { name, reason: 'its console closed' });
      setTimeout(() => process.exit(0), 2000);
    });
  }
  if (mode.silent) {
    // One finished turn, then it waits at its prompt.
    setTimeout(() => fireHooks('UserPromptSubmit', session, { prompt: 'wait here' }), 3000);
    setTimeout(() => fireHooks('Stop', session, { stop_hook_active: false }), 6000);
    return;
  }
  setInterval(() => {
    fireHooks('UserPromptSubmit', session, { prompt: 'keep counting' });
    setTimeout(() => fireHooks('Stop', session, { stop_hook_active: false }), 4000);
  }, 15_000);
}
