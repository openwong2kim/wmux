// The chat-v2 host stops the agent of a chat nobody uses and resumes it with
// the next message, and keeps every agent that still has something to lose.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatPaneEdge, ChatPaneState } from '../../../../shared/chatv2/paneState';
import { ApprovalRegistry } from '../../../approvals/ApprovalRegistry';
import { ClaudeDriver } from '../claude/claudeDriver';
import { CodexDriver } from '../codex/codexDriver';
import { createChatV2Host } from '../host';
import type { ChatV2Host, ChatV2HostDeps } from '../types';
import { FakeClaude, tick, until } from './fakeClaude';
import { FakeCodex, THREAD_ID } from './fakeCodex';

vi.mock('../../../../shared/execEnv', () => ({
  agentExecEnv: async (env: NodeJS.ProcessEnv) => ({ ...env }),
}));

const PANE = 'pty-idle-1';
const IDLE_MS = 40;
/** Long enough for several idle windows: what is still running then is kept. */
const KEPT_MS = IDLE_MS * 5;
/** As Claude 2.1.358 saves one: its request records name every tool it has, called or not. */
const SAVED = '{"type":"user"}\n{"type":"api-request-shape","shape":{"tools":[{"name":"CronCreate","description":"Schedule a prompt"}]}}\n';
let dir: string;
let hosts: ChatV2Host[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatv2-idle-')); });
afterEach(async () => {
  for (const host of hosts) await host.dispose();
  hosts = [];
  FakeCodex.savedAt = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function rig(agent: 'claude' | 'codex' = 'claude', idleRestMs = IDLE_MS) {
  const claudes: FakeClaude[] = [];
  const codexes: FakeCodex[] = [];
  const pane = { free: true, runsAgent: false };
  const edges: Array<{ state: ChatPaneState; edge: ChatPaneEdge }> = [];
  const ref: { host?: ChatV2Host } = {};
  const configDir = path.join(dir, 'claude');
  fs.mkdirSync(configDir, { recursive: true });
  const registry = new ApprovalRegistry({
    wmuxDir: dir,
    now: () => Date.now(),
    readScreenTail: async () => null,
    writeToSession: () => false,
    answerNative: async (native, reply, sessionId) => ref.host?.answerNative(native, reply, sessionId) ?? 'unavailable',
    phoneDecisions: () => ({ native: true, stepwise: true }),
  });
  const session = { meta: { spawnCwd: dir, incarnationId: 'inc-1', env: { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: configDir }, cmd: '/bin/zsh' } };
  const deps: ChatV2HostDeps = {
    wmuxDir: dir,
    log: () => undefined,
    now: () => Date.now(),
    sessionManager: { getSession: ((id: string) => (id === PANE ? session : undefined)) as unknown as ChatV2HostDeps['sessionManager']['getSession'] },
    approvals: () => registry,
    paneFree: async () => pane.free,
    paneRunsAgent: async () => pane.runsAgent,
    writeToPane: () => true,
    sendTo: () => true,
    processIdentity: async () => ({ startTime: 'start-1', commandLine: '' }),
    killTree: async () => undefined,
    processProbe: () => 'gone',
    idleRestMs,
    drivers: () => {
      if (agent === 'codex') {
        const fake = new FakeCodex();
        codexes.push(fake);
        return new CodexDriver({ command: 'codex', backend: fake.backend() });
      }
      const fake = new FakeClaude();
      claudes.push(fake);
      return new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() });
    },
  };
  const host = createChatV2Host(deps);
  ref.host = host;
  hosts.push(host);
  host.onPaneState((state, edge) => edges.push({ state, edge }));
  const binding = () => host.bindingForPane(PANE)!;
  let sends = 0;
  return {
    host, pane, edges, claudes, codexes, registry,
    claude: () => claudes[claudes.length - 1],
    codex: () => codexes[codexes.length - 1],
    binding,
    status: () => host.statusForPane(PANE),
    create: async () => {
      const res = await host.call('create', { paneId: PANE, agent, mode: 'default' }, 'main');
      if (!res.ok) throw new Error(res.error.message);
      return res.binding;
    },
    send: (text = 'hello') => {
      sends += 1;
      return host.call('send', { paneId: PANE, chatSessionId: binding().chatSessionId, epoch: binding().epoch, clientMessageId: `msg-0000${sends}`, text }, 'main');
    },
    /** What Claude saves for the chat's conversation. */
    save: (text = SAVED) => {
      const project = path.join(configDir, 'projects', '-some-folder');
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, `${binding().providerSessionId}.jsonl`), text);
    },
  };
}

