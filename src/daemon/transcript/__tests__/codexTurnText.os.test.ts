import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentSignal } from '../../../shared/hooks/signal-types';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { codexTurnText, MAX_READ_BYTES } from '../codexTurnText';
import { RunHistoryStore } from '../../history/RunHistoryStore';

const THREAD = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
let home: string;
let file: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-codex-text-'));
  fs.mkdirSync(path.join(home, 'sessions'));
  file = path.join(home, 'sessions', `rollout-test-${THREAD}.jsonl`);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const event = (payload: unknown) => JSON.stringify({ timestamp: '2026-12-23T00:00:00Z', type: 'event_msg', payload }) + '\n';
const start = (turn: string) => event({ type: 'task_started', turn_id: turn });
const end = (turn: string) => event({ type: 'task_complete', turn_id: turn });
const abort = (turn: string) => event({ type: 'turn_aborted', turn_id: turn });
const say = (turn: string, text: string, thread = THREAD) =>
  event({ type: 'item_completed', thread_id: thread, turn_id: turn, item: { type: 'AgentMessage', content: [{ type: 'Text', text }] } });
const reason = (turn: string) => event({ type: 'item_completed', turn_id: turn, item: { type: 'Reasoning', content: [{ type: 'Text', text: 'private' }] } });
const meta = (extra: object = {}) => JSON.stringify({ type: 'session_meta', payload: { id: THREAD, source: 'cli', ...extra } }) + '\n';
const write = (...lines: string[]) => fs.writeFileSync(file, lines.join(''));
const append = (...lines: string[]) => fs.appendFileSync(file, lines.join(''));
const stop = (payload: Record<string, unknown> = { 'turn-id': 't2' }): AgentSignal =>
  ({ kind: 'agent.stop', agent: 'codex', agentSessionId: THREAD, cwd: '/repo', payload: { transcript_path: file, ...payload }, ts: 100 });
const read = (signal = stop(), waitMs = 60) => codexTurnText(signal, { env: { CODEX_HOME: home }, waitMs, pollMs: 10 });

