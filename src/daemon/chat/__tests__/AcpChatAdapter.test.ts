import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';

const spawnAgent = vi.fn();
const stopAgent = vi.fn();
vi.mock('../agentProcess', () => ({
  spawnAgent: (...args: unknown[]) => spawnAgent(...args),
  stopAgent: (...args: unknown[]) => stopAgent(...args),
}));

import { AcpChatAdapter } from '../AcpChatAdapter';

// Wire pins for the chat-side ACP client (#1904 PR1): what wmux sends on
// `initialize`, how it answers `session/request_permission`, how session
// updates map to chat events, and the per-frame cap. The test plays the agent
// over in-memory stdio: no real agent process, no network.

type Frame = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SDK_PROTOCOL_VERSION = 1; // @agentclientprotocol/sdk 1.5.0 PROTOCOL_VERSION

/** A scripted ACP agent behind a fake child process: NDJSON in on stdin, out on stdout. */
class FakeAgent extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  received: Frame[] = [];
  private nextId = 1000;
  private waiting = new Map<number, (frame: Frame) => void>();

  constructor(private handle: (agent: FakeAgent, frame: Frame) => void) {
    super();
    createInterface({ input: this.stdin }).on('line', (line) => {
      const frame = JSON.parse(line) as Frame;
      this.received.push(frame);
      if (frame.method === undefined && this.waiting.has(frame.id)) {
        this.waiting.get(frame.id)?.(frame);
        this.waiting.delete(frame.id);
        return;
      }
      this.handle(this, frame);
    });
  }

  send(frame: Frame): void { this.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'); }
  reply(frame: Frame, result: unknown): void { this.send({ id: frame.id, result }); }
  update(sessionId: string, update: Frame): void { this.send({ method: 'session/update', params: { sessionId, update } }); }
  /** An agent → client request; resolves with the client's response frame. */
  request(method: string, params: unknown): Promise<Frame> {
    const id = ++this.nextId;
    return new Promise((resolve) => { this.waiting.set(id, resolve); this.send({ id, method, params }); });
  }
}

interface AgentScript {
  protocolVersion?: number;
  loadSession?: boolean;
  onLoad?: (agent: FakeAgent, frame: Frame) => void;
  onPrompt?: (agent: FakeAgent, frame: Frame) => void | Promise<void>;
}

function fakeAgent(script: AgentScript = {}): FakeAgent {
  const agent = new FakeAgent((a, frame) => {
    switch (frame.method) {
      case 'initialize':
        a.reply(frame, { protocolVersion: script.protocolVersion ?? SDK_PROTOCOL_VERSION,
          agentCapabilities: { loadSession: script.loadSession ?? false }, authMethods: [] });
        return;
      case 'session/new': a.reply(frame, { sessionId: 'sess-1' }); return;
      case 'session/load':
        script.onLoad?.(a, frame);
        a.reply(frame, {});
        return;
      case 'session/prompt':
        void (async () => {
          await script.onPrompt?.(a, frame);
          a.reply(frame, { stopReason: 'end_turn' });
        })();
        return;
      default:
    }
  });
  spawnAgent.mockReturnValue(agent);
  return agent;
}

function context(extra: Record<string, unknown> = {}) {
  return { cwd: '/tmp', env: {}, emit: vi.fn(), request: vi.fn(), disconnected: vi.fn(), ...extra };
}

const adapters: AcpChatAdapter[] = [];
function adapter(): AcpChatAdapter {
  const a = new AcpChatAdapter('/bin/agent', ['--acp']);
  adapters.push(a);
  return a;
}

afterEach(() => {
  for (const a of adapters.splice(0)) a.close();
  spawnAgent.mockReset();
  stopAgent.mockReset();
});