/** A chat with one finished turn, its conversation saved. */
async function spoken(r: ReturnType<typeof rig>) {
  const binding = await r.create();
  expect(await r.send()).toMatchObject({ ok: true });
  r.save();
  r.claude().out({ type: 'system', subtype: 'init', session_id: binding.providerSessionId, cwd: dir, permissionMode: 'default' });
  return binding;
}

function finish(fake: FakeClaude, sessionId: string | undefined): void {
  fake.out({ type: 'result', subtype: 'success', session_id: sessionId, usage: { input_tokens: 10, output_tokens: 5 } });
}

describe('chat v2 host: an idle chat', () => {
  it('stops the agent and resumes the same conversation with the next message, transcript and settings kept', async () => {
    const r = rig();
    const b = await spoken(r);
    r.claude().out({ type: 'stream_event', session_id: b.providerSessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi there' } } });
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
    // At rest, not failed: nothing is said about it, and the chat still holds its pane.
    expect(r.binding()).toMatchObject({ lastOutcome: 'completed', capabilities: { send: true, toTerminal: true } });
    expect(r.binding().error).toBeUndefined();
    expect(r.host.ownsPane(PANE)).toBe(true);
    expect(r.edges.at(-1)!.state).toMatchObject({ status: 'complete', holds: true });
    expect(r.edges.filter((e) => e.edge.announce)).toHaveLength(1);
    const before = r.host.sessionForPane(PANE)!.blocks.map((block) => [block.role, block.text]);
    expect(before).toEqual([['user', 'hello'], ['assistant', 'Hi there']]);

    expect(await r.send('again')).toMatchObject({ ok: true });
    expect(r.claudes).toHaveLength(2);
    expect(r.claude().args).toEqual(expect.arrayContaining(['--resume', b.providerSessionId]));
    expect(r.claude().stdin.filter((line) => line.type === 'user')).toHaveLength(1);
    expect(r.host.sessionForPane(PANE)!.blocks.map((block) => [block.role, block.text])).toEqual([...before, ['user', 'again']]);
  });

  it('starts a chat with no message yet as a new conversation under a fresh id', async () => {
    const r = rig();
    const b = await r.create();
    await until(() => r.status() === 'stopped');
    expect(await r.send()).toMatchObject({ ok: true });
    expect(r.claude().args).toContain('--session-id');
    expect(r.claude().args).not.toContain(b.providerSessionId);
  });

  it('holds a message that arrives while the agent is stopping, then resumes for it', async () => {
    const r = rig();
    const b = await spoken(r);
    const first = r.claude();
    // Slow to exit: stdin closes, the process stays until the kill.
    first.ignoresEof = true;
    finish(first, b.providerSessionId);
    await until(() => !!(r.host as unknown as { byPane: Map<string, { resting: unknown }> }).byPane.get(PANE)!.resting);
    expect(await r.send('again')).toMatchObject({ ok: true });
    expect(r.claudes).toHaveLength(2);
    expect(first.stdin.filter((line) => line.type === 'user')).toHaveLength(1);
    expect(r.claude().args).toContain('--resume');
  });

  it('keeps an agent whose turn runs, or that waits on an approval or a question', async () => {
    const r = rig();
    const b = await spoken(r);
    await tick(KEPT_MS);
    expect(r.status()).toBe('running');
    r.claude().canUseTool('req-1', 'Bash', { command: 'ls' }, 'tool-1');
    await until(() => r.status() === 'needs-input');
    await tick(KEPT_MS);
    expect(r.status()).toBe('needs-input');
    r.claude().out({ type: 'control_cancel_request', request_id: 'req-1' });
    r.claude().canUseTool('req-2', 'AskUserQuestion', { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }], multiSelect: false }] });
    await until(() => r.status() === 'needs-input');
    await tick(KEPT_MS);
    expect(r.status()).toBe('needs-input');
    expect(r.claudes).toHaveLength(1);
    r.claude().out({ type: 'control_cancel_request', request_id: 'req-2' });
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
  });

  it('keeps an agent with a background command, and stops it once that ended', async () => {
    const r = rig();
    const b = await spoken(r);
    const system = (record: Record<string, unknown>) => r.claude().out({ type: 'system', session_id: b.providerSessionId, ...record });
    system({ subtype: 'task_started', task_id: 't1', description: 'housekeeping', task_type: 'local_bash', ambient: true, is_backgrounded: true });
    finish(r.claude(), b.providerSessionId);
    // The transcript leaves an ambient task out, so the chat reads idle, but its process still works.
    await until(() => r.status() === 'idle');
    await tick(KEPT_MS);
    expect(r.status()).toBe('idle');
    system({ subtype: 'task_notification', task_id: 't1', status: 'completed', ambient: true });
    await until(() => r.status() === 'stopped');
  });

  it.each([
    ['a scheduled prompt', (r: ReturnType<typeof rig>) => r.claude().out({ type: 'assistant', session_id: r.binding().providerSessionId, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'CronCreate', input: { cron: '*/5 * * * *', prompt: 'ping' } }] } })],
    ['plan mode', (r: ReturnType<typeof rig>) => r.claude().out({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' })],
    ['a schedule an earlier process of the chat made', (r: ReturnType<typeof rig>) => r.save('{"type":"assistant","message":{"content":[{"type":"tool_use","id":"x","name":"CronCreate","input":{}}]}}\n')],
    ['a conversation Claude did not save', () => fs.rmSync(path.join(dir, 'claude', 'projects'), { recursive: true })],
    ['an agent in the pane', (r: ReturnType<typeof rig>) => { r.pane.free = false; r.pane.runsAgent = true; }],
  ])('keeps an agent it could not bring back as it was: %s', async (_name, change) => {
    const r = rig();
    const b = await spoken(r);
    change(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'idle');
    await tick(KEPT_MS);
    expect(r.status()).toBe('idle');
    expect(r.claudes).toHaveLength(1);
  });

  it('keeps an agent whose session a typed command changed', async () => {
    const r = rig();
    const b = await spoken(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() !== 'running');
    expect(await r.send('/model sonnet')).toMatchObject({ ok: true });
    r.save();
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'idle');
    const now = r.claudes.length;
    await tick(KEPT_MS);
    expect(r.status()).toBe('idle');
    expect(r.claudes).toHaveLength(now);
  });

  it('resumes beside a program started in the shell meanwhile, never beside an agent', async () => {
    const r = rig();
    const b = await spoken(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
    r.pane.free = false;
    r.pane.runsAgent = true;
    expect(await r.send('again')).toMatchObject({ ok: false, error: { code: 'agent-running-in-pane' } });
    r.pane.runsAgent = false;
    expect(await r.send('again')).toMatchObject({ ok: true });
    expect(r.claude().args).toContain('--resume');
  });

  it('counts the window from the last thing that happened', async () => {
    const r = rig('claude', 500);
    const b = await spoken(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'idle');
    // Well past one window in all, never a whole one apart.
    for (let i = 0; i < 6; i += 1) {
      await tick(120);
      r.claude().out({ type: 'stream_event', session_id: b.providerSessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '.' } } });
    }
    expect(r.status()).toBe('idle');
    await until(() => r.status() === 'stopped');
  });
});

