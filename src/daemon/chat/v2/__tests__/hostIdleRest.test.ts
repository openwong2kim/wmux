// The chat-v2 host stops the agent of a chat nobody uses and resumes it with
// the next message, and keeps every agent that still has something to lose.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatPaneEdge, ChatPaneState } from '../../../../shared/chatv2/paneState';
import { ApprovalRegistry } from '../../../approvals/ApprovalRegistry';
import { ClaudeDriver } from '../claude/claudeDriver';
import { claudeConversationSaved } from '../claude/claudeRest';
import { CodexDriver } from '../codex/codexDriver';
import { createChatV2Host } from '../host';
import type { ProcessTreeEntry } from '../../../AgentProcessTracker';
import type { ChatV2Host, ChatV2HostDeps, ChatV2TerminalDeps } from '../types';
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
  /** What a search of the process table for the chat's conversation finds. */
  const holders: ProcessTreeEntry[] = [];
  const edges: Array<{ state: ChatPaneState; edge: ChatPaneEdge }> = [];
  const ref: { host?: ChatV2Host } = {};
  /** MCP servers the next agent finds still connecting. */
  const connecting: string[] = [];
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
    terminal: { processesWithArg: async () => holders } as unknown as ChatV2TerminalDeps,
    processProbe: () => 'gone',
    idleRestMs,
    drivers: () => {
      if (agent === 'codex') {
        const fake = new FakeCodex();
        fake.mcpServers = [...connecting];
        codexes.push(fake);
        return new CodexDriver({ command: 'codex', backend: fake.backend() });
      }
      const fake = new FakeClaude();
      fake.mcpServers = Object.fromEntries(connecting.map((name) => [name, 'pending']));
      claudes.push(fake);
      return new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() });
    },
  };
  const host = createChatV2Host(deps);
  ref.host = host;
  hosts.push(host);
  host.onPaneState((state, edge) => edges.push({ state, edge }));
  const binding = () => host.bindingForPane(PANE)!;
  const params = (text: string, n: number) => ({ paneId: PANE, chatSessionId: binding().chatSessionId, epoch: binding().epoch, clientMessageId: `msg-0000${n}`, text });
  let sends = 0;
  return {
    host, deps, pane, holders, edges, claudes, codexes, registry, connecting,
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
      return host.call('send', params(text, sends), 'main');
    },
    /** The next send, past call()'s own wait for a stop under way. */
    sendLate: (text: string) => {
      sends += 1;
      return (host as unknown as { send: (p: unknown) => Promise<unknown> }).send(params(text, sends));
    },
    live: () => (host as unknown as { byPane: Map<string, { resting: unknown }> }).byPane.get(PANE)!,
    told: () => claudes[claudes.length - 1].stdin.filter((line) => line.type === 'user').length,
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

