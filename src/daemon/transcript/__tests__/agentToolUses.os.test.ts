// What a Claude session waits for, by the transcripts of its lead and its
// subagents: what the phone's Allow for a subagent's dialog rests on.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentToolUsesReader, READ_BYTES_MAX, type TranscriptCalls } from '../agentToolUses';
import { processStartedAt } from '../agentProcessStart';
import type { PendingToolUse } from '../pendingToolUse';

const side = { isSidechain: true };
const call = (id: string, command: string, message = `msg-${id}`, extra: Record<string, unknown> = side) => ({
  type: 'assistant', ...extra, message: { id: message, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});
const result = (id: string, extra: Record<string, unknown> = side) => ({ type: 'user', ...extra, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
const prompt = { type: 'user', ...side, message: { content: 'do it' } };
const waits = (id: string, command: string) => ({ id, name: 'Bash', input: { command } });

let dir: string;
let lead: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-agent-tool-'));
  lead = write('s1.jsonl', [call('l1', 'lead', 'm1', {})]);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
function write(name: string, entries: unknown[], tail = ''): string {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join('') + tail);
  return file;
}
const agent = (id: string, entries: unknown[], tail = '') => write(`s1/subagents/agent-${id}.jsonl`, entries, tail);
const calls = (of: TranscriptCalls) => (of === 'unreadable' ? of : of.waiting);
/** What waits, by the reader. */
const read = async (reader = new AgentToolUsesReader()) => {
  const { lead: own, agents } = await reader.read(lead);
  return { lead: calls(own), agents: agents === 'unreadable' ? agents : Object.fromEntries([...agents].map(([id, of]) => [id, calls(of)])) };
};
const one = async (id: string, entries: unknown[], tail = '') => {
  agent(id, entries, tail);
  const { agents } = await read();
  return agents === 'unreadable' ? agents : agents[id];
};

describe('the calls one transcript waits for', () => {
  it('are what its last message called and has no result for', async () => {
    expect(await one('a', [prompt, call('a0', 'done'), result('a0'), { type: 'api-request', ...side }, call('a1', 'one', 'm'), call('a2', 'two', 'm'), call('a3', 'three', 'm'), result('a2')]))
      .toEqual([waits('a1', 'one'), waits('a3', 'three')]);
    expect(await one('b', [prompt, call('b1', 'x'), result('b1')])).toEqual([]);
    expect(await one('c', [prompt])).toEqual([]);
  });

  it('are read back to where that message starts, however long they are', async () => {
    const long = 'x'.repeat(2 * 1024 * 1024);
    const found = await one('a', [prompt, call('a0', 'y'.repeat(200_000)), result('a0'), call('a1', 'hidden', 'm'), result('a0'), call('a2', long, 'm')]);
    expect((found as readonly PendingToolUse[]).map((c) => c.id)).toEqual(['a1', 'a2']);
  });

  it('are not known when something may hide one', async () => {
    const part = 'z'.repeat(2 * 1024 * 1024);
    expect(await one('long', [prompt, ...[1, 2, 3].map((i) => call(`b${i}`, part, 'm'))])).toBe('unreadable');
    expect(await one('bad', [prompt, call('a1', 'one')], '{"type":\n' + `${JSON.stringify(result('a1'))}\n`)).toBe('unreadable');
    expect(await one('odd', [{ type: 'assistant', ...side, message: { id: 'm', content: [{ type: 'tool_use', name: 'Bash' }] } }])).toBe('unreadable');
  });

  it('are read again shortly after when a line is being written', async () => {
    const file = agent('a', [prompt], '{"type":"assis');
    setTimeout(() => { fs.writeFileSync(file, `${JSON.stringify(prompt)}\n${JSON.stringify(call('a1', 'one'))}\n`); }, 30);
    expect((await read()).agents).toEqual({ a: [waits('a1', 'one')] });
    expect(await one('b', [prompt], '{"type":"assis')).toBe('unreadable');
  });

  it('are told from those with a result, and when that and the message came', async () => {
    const [began, came] = ['2027-01-02T10:00:00.500Z', '2027-01-02T10:00:09.000Z'];
    agent('a', [{ ...call('a0', 'before'), timestamp: '2027-01-02T09:00:00.000Z' }, result('a0'), { ...call('a1', 'one', 'm'), timestamp: began },
      { ...call('a2', 'two', 'm'), timestamp: '2027-01-02T10:00:01.000Z' }, { ...result('a1'), timestamp: came }]);
    agent('b', [call('b1', 'x'), result('b1')]);
    const { agents } = await new AgentToolUsesReader().read(lead);
    expect(Object.fromEntries(agents as Map<string, TranscriptCalls>)).toEqual({
      a: { waiting: [waits('a2', 'two')], done: [{ ...waits('a1', 'one'), at: Date.parse(came) }], since: Date.parse(began) },
      b: { waiting: [], done: [waits('b1', 'x')] },
    });
  });

  it('of a lead are not those of a subagent in its transcript', async () => {
    write('s1.jsonl', [call('l1', 'lead', 'm1', {}), call('a1', 'agent')]);
    expect(await read()).toEqual({ lead: [waits('l1', 'lead')], agents: {} });
  });
});

describe('a session\'s transcripts', () => {
  it('are found wherever they are under its subagents', async () => {
    agent('a1', [prompt, call('a1', 'mine')]);
    agent('b2', [prompt, call('b1', 'over'), result('b1')]);
    write('s1/subagents/agent-a1.meta.json', []);
    write('s1/subagents/group/run/agent-d4.jsonl', [prompt, call('d1', 'deeper')]);
    write('s2/subagents/agent-e5.jsonl', [prompt, call('e1', 'of another session')]);
    expect(await read()).toEqual({ lead: [waits('l1', 'lead')], agents: { a1: [waits('a1', 'mine')], b2: [], d4: [waits('d1', 'deeper')] } });
  });

  it('tell missing from unreadable', async () => {
    expect((await read()).agents).toEqual({});
    fs.writeFileSync(path.join(dir, 's1'), 'no folder');
    expect((await read()).agents).toBe('unreadable');
    fs.rmSync(lead);
    expect((await read()).lead).toBe('unreadable');
  });

  it('are not known when one agent has two', async () => {
    agent('a1', [call('a1', 'mine')]);
    write('s1/subagents/group/agent-a1.jsonl', []);
    expect((await read()).agents).toEqual({ a1: 'unreadable' });
  });

  it('are not known past a depth', async () => {
    write('s1/subagents/1/2/3/4/5/agent-a1.jsonl', []);
    expect((await read()).agents).toEqual({ a1: [] });
    write('s1/subagents/1/2/3/4/5/6/agent-b2.jsonl', []);
    expect((await read()).agents).toBe('unreadable');
  });

  it.skipIf(process.platform === 'win32')('are neither followed through links nor waited for in pipes', async () => {
    const elsewhere = write('elsewhere.jsonl', [call('x1', 'x')]);
    agent('a1', []);
    fs.symlinkSync(elsewhere, path.join(dir, 's1/subagents/agent-b2.jsonl'));
    execFileSync('mkfifo', [path.join(dir, 's1/subagents/agent-c3.jsonl')]);
    fs.mkdirSync(path.join(dir, 's1/subagents/agent-d4.jsonl'));
    expect((await read()).agents).toEqual({ a1: [], b2: 'unreadable', c3: 'unreadable', d4: 'unreadable' });
    fs.symlinkSync(dir, path.join(dir, 's1/subagents/loop'));
    expect((await read()).agents).toBe('unreadable');
  });

  it.skipIf(process.platform === 'win32')('do not wait for a pipe put in a file\'s place after the look at it', async () => {
    const file = agent('a1', []);
    const stat = fs.lstatSync(file);
    fs.rmSync(file);
    execFileSync('mkfifo', [file]);
    const lstat = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike) => (p === file ? stat : lstat(p))) as typeof fs.promises.lstat);
    expect((await read()).agents).toEqual({ a1: 'unreadable' });
  });
});