describe('chat v2 host: an idle Codex chat', () => {
  const saved = () => path.join(dir, 'rollout.jsonl');

  async function finished(r: ReturnType<typeof rig>) {
    await r.create();
    expect(await r.send()).toMatchObject({ ok: true });
    r.codex().note('turn/started', { turn: { id: 'turn-1' } });
  }

  it('stops and resumes its thread', async () => {
    const r = rig('codex');
    fs.writeFileSync(saved(), '{}\n');
    FakeCodex.savedAt = saved();
    await finished(r);
    r.codex().note('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await until(() => r.status() === 'stopped');
    expect(await r.send('again')).toMatchObject({ ok: true });
    expect(r.codexes).toHaveLength(2);
    expect(r.codex().calls('thread/resume')[0].params).toMatchObject({ threadId: THREAD_ID });
  });

  it('keeps one with a background terminal, a sub-agent at work or no saved thread', async () => {
    const r = rig('codex');
    FakeCodex.savedAt = saved();
    await finished(r);
    const command = { type: 'commandExecution', id: 'call-1', command: 'npm run dev' };
    r.codex().note('item/started', { item: command });
    r.codex().out({ method: 'thread/status/changed', params: { threadId: 'sub-thread', status: { type: 'active' } } });
    r.codex().note('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await until(() => r.status() === 'idle');
    await tick(KEPT_MS);
    expect(r.status()).toBe('idle');
    // The command exits after its turn: its item completes then.
    r.codex().note('item/completed', { item: { ...command, status: 'completed' } });
    await tick(KEPT_MS);
    expect(r.status()).toBe('idle');
    r.codex().out({ method: 'thread/status/changed', params: { threadId: 'sub-thread', status: { type: 'idle' } } });
    await tick(KEPT_MS);
    expect(r.status()).toBe('idle');
    fs.writeFileSync(saved(), '{}\n');
    await until(() => r.status() === 'stopped');
    expect(r.codexes).toHaveLength(1);
  });
});