const toolCall = (name: string, extra: Record<string, unknown> = {}) => (r: ReturnType<typeof rig>) => r.claude().out({
  type: 'assistant', session_id: r.binding().providerSessionId, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name, input: {} }] }, ...extra,
});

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

  it.each([['before it is taken', 'send'], ['just as it is taken', 'sendLate']] as const)('holds a message that arrives while the agent is stopping, %s, then resumes for it', async (_when, send) => {
    const r = rig();
    const b = await spoken(r);
    const first = r.claude();
    // Slow to exit: it stays when stdin closes, and for a while when killed.
    first.ignoresEof = true;
    first.killTakesMs = 200;
    finish(first, b.providerSessionId);
    await until(() => !!r.live().resting);
    expect(await r[send]('again')).toMatchObject({ ok: true });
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
    ['a scheduled prompt', toolCall('CronCreate')],
    ['an MCP server it used', toolCall('mcp__playwright__browser_navigate')],
    ['an MCP server its sub-agent used', toolCall('mcp__playwright__browser_navigate', { parent_tool_use_id: 'agent-1' })],
    ['plan mode', (r: ReturnType<typeof rig>) => r.claude().out({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' })],
    ['a schedule an earlier process of the chat made', (r: ReturnType<typeof rig>) => r.save('{"type":"assistant","message":{"content":[{"type":"tool_use","id":"x","name":"CronCreate","input":{}}]}}\n')],
    ['a conversation Claude did not save', () => fs.rmSync(path.join(dir, 'claude', 'projects'), { recursive: true })],
    ['a process that may hold its conversation, as the next start would find', (r: ReturnType<typeof rig>) => { r.holders.push({ pid: 900, ppid: 1, name: 'node.exe' }); }],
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

  it('stops an agent that used only the wmux tools, or an MCP server of an earlier process', async () => {
    const r = rig();
    const b = await spoken(r);
    r.save('{"type":"assistant","message":{"content":[{"type":"tool_use","id":"x","name":"mcp__playwright__browser_navigate","input":{}}]}}\n');
    toolCall('mcp__wmux__pane_list')(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
  });

  it('gives a resumed agent its message once its MCP servers are up', async () => {
    const r = rig();
    const b = await spoken(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
    r.connecting.push('github', 'docs');
    const sent = r.send('again');
    const told = () => r.claude().stdin.filter((line) => line.type === 'user').length;
    await until(() => r.claudes.length === 2 && r.status() === 'running');
    r.claude().mcpServers = { github: 'connected', docs: 'pending' };
    await tick(KEPT_MS);
    expect(told()).toBe(0);
    r.claude().mcpServers = { github: 'connected', docs: 'failed' };
    expect(await sent).toMatchObject({ ok: true });
    expect(told()).toBe(1);
  });

  it('keeps a new agent whose MCP servers are still starting, and holds nothing back for them', async () => {
    const r = rig();
    r.connecting.push('docs');
    const b = await spoken(r);
    expect(r.told()).toBe(1);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'idle');
    await tick(KEPT_MS);
    expect(r.status()).toBe('idle');
    r.claude().mcpServers = { docs: 'connected' };
    await until(() => r.status() === 'stopped');
  });

  /** A resumed agent whose first message waits for its servers. */
  async function waiting(r: ReturnType<typeof rig>) {
    const b = await spoken(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
    r.connecting.push('docs');
    const sent = r.send('again');
    const file = path.join(dir, 'chat-sessions', 'v2', `${b.chatSessionId}.json`);
    await until(() => r.claudes.length === 2 && fs.readFileSync(file, 'utf8').includes('"held":true'));
    return { b, sent, file };
  }

  it('never gives a waiting message to a conversation a terminal took over', async () => {
    const r = rig();
    const { b, sent } = await waiting(r);
    // The servers come up while the takeover is still being saved, so its agent still runs.
    const host = r.host as unknown as { persistNow: (live: unknown) => Promise<boolean> };
    const persist = host.persistNow.bind(host);
    let release = (): void => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    host.persistNow = async (live) => { host.persistNow = persist; await slow; return persist(live); };
    r.host.terminalHolds('pty-other', 'claude', b.providerSessionId!, true);
    r.claude().mcpServers = { docs: 'connected' };
    expect(await sent).toMatchObject({ ok: false });
    expect(r.told()).toBe(0);
    release();
  });

  it('takes a waiting message as new when it is sent again after a daemon restart', async () => {
    const r = rig();
    const { b, sent, file } = await waiting(r);
    const saved = fs.readFileSync(file, 'utf8');
    await r.host.dispose();
    await sent;
    fs.writeFileSync(file, saved);
    r.connecting.length = 0;
    const next = createChatV2Host(r.deps);
    hosts.push(next);
    const again = { paneId: PANE, chatSessionId: b.chatSessionId, clientMessageId: 'msg-00002', text: 'again' };
    await next.start();
    const epoch = () => next.bindingForPane(PANE)!.epoch;
    const answer = await next.call('send', { ...again, epoch: epoch() }, 'main');
    expect(answer).toMatchObject({ ok: true });
    expect(answer).not.toHaveProperty('duplicate');
    expect(r.told()).toBe(1);
    // Delivered now, so the same message once more is a duplicate.
    expect(await next.call('send', { ...again, epoch: epoch() }, 'main')).toMatchObject({ ok: true, duplicate: true });
  });

  it('leaves no file open after it read a saved conversation', async () => {
    const opened = vi.spyOn(fs, 'createReadStream');
    const r = rig();
    const b = await r.create();
    r.save(`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"x","name":"CronCreate","input":{}}]}}\n${'{"type":"user"}\n'.repeat(20_000)}`);
    expect(await claudeConversationSaved(b.providerSessionId!, { CLAUDE_CONFIG_DIR: path.join(dir, 'claude') })).toBe(false);
    expect((opened.mock.results.at(-1)!.value as fs.ReadStream).destroyed).toBe(true);
    opened.mockRestore();
  });

  it('does not wait for the servers of a Claude that cannot name them', async () => {
    const r = rig();
    const b = await spoken(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
    const sent = r.send('again');
    await until(() => r.claudes.length === 2);
    r.claude().mcpServers = null;
    expect(await sent).toMatchObject({ ok: true });
  });

  it('never sends a message that is stopped while it waits for the servers', async () => {
    const r = rig();
    const b = await spoken(r);
    finish(r.claude(), b.providerSessionId);
    await until(() => r.status() === 'stopped');
    r.connecting.push('docs');
    const sent = r.send('again');
    await until(() => r.claudes.length === 2 && r.status() === 'running');
    // The host hands the message over once it is on disk.
    await until(() => (r.claude().stdin.filter((line) => (line.request as { subtype?: string } | undefined)?.subtype === 'mcp_status').length > 1));
    expect(await r.host.call('interrupt', { paneId: PANE, chatSessionId: r.binding().chatSessionId }, 'main')).toMatchObject({ ok: true, interrupted: true });
    expect(await sent).toMatchObject({ ok: false, error: { code: 'driver-failed' } });
    r.claude().mcpServers = { docs: 'connected' };
    // The agent is still there for the next one.
    expect(await r.send('once more')).toMatchObject({ ok: true });
    expect(r.claude().stdin.filter((line) => line.type === 'user')).toHaveLength(1);
    expect(r.claudes).toHaveLength(2);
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

  it.each([['playwright', 'idle'], ['wmux', 'stopped']])('that used the MCP server %s ends up %s', async (server, status) => {
    const r = rig('codex');
    fs.writeFileSync(saved(), '{}\n');
    FakeCodex.savedAt = saved();
    await finished(r);
    r.codex().note('item/started', { item: { type: 'mcpToolCall', id: 'call-1', server, tool: 'open' } });
    r.codex().note('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await until(() => r.status() !== 'running');
    await tick(KEPT_MS);
    expect(r.status()).toBe(status);
  });

  it('gives a resumed thread its message once its MCP servers are up', async () => {
    const r = rig('codex');
    fs.writeFileSync(saved(), '{}\n');
    FakeCodex.savedAt = saved();
    await finished(r);
    r.codex().note('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await until(() => r.status() === 'stopped');
    r.connecting.push('github', 'docs');
    const sent = r.send('again');
    await until(() => r.codexes.length === 2 && r.status() === 'running');
    r.codex().note('mcpServer/startupStatus/updated', { name: 'github', status: 'ready' });
    await tick(KEPT_MS);
    expect(r.codex().calls('turn/start')).toHaveLength(0);
    r.codex().note('mcpServer/startupStatus/updated', { name: 'docs', status: 'failed' });
    expect(await sent).toMatchObject({ ok: true });
    expect(r.codex().calls('turn/start')).toHaveLength(1);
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
