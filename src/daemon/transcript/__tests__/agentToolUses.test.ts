// What a Claude session's subagents wait for, by their own transcripts: what the
// phone's Allow for a subagent's dialog rests on.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAgentToolUses, waitingToolUses } from '../agentToolUses';

const side = { isSidechain: true };
const call = (id: string, command: string, message = `msg-${id}`, extra: Record<string, unknown> = side) => ({
  type: 'assistant', ...extra, message: { id: message, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});
const result = (id: string, extra: Record<string, unknown> = side) => ({ type: 'user', ...extra, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
const prompt = { type: 'user', ...side, message: { content: 'do it' } };
const waits = (id: string, command: string) => ({ id, name: 'Bash', input: { command } });

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-agent-tool-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const write = (name: string, entries: unknown[], tail = '') => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join('') + tail);
  return file;
};

describe('waitingToolUses', () => {
  it('is what the last message called and has no result for', () => {
    const file = write('agent-a.jsonl', [prompt, call('a0', 'done'), result('a0'), { type: 'api-request', ...side }, call('a1', 'one', 'm'), call('a2', 'two', 'm'), call('a3', 'three', 'm'), result('a2')]);
    expect(waitingToolUses(file, true)).toEqual([waits('a1', 'one'), waits('a3', 'three')]);
    expect(waitingToolUses(write('agent-b.jsonl', [prompt, call('b1', 'x'), result('b1')]), true)).toEqual([]);
    expect(waitingToolUses(write('agent-c.jsonl', [prompt]), true)).toEqual([]);
  });

  it('reads back to where that message starts, however long its calls are', () => {
    const long = 'x'.repeat(2 * 1024 * 1024);
    const file = write('agent-a.jsonl', [prompt, call('a0', 'y'.repeat(200_000)), result('a0'), call('a1', 'hidden', 'm'), result('a0'), call('a2', long, 'm')]);
    expect(waitingToolUses(file, true)?.map((c) => c.id)).toEqual(['a1', 'a2']);
  });

  it('says nothing when it cannot tell', () => {
    expect(waitingToolUses(path.join(dir, 'agent-x.jsonl'), true)).toBeNull();
    // Another call is being written.
    expect(waitingToolUses(write('agent-a.jsonl', [prompt, call('a1', 'one')], '{"type":"assis'), true)).toBeNull();
    // The start of the message is further back than is read.
    const part = 'z'.repeat(6 * 1024 * 1024);
    expect(waitingToolUses(write('agent-b.jsonl', [prompt, ...[1, 2, 3].map((i) => call(`b${i}`, part, 'm'))]), true)).toBeNull();
  });

  it('does not take a subagent\'s call in the lead\'s transcript for the lead\'s', () => {
    const file = write('s.jsonl', [call('l1', 'lead', 'm1', {}), call('a1', 'agent')]);
    expect(waitingToolUses(file, false)).toEqual([waits('l1', 'lead')]);
  });
});

describe('readAgentToolUses', () => {
  it('reads one subagent\'s waiting calls, and who else waits, wherever its transcript is', () => {
    const lead = write('s1.jsonl', [call('l1', 'lead', 'm1', {})]);
    write('s1/subagents/agent-a1.jsonl', [prompt, call('a1', 'mine')]);
    write('s1/subagents/agent-b2.jsonl', [prompt, call('b1', 'theirs')]);
    write('s1/subagents/agent-c3.jsonl', [prompt, call('c1', 'over'), result('c1')]);
    write('s1/subagents/agent-b2.meta.json', []);
    write('s1/subagents/group/run/agent-d4.jsonl', [prompt, call('d1', 'deeper')]);
    const read = readAgentToolUses(lead, 'a1')!;
    expect(read.own).toEqual([waits('a1', 'mine')]);
    expect(read.others()!.map((c) => c.id).sort()).toEqual(['b1', 'd1', 'l1']);
    expect(readAgentToolUses(lead, 'd4')!.own).toEqual([waits('d1', 'deeper')]);
  });

  it('does not say who else waits unless it read all of them', () => {
    const lead = write('s1.jsonl', []);
    write('s1/subagents/agent-a1.jsonl', [prompt, call('a1', 'mine')]);
    const half = write('s1/subagents/agent-b2.jsonl', [prompt], '{"type":');
    expect(readAgentToolUses(lead, 'a1')!.others()).toBeNull();
    fs.rmSync(half);
    expect(readAgentToolUses(lead, 'a1')!.others()).toEqual([]);
    fs.rmSync(lead);
    expect(readAgentToolUses(lead, 'a1')!.others()).toBeNull();
  });

  it('is null for an agent with no transcript of this session, and for a name that is no id', () => {
    const lead = write('s1.jsonl', []);
    write('s2/subagents/agent-a1.jsonl', [call('a1', 'mine')]);
    expect(readAgentToolUses(lead, 'a1')).toBeNull();
    fs.mkdirSync(path.join(dir, 's1', 'subagents'), { recursive: true });
    for (const id of ['a1', '', '../../s2/subagents/agent-a1', '.*']) expect(readAgentToolUses(lead, id), id).toBeNull();
  });
});