const QWEN_OPTIONS = [
  { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
];

describe('AcpChatAdapter', () => {
  it('spawns nothing when it is closed while the SDK is still loading', async () => {
    const adapter = new AcpChatAdapter('/bin/agent', []);
    const context = { cwd: '/tmp', env: {}, emit: vi.fn(), request: vi.fn(), disconnected: vi.fn() };
    const connecting = adapter.connect(context as never);
    adapter.close();
    await expect(connecting).rejects.toThrow('ACP adapter closed');
    expect(spawnAgent).not.toHaveBeenCalled();
  });
});

describe('AcpChatAdapter wire: initialize', () => {
  it('declares no client capabilities (never fs or terminal), the SDK protocol version and clientInfo wmux', async () => {
    const agent = fakeAgent();
    const session = await adapter().connect(context() as never);
    expect(session).toBe('sess-1');
    const init = agent.received.find((f) => f.method === 'initialize');
    expect(init?.params.protocolVersion).toBe(SDK_PROTOCOL_VERSION);
    // Exact shape: an empty object. Moving to Brain's `fs: false/false` is a deliberate wire change.
    expect(init?.params.clientCapabilities).toEqual({});
    expect(init?.params.clientCapabilities.fs?.readTextFile).toBeFalsy();
    expect(init?.params.clientCapabilities.fs?.writeTextFile).toBeFalsy();
    expect(init?.params.clientCapabilities.terminal).toBeFalsy();
    expect(init?.params.clientInfo).toEqual({ name: 'wmux', version: '1.0.0' });
    expect(agent.received.find((f) => f.method === 'session/new')?.params).toEqual({ cwd: '/tmp', mcpServers: [] });
  });

  it('rejects connect when the agent answers with another protocol version', async () => {
    fakeAgent({ protocolVersion: SDK_PROTOCOL_VERSION + 1 });
    await expect(adapter().connect(context() as never)).rejects.toThrow('Unsupported ACP protocol version');
  });
});

describe('AcpChatAdapter wire: session/request_permission', () => {
  async function permissionRoundTrip(answer: { optionId?: string }, sessionId = 'sess-1') {
    let response: Frame | undefined;
    fakeAgent({ onPrompt: async (a) => {
      response = await a.request('session/request_permission', {
        sessionId, toolCall: { toolCallId: 'tc-1', title: 'Edit notes.txt', rawInput: { path: 'notes.txt' } },
        options: QWEN_OPTIONS });
    } });
    const ctx = context({ request: vi.fn(async () => answer) });
    const a = adapter();
    await a.connect(ctx as never);
    await a.prompt('go', 'req-1');
    return { response, ctx };
  }

  it('asks the person with the tool call, and returns the selected option', async () => {
    const { response, ctx } = await permissionRoundTrip({ optionId: 'proceed_once' });
    expect(ctx.request).toHaveBeenCalledWith({ kind: 'permission', title: 'Edit notes.txt',
      detail: JSON.stringify({ path: 'notes.txt' }),
      options: [{ id: 'proceed_once', label: 'Allow' }, { id: 'cancel', label: 'Reject' }] });
    expect(response?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'proceed_once' } });
  });

  it('answers cancelled when the person picks no offered option', async () => {
    const { response, ctx } = await permissionRoundTrip({ optionId: 'not-offered' });
    expect(ctx.request).toHaveBeenCalledTimes(1);
    expect(response?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('answers cancelled, without asking, for another session', async () => {
    const { response, ctx } = await permissionRoundTrip({ optionId: 'proceed_once' }, 'sess-other');
    expect(ctx.request).not.toHaveBeenCalled();
    expect(response?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('answers cancelled, without asking, outside a turn', async () => {
    const agent = fakeAgent();
    const ctx = context({ request: vi.fn(async () => ({ optionId: 'proceed_once' })) });
    await adapter().connect(ctx as never);
    const response = await agent.request('session/request_permission', {
      sessionId: 'sess-1', toolCall: { toolCallId: 'tc-1', title: 'Edit notes.txt' }, options: QWEN_OPTIONS });
    expect(ctx.request).not.toHaveBeenCalled();
    expect(response.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});

describe('AcpChatAdapter wire: session/update mapping', () => {
  async function turn(updates: Frame[], extra: AgentScript = {}) {
    fakeAgent({ ...extra, onPrompt: (a) => { for (const u of updates) a.update('sess-1', u); } });
    const ctx = context();
    const a = adapter();
    await a.connect(ctx as never);
    await a.prompt('go', 'req-1');
    return ctx.emit.mock.calls.map(([event]) => event);
  }

  it('maps message and thought chunks to assistant_text, one growing message per run of one kind', async () => {
    const events = await turn([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hel' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } },
    ]);
    expect(events).toEqual([
      { id: 'req-1', kind: 'user_text', text: 'go', turnId: 'req-1' },
      { id: 'acp:1', kind: 'assistant_text', text: 'think', thinking: true, turnId: 'req-1' },
      { id: 'acp:2', kind: 'assistant_text', text: 'hel', thinking: false, turnId: 'req-1' },
      { id: 'acp:2', kind: 'assistant_text', text: 'hello', thinking: false, turnId: 'req-1' },
    ]);
  });

  it('drops user_message_chunk outside session/load', async () => {
    const events = await turn([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
    ]);
    expect(events.map((e) => [e.kind, e.text])).toEqual([['user_text', 'go'], ['assistant_text', 'ok']]);
  });

  it('replays user_message_chunk as user_text during session/load', async () => {
    fakeAgent({ loadSession: true, onLoad: (a, frame) => {
      a.update(frame.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier ask' } });
      a.update(frame.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } });
    } });
    const ctx = context({ sessionId: 'sess-old' });
    const a = adapter();
    expect(await a.connect(ctx as never)).toBe('sess-old');
    expect(a.capabilities.resume).toBe(true);
    expect(ctx.emit.mock.calls.map(([event]) => event)).toEqual([
      { id: 'acp:1', kind: 'user_text', text: 'earlier ask', turnId: '' },
      { id: 'acp:2', kind: 'assistant_text', text: 'earlier answer', thinking: false, turnId: '' },
    ]);
  });

  it('maps tool_call then a completed tool_call_update with a diff to tool_use and tool_result', async () => {
    const events = await turn([
      { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Edit notes.txt', kind: 'edit', status: 'pending',
        rawInput: { path: 'notes.txt' } },
      { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed',
        content: [{ type: 'diff', path: 'notes.txt', oldText: 'old', newText: 'new' }] },
    ]);
    const input = JSON.stringify({ path: 'notes.txt' });
    expect(events[1]).toEqual({ id: 'tc-1', kind: 'tool_use', toolUseId: 'tc-1', name: 'Edit notes.txt',
      argSummary: input, input: { n: 0, bytes: input.length, inline: input, truncated: false }, turnId: 'req-1' });
    expect(events[2]).toMatchObject({ id: 'tc-1:result', kind: 'tool_result', toolUseId: 'tc-1', ok: true, diffLike: true,
      turnId: 'req-1', files: [{ path: 'notes.txt', patch: 'Before:\nold\nAfter:\nnew', truncated: false }] });
    expect(events).toHaveLength(3);
  });

  it('maps plan to a thinking checklist keyed by the turn', async () => {
    const events = await turn([{ sessionUpdate: 'plan', entries: [
      { content: 'read', priority: 'high', status: 'completed' },
      { content: 'write', priority: 'low', status: 'pending' },
    ] }]);
    expect(events[1]).toEqual({ id: 'plan:req-1', kind: 'assistant_text', thinking: true,
      text: '- [x] read\n- [ ] write', turnId: 'req-1' });
  });

  it('caps one message at 128 000 characters', async () => {
    const events = await turn([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a'.repeat(100_000) } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b'.repeat(100_000) } },
    ]);
    const last = events[events.length - 1];
    expect(last.id).toBe('acp:1');
    expect(last.text).toHaveLength(128_000);
    expect(last.text.endsWith('b'.repeat(28_000))).toBe(true);
  });
});

describe('AcpChatAdapter wire: frame cap', () => {
  it('disconnects and stops the agent on a line over 4 MiB', async () => {
    const agent = fakeAgent();
    const ctx = context();
    await adapter().connect(ctx as never);
    expect(stopAgent).not.toHaveBeenCalled();
    agent.stdout.write('x'.repeat(4 * 1024 * 1024 + 1));
    await vi.waitFor(() => expect(ctx.disconnected).toHaveBeenCalledWith('ACP protocol frame too large'), { timeout: 5_000 });
    expect(stopAgent).toHaveBeenCalledWith(agent);
  });
});
