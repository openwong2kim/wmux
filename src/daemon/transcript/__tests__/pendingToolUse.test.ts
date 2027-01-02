// The transcript's pending tool call — what a terminal_prompt binds to.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandOfToolInput, latestPendingToolUse, readAgentToolUses, readPendingToolUse } from '../pendingToolUse';

const useEntry = (id: string, name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'assistant', ...extra, message: { content: [{ type: 'tool_use', id, name, input }] },
});
const resultEntry = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });

describe('latestPendingToolUse', () => {
  it('is the latest tool_use with no result yet', () => {
    expect(latestPendingToolUse([
      useEntry('t1', 'Bash', { command: 'ls' }),
      resultEntry('t1'),
      useEntry('t2', 'Bash', { command: 'rm -rf build' }),
    ])).toEqual({ id: 't2', name: 'Bash', input: { command: 'rm -rf build' }, unanswered: 1 });
  });

  it('counts unanswered calls, and leaves the count out when a cut window may hide one', () => {
    const batch = [useEntry('a', 'Bash', { command: 'x' }), useEntry('b', 'Bash', { command: 'y' })];
    expect(latestPendingToolUse(batch)?.unanswered).toBe(2);
    // The window starts mid-batch: no user entry before the earliest open call.
    expect(latestPendingToolUse([useEntry('b', 'Bash', { command: 'y' })], { windowCut: true })).not.toHaveProperty('unanswered');
    // A user entry inside the window before the batch: the batch is whole.
    expect(latestPendingToolUse([resultEntry('z'), useEntry('b', 'Bash', { command: 'y' })], { windowCut: true })?.unanswered).toBe(1);
  });

  it('is null once the latest call has its result, or when there is none', () => {
    expect(latestPendingToolUse([useEntry('t1', 'Bash', { command: 'ls' }), resultEntry('t1')])).toBeNull();
    expect(latestPendingToolUse([])).toBeNull();
    expect(latestPendingToolUse(['junk', null, { type: 'user' }])).toBeNull();
  });

  it('ignores subagent (sidechain) calls', () => {
    expect(latestPendingToolUse([
      useEntry('t1', 'Bash', { command: 'ls' }),
      useEntry('s1', 'Bash', { command: 'rm -rf x' }, { isSidechain: true }),
    ])?.id).toBe('t1');
  });
});

describe('readPendingToolUse', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  it('reads the tail of the file, skipping a cut first line and a half-written last one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-pending-tool-'));
    dirs.push(dir);
    const file = path.join(dir, 'conv.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', message: { content: 'x'.repeat(400) } }),
      JSON.stringify(useEntry('t9', 'Bash', { command: 'npm test' })),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n{"type":"assist`);
    expect(readPendingToolUse(file, 200)?.id).toBe('t9');
    expect(readPendingToolUse(path.join(dir, 'missing.jsonl'))).toBeNull();
  });
});

describe('readAgentToolUses', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-agent-tool-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const side = { isSidechain: true };
  const write = (name: string, entries: unknown[]) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
    return file;
  };
  const prompt = { type: 'user', ...side, message: { content: 'x'.repeat(300) } };

  it('reads one subagent\'s waiting calls, and who else waits', () => {
    const lead = write('s1.jsonl', [useEntry('l1', 'Bash', { command: 'lead' }), useEntry('x1', 'Bash', { command: 'copy' }, side)]);
    write('s1/subagents/agent-a1.jsonl', [prompt, useEntry('a0', 'Bash', { command: 'done' }, side), { ...resultEntry('a0'), ...side }, useEntry('a1', 'Bash', { command: 'mine' }, side)]);
    write('s1/subagents/agent-b2.jsonl', [prompt, useEntry('b1', 'Bash', { command: 'theirs' }, side)]);
    write('s1/subagents/agent-c3.jsonl', [prompt, useEntry('c1', 'Bash', { command: 'over' }, side), { ...resultEntry('c1'), ...side }]);
    write('s1/subagents/agent-b2.meta.json', []);
    const read = readAgentToolUses(lead, 'a1')!;
    expect(read.own).toEqual([{ id: 'a1', name: 'Bash', input: { command: 'mine' } }]);
    expect(read.whole).toBe(true);
    expect(read.others()!.map((c) => c.id)).toEqual(['l1', 'b1']);
  });

  it('does not say who else waits unless it read all of them', () => {
    const lead = write('s1.jsonl', []);
    write('s1/subagents/agent-a1.jsonl', [prompt, useEntry('a1', 'Bash', { command: 'mine' }, side)]);
    for (let i = 0; i < 200; i++) write(`s1/subagents/agent-b${i}.jsonl`, [prompt]);
    expect(readAgentToolUses(lead, 'a1')!.others()).toEqual([]);
    write('s1/subagents/agent-c1.jsonl', [prompt]);
    expect(readAgentToolUses(lead, 'a1')!.others()).toBeNull();
    fs.rmSync(path.join(dir, 's1/subagents/agent-c1.jsonl'));
    fs.rmSync(lead);
    expect(readAgentToolUses(lead, 'a1')!.others()).toBeNull();
  });

  it('says when a call may lie before the part it read', () => {
    const lead = write('s1.jsonl', []);
    write('s1/subagents/agent-a1.jsonl', [prompt, useEntry('a1', 'Bash', { command: 'mine' }, side)]);
    expect(readAgentToolUses(lead, 'a1', 200)).toMatchObject({ own: [{ id: 'a1' }], whole: false });
  });

  it('is null for an agent with no transcript of this session, and for a name that is no id', () => {
    const lead = write('s1.jsonl', []);
    write('s2/subagents/agent-a1.jsonl', [useEntry('a1', 'Bash', { command: 'mine' }, side)]);
    fs.mkdirSync(path.join(dir, 's1', 'subagents'), { recursive: true });
    for (const id of ['a1', '', '../../s2/subagents/agent-a1', 'x/../../../s2/subagents/agent-a1']) {
      expect(readAgentToolUses(lead, id), id).toBeNull();
    }
  });
});

describe('commandOfToolInput', () => {
  it('is Bash\'s command, else the path the call acts on', () => {
    expect(commandOfToolInput('Bash', { command: 'ls -la', description: 'List' })).toBe('ls -la');
    expect(commandOfToolInput('Write', { file_path: '/tmp/a.txt', content: 'x' })).toBe('/tmp/a.txt');
    expect(commandOfToolInput('Bash', { file_path: '/tmp/a.txt' })).toBeUndefined();
  });

  it('#1936: is the PowerShell tool\'s command too, which has the same input shape as Bash', () => {
    expect(commandOfToolInput('PowerShell', { command: 'Set-Content -Path a.txt -Value x', description: 'Write a.txt' }))
      .toBe('Set-Content -Path a.txt -Value x');
    expect(commandOfToolInput('PowerShell', { file_path: 'C:\\a.txt' })).toBeUndefined();
    // Only the shell tools, by name: another tool's `command` field is not what its dialog shows.
    expect(commandOfToolInput('SomeMcpTool', { command: 'x' })).toBeUndefined();
  });
});
