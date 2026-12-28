#!/usr/bin/env node
// A stand-in for the claude CLI on what it does with a message written into a
// running turn (openInput.ts), as measured on 2.1.206 and 2.1.358:
// FAKE_CLI_MODE=take: it goes in with the next model request, one result.
// FAKE_CLI_MODE=late: the result comes first; then a turn of its own starts
// for it, which calls a tool, also once stdin is closed.
// FAKE_CLI_MODE=old: no msg_lifecycle_v1.
// FAKE_CLI_WORDS=1: the turn calls no tool.
// FAKE_CLI_NO_MESSAGE=1: the message to resume at was never saved.
// A tool call asks the PreToolUse hooks while stdin is open.
import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.env.FAKE_CLI_MODE;
const args = process.argv.slice(2);
const note = (o) => fs.appendFileSync(process.env.FAKE_CLI_LOG, `${JSON.stringify(o)}\n`);
const write = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const at = args.indexOf('--resume');
const sessionId = at >= 0 ? args[at + 1] : 'sess-add';
const resumeAt = args.find((a) => a.startsWith('--resume-session-at='))?.split('=')[1] ?? (args.includes('--resume-session-at') ? args[args.indexOf('--resume-session-at') + 1] : null);
note({ start: { resumeAt, resume: at >= 0 ? args[at + 1] : null } });
const allowedAt = args.indexOf('--allowedTools');
const tools = allowedAt >= 0 ? args[allowedAt + 1].split(',').filter(Boolean) : [];
let hooks = [];
let n = 0;
let open = true;
const asked = new Map();
const init = () => write({ type: 'system', subtype: 'init', session_id: sessionId, tools, mcp_servers: [{ name: 'wmux', status: 'connected' }], model: 'fake', cwd: process.cwd(), permissionMode: 'default', apiKeySource: 'none', capabilities: mode === 'old' ? [] : ['msg_lifecycle_v1'] });
const say = (text, uuid, more = []) => write({ type: 'assistant', session_id: sessionId, uuid, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }, ...more] } });
const result = (subtype = 'success') => write({ type: 'result', subtype, session_id: sessionId, is_error: subtype !== 'success', result: 'x', errors: [], duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {} });
const life = (uuid, state) => write({ type: 'command_lifecycle', command_uuid: uuid, state, session_id: sessionId });
const tool = (name) => {
  if (!open || hooks.length === 0) { note({ ran: name }); return; }
  const left = new Set(hooks);
  let denied = false;
  for (const id of hooks) {
    const request_id = `h-${name}-${id}`;
    asked.set(request_id, (r) => {
      left.delete(id);
      denied ||= r?.hookSpecificOutput?.permissionDecision === 'deny';
      if (left.size === 0) note(denied ? { refused: name } : { ran: name });
    });
    write({ type: 'control_request', request_id, request: { subtype: 'hook_callback', callback_id: id, input: { hook_event_name: 'PreToolUse', tool_name: name, tool_input: {} }, tool_use_id: `t-${name}` } });
  }
};
const leftover = (uuid) => {
  life(uuid, 'started');
  init();
  setTimeout(() => tool('mcp__wmux__early'), 20);
  setTimeout(() => tool('mcp__wmux__room_post'), 1_500);
};
const rl = readline.createInterface({ input: process.stdin });
let waiting = null;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_response') { asked.get(msg.response.request_id)?.(msg.response.response); return; }
  if (msg.type === 'control_request') {
    if (msg.request.subtype === 'initialize') hooks = (msg.request.hooks?.PreToolUse ?? []).flatMap((h) => h.hookCallbackIds ?? []);
    write({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    if (msg.request.subtype === 'interrupt') {
      result('error_during_execution');
      if (waiting) leftover(waiting);
    }
    return;
  }
  if (msg.type !== 'user') return;
  note({ user: msg.message.content.map((c) => c.text ?? c.type).join('|'), uuid: msg.uuid ?? null, priority: msg.priority ?? null });
  if (resumeAt && process.env.FAKE_CLI_NO_MESSAGE === '1') { write({ type: 'result', subtype: 'error_during_execution', session_id: sessionId, is_error: true, errors: [`No message found with message.uuid of: ${resumeAt}`], duration_ms: 1, duration_api_ms: 1, num_turns: 0, total_cost_usd: 0, usage: {} }); return; }
  if (n++ === 0) { init(); if (process.env.FAKE_CLI_WORDS === '1') say('Only words.', 'msg-0'); else say('Working.', 'msg-1', [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__wmux__room_read', input: {} }]); if (process.env.FAKE_CLI_ONE === '1') { say('Done.', 'msg-2'); result(); } return; }
  life(msg.uuid, 'queued');
  if (mode === 'take') { life(msg.uuid, 'started'); say('With yours.', 'msg-3'); result(); return; }
  if (mode === 'late') { say('Done.', 'msg-2'); result(); leftover(msg.uuid); return; }
  waiting = msg.uuid;
});
rl.on('close', () => { open = false; if (mode === 'take' || process.env.FAKE_CLI_ONE === '1' || mode === 'old') process.exit(0); });