describe('the last assistant text of one Codex turn', () => {
  it('quotes the named turn out of several, as written, for both bridges’ turn id keys', async () => {
    write(meta(), start('t1'), say('t1', 'one'), end('t1'),
      start('t2'), say('t2', 'looking'), say('t2', 'two\n```ts\nx\n```'), reason('t2'), end('t2'),
      start('t3'), say('t3', 'three'), end('t3'));
    expect(await read()).toBe('two\n```ts\nx\n```');
    expect(await read(stop({ turn_id: 't1' }))).toBe('one');
  });
  it('reads the untagged agent_message records of older CLIs inside the turn only', async () => {
    write(meta(), start('t1'), event({ type: 'agent_message', message: 'one' }), end('t1'),
      start('t2'), event({ type: 'agent_message', message: 'two' }), end('t2'));
    expect(await read()).toBe('two');
  });
  it('waits for a completion flushed after the Stop, and never settles for a mid-turn message', async () => {
    write(meta({ base_instructions: 'x'.repeat(200 * 1024) }), start('t1'), say('t1', 'one'), end('t1'), start('t2'), say('t2', 'looking'));
    expect(await read()).toBeUndefined();
    const reading = read(stop(), 5_000);
    const final = say('t2', 'done') + end('t2');
    await deliberateSleep(30, 'lets a few 10 ms polls of the reader pass first; any order passes');
    append(final.slice(0, 40));
    await deliberateSleep(30, 'lets a few 10 ms polls of the reader pass first; any order passes');
    append(final.slice(40));
    expect(await reading).toBe('done');
  });
  it('waits for a rollout bound only after the Stop', async () => {
    let bound = false;
    const reading = codexTurnText(stop({ 'turn-id': 't2', transcript_path: undefined }), { env: { CODEX_HOME: home }, waitMs: 5_000, pollMs: 10,
      binding: () => (bound ? { agent: 'codex', sessionId: THREAD, cwd: '/repo', transcriptPath: file, ts: 1 } : undefined) });
    await deliberateSleep(30, 'lets a few 10 ms polls of the reader pass first; any order passes');
    write(meta(), start('t2'), say('t2', 'two'), end('t2'));
    bound = true;
    expect(await reading).toBe('two');
  });
  it('says nothing for a turn with no text, an aborted turn, or a Stop that names no turn', async () => {
    write(meta(), start('t1'), say('t1', 'one'), end('t1'), start('t2'), reason('t2'), end('t2'), start('t3'), say('t3', 'cut'), abort('t3'));
    expect(await read()).toBeUndefined();
    expect(await read(stop({ 'turn-id': 't3' }))).toBeUndefined();
    expect(await read(stop({}))).toBeUndefined();
  });
  it('never quotes another thread, a sub-agent’s rollout or a file outside the account’s sessions', async () => {
    write(meta(), start('t2'), say('t2', 'mine'), say('t2', 'nested', OTHER), end('t2'));
    expect(await read()).toBe('mine');
    // The pane is bound to this thread, the Stop is another one's.
    expect(await codexTurnText({ ...stop({ 'turn-id': 't2', transcript_path: undefined }), agentSessionId: OTHER },
      { env: { CODEX_HOME: home }, waitMs: 0, binding: () => ({ agent: 'codex', sessionId: THREAD, cwd: '/repo', transcriptPath: file, ts: 1 }) })).toBeUndefined();
    write(meta({ source: { subagent: { other: 'review' } } }), start('t2'), say('t2', 'nested'), end('t2'));
    expect(await read()).toBeUndefined();
    // Its first line is long, or still being written when the Stop arrives.
    const nested = meta({ base_instructions: 'x'.repeat(200 * 1024), source: { subagent: { other: 'review' } } });
    write(nested, start('t2'), say('t2', 'nested'), end('t2'));
    expect(await read()).toBeUndefined();
    write(nested.slice(0, 1000));
    const reading = read(stop(), 5_000);
    await deliberateSleep(30, 'lets a few 10 ms polls of the reader pass first; any order passes');
    append(nested.slice(1000), start('t2'), say('t2', 'nested'), end('t2'));
    expect(await reading).toBeUndefined();
    const outside = path.join(home, path.basename(file));
    fs.writeFileSync(outside, meta() + start('t2') + say('t2', 'x') + end('t2'));
    expect(await read(stop({ 'turn-id': 't2', transcript_path: outside }))).toBeUndefined();
  });
  // The other spelling on a win32 runner is the 8.3 temp dir (C:\Users\RUNNER~1), so every test here covers it there.
  it('reads the rollout when CODEX_HOME is spelled in another letter case than on disk', async (ctx) => {
    const typed = path.join(path.dirname(home), path.basename(home).toUpperCase());
    if (!fs.existsSync(typed)) return ctx.skip(); // A case-sensitive file system: another folder.
    write(meta(), start('t2'), say('t2', 'two'), end('t2'));
    const signal = stop({ 'turn-id': 't2', transcript_path: path.join(typed, 'sessions', path.basename(file)) });
    expect(await codexTurnText(signal, { env: { CODEX_HOME: typed }, waitMs: 60, pollMs: 10 })).toBe('two');
    // Still only the account's own sessions: a home that does not hold the file is refused.
    const other = path.join(home, 'other');
    fs.mkdirSync(path.join(other, 'sessions'), { recursive: true });
    expect(await codexTurnText(signal, { env: { CODEX_HOME: other }, waitMs: 0 })).toBeUndefined();
  });
  it('reads a very long rollout from its tail, and gives up on one that outgrows the read budget', async () => {
    const filler = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(64 * 1024) } }) + '\n';
    write(meta(), start('t1'), say('t1', 'one'), end('t1'), start('t2'), ...Array.from({ length: 200 }, () => filler), say('t2', 'two'), end('t2'));
    expect(fs.statSync(file).size).toBeGreaterThan(10 * MAX_READ_BYTES);
    expect(await read()).toBe('two');
    // t1's completion is far outside the tail.
    expect(await read(stop({ 'turn-id': 't1' }))).toBeUndefined();
    const reading = read(stop({ 'turn-id': 't9' }), 60_000);
    await deliberateSleep(30, 'lets a few 10 ms polls of the reader pass first; any order passes');
    append(...Array.from({ length: 20 }, () => filler));
    expect(await reading).toBeUndefined();
  });
  it('fills each of two quick turns’ entries with its own words, one write each, after the pane closed', async () => {
    const store = new RunHistoryStore(home);
    const ingest = (turn: string, ts: number) => store.ingest('pane', {}, { source: 'hook', decision: 'emit', hookKind: 'agent.stop', status: 'complete',
      agent: 'Codex CLI', message: 'Codex finished', signal: { ...stop({ 'turn-id': turn }), ts } });
    write(meta(), start('t1'), say('t1', 'one'));
    const first = ingest('t1', 100)!;
    const firstText = read(stop({ 'turn-id': 't1' }), 5_000);
    append(end('t1'), start('t2'), say('t2', 'two'));
    const second = ingest('t2', 200)!;
    const secondText = read(stop(), 5_000);
    append(end('t2'));
    store.interrupted('pane', 300); // The pane closed: no active run, so nothing is added.
    store.setSummary(second, (await secondText)!);
    store.setSummary(first, (await firstText)!);
    expect(new RunHistoryStore(home).list().entries.map(e => e.summary)).toEqual(['two', 'one']);
  });
});