describe('transcripts of an earlier run of the CLI', () => {
  it('wait for nothing, with an open call or half a last line, however often they are read', async () => {
    const started = Date.now();
    const old = [agent('a1', [prompt, call('a1', 'never answered')]), agent('b2', [prompt], '{"type":"assis')];
    for (const file of old) fs.utimesSync(file, new Date(started - 3_600_000), new Date(started - 3_600_000));
    agent('c3', [prompt, call('c1', 'now')]);
    const reader = new AgentToolUsesReader();
    const waitingFor = async (startedAt?: number, asking = new Set<string>()) => Object.fromEntries([...(await reader.read(lead, { startedAt, asking })).agents as Map<string, TranscriptCalls>].map(([id, of]) => [id, calls(of)]));
    expect(await waitingFor()).toEqual({ a1: [waits('a1', 'never answered')], b2: 'unreadable', c3: [waits('c1', 'now')] });
    expect(await waitingFor(started)).toEqual({ a1: [], b2: [], c3: [waits('c1', 'now')] });
    // One whose request is pending is there, whatever the clocks say.
    expect(await waitingFor(started, new Set(['a1']))).toEqual({ a1: [waits('a1', 'never answered')], b2: [], c3: [waits('c1', 'now')] });
    // The agent was resumed: its file is of this run now.
    fs.appendFileSync(old[0]!, `${JSON.stringify(call('a2', 'again'))}\n`);
    expect(await waitingFor(started)).toMatchObject({ a1: [waits('a2', 'again')] });
  });

  it('are told by when this process started', () => {
    const at = processStartedAt(process.pid);
    expect(at).toBeDefined();
    expect(Math.abs(at! - (Date.now() - process.uptime() * 1_000))).toBeLessThan(3_000);
    expect(processStartedAt(0)).toBeUndefined();
  });

  it('but not by a start in the future', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 86_400_000);
    // Linux counts back from now, so there it is the uptime that is off.
    vi.spyOn(os, 'uptime').mockReturnValue(0);
    expect(processStartedAt(process.pid)).toBeUndefined();
  });
});

describe('reading them again', () => {
  it('opens only what changed', async () => {
    const reader = new AgentToolUsesReader();
    for (let i = 0; i < 50; i++) agent(`n${i}`, [prompt, call(`c${i}`, 'x'), result(`c${i}`)]);
    await read(reader);
    const open = vi.spyOn(fs.promises, 'open');
    await read(reader);
    expect(open).not.toHaveBeenCalled();
    fs.appendFileSync(path.join(dir, 's1/subagents/agent-n7.jsonl'), `${JSON.stringify(call('late', 'y'))}\n`);
    expect((await read(reader)).agents).toMatchObject({ n7: [waits('late', 'y')] });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('reads no more than its share at once, and gets further the next time', async () => {
    const reader = new AgentToolUsesReader();
    const long = 'x'.repeat(3 * 1024 * 1024);
    const files = Math.ceil(READ_BYTES_MAX / long.length) + 1;
    for (let i = 0; i < files; i++) agent(`n${i}`, [prompt, call(`c${i}`, long), result(`c${i}`)]);
    expect(Object.values((await read(reader)).agents)).toContain('unreadable');
    await read(reader);
    expect(new Set(Object.values((await read(reader)).agents).map((of) => JSON.stringify(of)))).toEqual(new Set(['[]']));
  });
});
