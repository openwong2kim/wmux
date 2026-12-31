import fs from 'node:fs';
import type { ChatPaneState } from '../../../../shared/chatv2/paneState';
import { CHATV2_RUNNING_REFRESH_MS } from '../../../../shared/chatv2/limits';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatV2EventsPush } from '../../../../shared/chatv2/ipc';
import { ApprovalRegistry } from '../../../approvals/ApprovalRegistry';
import { DECISION_V2_WEB_ANSWER } from '../../../approvals/types';
import type { DaemonEvent } from '../../../../shared/rpc';
import { ChatSessionService } from '../../ChatSessionService';
import { CHATV2_STOP_GRACE_MS } from '../../../../shared/chatv2/limits';
import { sessionNeedsInput } from '../../../../shared/chatv2/session';
import { ChildBackend } from '../childBackend';
import { ClaudeDriver } from '../claude/claudeDriver';
import { createChatV2Host } from '../host';
import { ChatV2Store } from '../store';
import type { ChatV2Host, ChatV2HostDeps } from '../types';
import { FakeClaude, tick, until } from './fakeClaude';
import { deliberateSleep } from '../../../../test-utils/waitFor';

// The login-shell PATH probe would run the user's real shell.
vi.mock('../../../../shared/execEnv', () => ({
  agentExecEnv: async (env: NodeJS.ProcessEnv) => ({ ...env, PATH: `${env.PATH ?? ''}:/opt/login/bin` }),
}));

const PANE = 'pty-chat-1';
let dir: string;
/** Every host a test made, so none is still writing into `dir` when it goes. */
let hosts: ChatV2Host[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatv2-host-')); });
afterEach(async () => {
  // A test that timed out under fake timers never reached its own restore, and
  // dispose() and the retry below need real ones.
  vi.useRealTimers();
  // dispose() waits (up to its timeout) for the record each host is writing.
  // Newest first, one at a time: several hosts can hold the same record.
  for (const host of hosts.reverse()) await host.dispose();
  hosts = [];
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Rig {
  host: ChatV2Host;
  /** The pane is closed and a new one opened under the same id. */
  replacePane: () => void;
  registry: ApprovalRegistry | null;
  fakes: FakeClaude[];
  pushes: Array<{ clientId: string; push: ChatV2EventsPush }>;
  clock: { now: number };
  paneFree: { value: boolean };
  sockets: Map<string, boolean>;
  identity: { value: { startTime: string; commandLine: string } | null };
  killed: number[];
  dropped: string[];
  /** Set to a promise to hold paneFree until it settles. */
  paneGate: { value: Promise<void> | null };
  backends: ChildBackend[];
  /** What was typed into the anchor shell. */
  typed: string[];
  /** The anchor shell's empty-prompt input revision, or null when not at an empty prompt. */
  prompt: { revision: number | null };
  /** What signal 0 says about a driver pid. */
  probe: { value: 'gone' | 'exists' | 'unknown' };
  fake(): FakeClaude;
}

const PANE_ENV = { PATH: '/usr/bin', WMUX_WORKSPACE_ID: 'ws-1', CLAUDECODE: '1', WMUX_AUTH_TOKEN: 'x' };

function rig(options: { registry?: boolean; nativeOn?: boolean; paneEnv?: Record<string, string>; stubborn?: boolean; paneCwd?: string; panePid?: number; driverCwd?: ChatV2HostDeps['driverCwd']; terminalBindings?: ChatV2HostDeps['terminalBindings']; onFake?: (fake: FakeClaude, index: number) => void } = {}): Rig {
  const r = {
    fakes: [] as FakeClaude[],
    pushes: [] as Rig['pushes'],
    clock: { now: 100_000 },
    paneFree: { value: true },
    sockets: new Map<string, boolean>(),
    identity: { value: { startTime: 'start-1', commandLine: '' } as { startTime: string; commandLine: string } | null },
    killed: [] as number[],
    dropped: [] as string[],
    paneGate: { value: null },
    backends: [] as ChildBackend[],
    typed: [] as string[],
    prompt: { revision: 1 as number | null },
    probe: { value: 'gone' as 'gone' | 'exists' | 'unknown' },
  } as Rig;
  r.fake = () => r.fakes[r.fakes.length - 1];
  let host: ChatV2Host | null = null;
  r.registry = options.registry === false ? null : new ApprovalRegistry({
    wmuxDir: dir,
    now: () => r.clock.now,
    readScreenTail: async () => null,
    writeToSession: () => false,
    answerNative: (native, reply, sessionId) => host!.answerNative(native, reply, sessionId),
    phoneDecisions: () => ({ native: options.nativeOn ?? true, stepwise: true }),
  });
  let incarnation = 0;
  const makePane = () => ({
    // An explicit shell: the resume command's grammar follows it, not the test host's platform.
    meta: {
      spawnCwd: dir,
      incarnationId: `inc-${++incarnation}`,
      ...(options.paneCwd !== undefined ? { cwd: options.paneCwd } : {}),
      ...(options.panePid !== undefined ? { pid: options.panePid } : {}),
      env: options.paneEnv ?? PANE_ENV,
      cmd: '/bin/zsh',
    },
    promptLog: { size: 1, isCommandRunning: () => false },
    bridge: { isEmptyShellPrompt: () => r.prompt.revision !== null, getInputRevision: () => r.prompt.revision ?? 0 },
  });
  let paneSession = makePane();
  r.replacePane = () => { paneSession = makePane(); };
  const deps: ChatV2HostDeps = {
    wmuxDir: dir,
    log: () => undefined,
    now: () => r.clock.now,
    sessionManager: {
      // One stable session object per pane, as the session manager keeps them.
      getSession: ((id: string) => (id === PANE ? paneSession : undefined)) as unknown as ChatV2HostDeps['sessionManager']['getSession'],
    },
    approvals: () => r.registry,
    paneFree: async () => {
      await r.paneGate.value;
      return r.paneFree.value;
    },
    writeToPane: (_id: string, data: string) => { r.typed.push(data); return true; },
    processProbe: () => r.probe.value,
    sendTo: (clientId: string, event: DaemonEvent) => {
      if (r.sockets.get(clientId) === false) return false;
      r.pushes.push({ clientId, push: event.data as ChatV2EventsPush });
      return true;
    },
    dropClient: (clientId) => r.dropped.push(clientId),
    processIdentity: async () => r.identity.value,
    killTree: async (pid) => { r.killed.push(pid); },
    ...(options.driverCwd ? { driverCwd: options.driverCwd } : {}),
    ...(options.terminalBindings ? { terminalBindings: options.terminalBindings } : {}),
    drivers: () => {
      const fake = new FakeClaude();
      fake.stubborn = options.stubborn ?? false;
      options.onFake?.(fake, r.fakes.length);
      r.fakes.push(fake);
      const backend = fake.backend();
      r.backends.push(backend);
      return new ClaudeDriver({ settingSources: 'project', command: 'claude', backend });
    },
  };
  host = createChatV2Host(deps);
  r.host = host;
  hosts.push(host);
  return r;
}

async function created(r: Rig) {
  const res = await r.host.call('create', { paneId: PANE, agent: 'claude', mode: 'default', model: 'haiku' }, 'main');
  if (!res.ok) throw new Error(res.error.code);
  return res.binding;
}

async function sent(r: Rig, text = 'hello', clientMessageId = 'msg-00001') {
  const b = r.host.bindingForPane(PANE)!;
  return r.host.call('send', { paneId: PANE, chatSessionId: b.chatSessionId, epoch: b.epoch, clientMessageId, text }, 'main');
}

describe('chat v2 host', () => {
  it('creates, sends, streams and ends a turn, with the driver env pinned to the pane', async () => {
    const r = rig();
    await r.host.call('subscribe', { paneId: PANE }, 'main');
    const binding = await created(r);
    expect(binding).toMatchObject({ status: 'idle', agent: 'claude', mode: 'default', model: 'haiku', seq: 2 });
    const env = r.fake().env;
    expect(env).toMatchObject({ WMUX_PTY_ID: PANE, WMUX_GATE: '0', WMUX_WORKSPACE_ID: 'ws-1' });
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.WMUX_AUTH_TOKEN).toBeUndefined();

    const res = await sent(r);
    expect(res).toEqual({ ok: true, clientMessageId: 'msg-00001', seq: 3 });
    expect(r.host.statusForPane(PANE)).toBe('running');
    // How the newest turn ended rides on the binding, and only once it has ended.
    expect(r.host.bindingForPane(PANE)!.lastOutcome).toBeUndefined();
    r.fake().out({ type: 'stream_event', session_id: 's', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi there' } } });
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    await tick(150);
    expect(r.host.bindingForPane(PANE)!.lastOutcome).toBe('completed');
    const events = r.pushes.flatMap((p) => p.push.events);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    const last = r.pushes[r.pushes.length - 1].push;
    expect(last.blockCount).toBe(r.host.sessionForPane(PANE)!.blocks.length);
    expect(r.host.sessionForPane(PANE)!.blocks.map((b) => b.role)).toEqual(['user', 'assistant']);

    // A repeated send is answered from the ledger; a changed one is refused.
    expect(await sent(r)).toEqual({ ok: true, clientMessageId: 'msg-00001', seq: 3, duplicate: true });
    expect(await sent(r, 'other')).toMatchObject({ ok: false, error: { code: 'client-message-conflict' } });
    await r.host.dispose();
  });

  it('changes model and effort between turns: live when the agent takes it, else by a restart on the same conversation', async () => {
    const r = rig();
    const binding = await created(r);
    r.fake().controlAnswer = () => 'success';
    const live = await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, model: 'opus', effort: 'high' }, 'main');
    expect(live).toMatchObject({ ok: true, applied: 'live', binding: { model: 'opus', status: 'idle' } });
    expect(r.fakes).toHaveLength(1);
    expect(r.host.sessionForPane(PANE)!.modelSettings.effort).toBe('high');
    // Refused while a turn runs.
    await sent(r);
    expect(await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, effort: 'low' }, 'main')).toMatchObject({ ok: false, error: { code: 'turn-running' } });
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    // max is a start flag only: it restarts on the same conversation with the new options.
    const restarted = await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, effort: 'max' }, 'main');
    expect(restarted).toMatchObject({ ok: true, applied: 'restarted', binding: { status: 'idle' } });
    expect(r.fakes).toHaveLength(2);
    expect(r.fake().args).toEqual(expect.arrayContaining(['--model=opus', '--effort=max', '--resume', binding.providerSessionId]));
    // An effort the agent does not take is refused.
    expect(await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, effort: 'ultra' }, 'main')).toMatchObject({ ok: false, error: { code: 'invalid-params' } });
    await r.host.dispose();
  });

  it('refuses a model the agent says no to without a restart, and restarts a chat with no message yet on a fresh session id', async () => {
    const r = rig();
    const binding = await created(r);
    r.fake().controlAnswer = () => 'error';
    expect(await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, model: 'opus' }, 'main'))
      .toMatchObject({ ok: false, error: { code: 'invalid-params' } });
    expect(r.fakes).toHaveLength(1);
    expect(r.host.bindingForPane(PANE)).toMatchObject({ model: 'haiku', status: 'idle' });
    // The model lands, then the effort is refused: the chat records the model that runs.
    r.fake().controlAnswer = (subtype) => (subtype === 'set_model' ? 'success' : 'error');
    expect(await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, model: 'opus', effort: 'low' }, 'main'))
      .toMatchObject({ ok: false, error: { code: 'invalid-params' } });
    expect(r.host.bindingForPane(PANE)).toMatchObject({ model: 'opus', status: 'idle' });
    expect(r.host.sessionForPane(PANE)!.modelSettings.effort ?? '').toBe('');
    // Nothing was said yet, so there is no conversation to resume.
    const restarted = await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, effort: 'max' }, 'main');
    expect(restarted).toMatchObject({ ok: true, applied: 'restarted' });
    expect(r.fakes).toHaveLength(2);
    expect(r.fake().args).not.toContain('--resume');
    expect(r.fake().args).not.toContain(binding.providerSessionId);
    expect(r.fake().args).toContain('--effort=max');
    expect(await sent(r)).toMatchObject({ ok: true });
    await r.host.dispose();
  });

  it('keeps the send lock with the change that took it last, not with one that let go of it before saving', async () => {
    const r = rig();
    const binding = await created(r);
    r.fake().controlAnswer = () => 'success';
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const save = ChatV2Store.prototype.save;
    let saving = 0;
    const spy = vi.spyOn(ChatV2Store.prototype, 'save').mockImplementation(async function (this: ChatV2Store, record) {
      saving += 1;
      await gate;
      return save.call(this, record);
    });
    try {
      // The first change lets go of the lock and waits on its save.
      const first = r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, model: 'opus' }, 'main');
      await until(() => saving > 0);
      // The second takes it and waits on the agent.
      r.fake().controlAnswer = () => undefined;
      const controls = () => r.fake().stdin.filter((line) => line.type === 'control_request' && (line.request as { subtype?: string }).subtype !== 'initialize');
      const before = controls().length;
      const second = r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, effort: 'high' }, 'main');
      await until(() => controls().length > before);
      open();
      expect(await first).toMatchObject({ ok: true, applied: 'live' });
      // The first change's end left the second one's lock alone.
      expect(await sent(r)).toMatchObject({ ok: false, error: { code: 'turn-running' } });
      for (const line of controls().slice(before)) r.fake().out({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: {} } });
      expect(await second).toMatchObject({ ok: true, applied: 'live' });
      expect(await sent(r)).toMatchObject({ ok: true });
    } finally {
      spy.mockRestore();
    }
    await r.host.dispose();
  });

  it('falls back on a fresh session id and saves it when a change fails to start a chat with no message yet', async () => {
    const r = rig({ onFake: (fake, index) => { if (index === 1) { fake.handshake = false; fake.exitOnSpawn = true; } } });
    const binding = await created(r);
    const failed = await r.host.call('configure', { paneId: PANE, chatSessionId: binding.chatSessionId, effort: 'max' }, 'main');
    expect(failed).toMatchObject({ ok: false });
    expect(r.fakes).toHaveLength(3);
    const failedId = r.fakes[1].args[r.fakes[1].args.indexOf('--session-id') + 1];
    const fallbackId = r.fakes[2].args[r.fakes[2].args.indexOf('--session-id') + 1];
    expect(r.fakes[2].args).not.toContain('--resume');
    expect(new Set([binding.providerSessionId, failedId, fallbackId]).size).toBe(3);
    expect(r.host.bindingForPane(PANE)).toMatchObject({ status: 'idle', providerSessionId: fallbackId });
    await until(() => JSON.stringify(new ChatV2Store(path.join(dir, 'chat-sessions', 'v2')).load(() => undefined)).includes(fallbackId));
    await r.host.dispose();
  });

  it('sends a non-image file as its own path and refuses a non-image inside the staging directory', async () => {
    const r = rig();
    const binding = await created(r);
    const file = path.join(dir, 'notes.md');
    fs.writeFileSync(file, '# notes');
    const ok = await r.host.call('send', { paneId: PANE, chatSessionId: binding.chatSessionId, epoch: binding.epoch, clientMessageId: 'msg-file1', text: 'read this', attachments: [file] }, 'main');
    expect(ok).toMatchObject({ ok: true });
    const user = r.host.sessionForPane(PANE)!.blocks.find((b) => b.role === 'user')!;
    expect(user.attachments).toEqual([expect.objectContaining({ kind: 'file', name: 'notes.md', path: file })]);
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    const stagingDir = path.join(dir, 'chatv2-attachments');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'x.txt'), 'x');
    const refused = await r.host.call('send', { paneId: PANE, chatSessionId: binding.chatSessionId, epoch: r.host.bindingForPane(PANE)!.epoch, clientMessageId: 'msg-file2', text: 'and this', attachments: [path.join(stagingDir, 'x.txt')] }, 'main');
    expect(refused).toMatchObject({ ok: false, error: { code: 'attachment-refused' } });
    await r.host.dispose();
  });

  it('refuses to start while an agent or process runs in the pane', async () => {
    const r = rig();
    r.paneFree.value = false;
    const res = await r.host.call('create', { paneId: PANE, agent: 'claude', mode: 'default' }, 'main');
    expect(res).toMatchObject({ ok: false, error: { code: 'agent-running-in-pane' } });
    expect(r.fakes).toHaveLength(0);
    expect(r.host.bindingForPane(PANE)).toBeNull();
  });

  it('raises exactly one approval card per tool call', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    r.fake().toolUse('toolu_1', 'Write', { file_path: `${dir}/a.txt`, content: 'a' });
    r.fake().canUseTool('req-1', 'Write', { file_path: `${dir}/a.txt`, content: 'a' }, 'toolu_1');
    r.fake().canUseTool('req-1', 'Write', { file_path: `${dir}/a.txt`, content: 'a' }, 'toolu_1');
    await until(() => r.host.statusForPane(PANE) === 'needs-input');
    await tick(20);
    expect(r.registry!.list().pending.filter((p) => p.sessionId === PANE)).toHaveLength(1);
    const cards = r.host.sessionForPane(PANE)!.blocks.filter((b) => b.approval);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ role: 'tool', tool: { callId: 'toolu_1' }, approval: { requestId: 'req-1' } });
    await r.host.dispose();
  });

  it('sends one control_response when the desktop and a phone answer at once', async () => {
    const r = rig();
    const binding = await created(r);
    await sent(r);
    r.fake().canUseTool('req-2', 'Bash', { command: 'touch x' }, 'toolu_2');
    await until(() => r.registry!.list().pending.length === 1);
    // An answer right away waits for the card to be recorded, then is too soon.
    const record = r.registry!.list().pending[0];
    // Too soon: buttons arm CHATV2_ANSWER_ARM_MS after the request.
    const early = await r.host.call('answer', { paneId: PANE, chatSessionId: binding.chatSessionId, requestId: 'req-2', decision: 'allow' }, 'main');
    expect(early).toMatchObject({ ok: false, error: { code: 'approval-refused', message: 'answer-too-soon' } });
    r.clock.now += 2_000;
    const fingerprint = (r.registry as unknown as { requests: Array<{ id: string; formFingerprint?: string }> })
      .requests.find((q) => q.id === record.id)!.formFingerprint!;
    const [desktop, phone] = await Promise.all([
      r.host.call('answer', { paneId: PANE, chatSessionId: binding.chatSessionId, requestId: 'req-2', decision: 'allow' }, 'main'),
      r.registry!.resolve({
        id: record.id,
        decision: 'deny',
        resolvedBy: 'web',
        decisionV2Answer: DECISION_V2_WEB_ANSWER,
        decisionAnswer: { formFingerprint: fingerprint, clientAnswerId: 'phone-1', action: 'deny' },
      }),
    ]);
    await tick(20);
    expect(r.fake().responses('req-2')).toHaveLength(1);
    expect([desktop.ok, phone.ok].filter(Boolean)).toHaveLength(1);
    const card = r.host.sessionForPane(PANE)!.blocks.find((b) => b.approval?.requestId === 'req-2')!;
    expect(card.approval!.decided).toBe(desktop.ok ? 'allow' : 'deny');
    await r.host.dispose();
  });

  async function failClosed(r: Rig) {
    await r.host.call('subscribe', { paneId: PANE }, 'main');
    await created(r);
    await sent(r);
    r.fake().canUseTool('req-3', 'Bash', { command: 'ls' }, 'toolu_3');
    await until(() => r.fake().responses('req-3').length === 1);
    expect(r.fake().responses('req-3')[0]).toMatchObject({ behavior: 'deny' });
    await until(() => r.host.sessionForPane(PANE)!.blocks.some((b) => b.approval?.decided === 'cancelled'));
    const types = r.pushes.flatMap((p) => p.push.events.map((e) => e.event.type));
    const requested = types.indexOf('approval.requested');
    // The cancel is stamped right after the card, never before it (a no-op).
    expect(requested).toBeGreaterThan(-1);
    expect(types[requested + 1]).toBe('approval.resolved');
    expect(r.host.statusForPane(PANE)).toBe('running');
    const pushedStatuses = r.pushes.flatMap((p) => (p.push.binding ? [p.push.binding.status] : []));
    expect(pushedStatuses).not.toContain('needs-input');
  }

  it('denies at once when there is no registry', async () => {
    const r = rig({ registry: false });
    await failClosed(r);
    expect(r.registry).toBeNull();
    await r.host.dispose();
  });

  it('keeps a card answerable from the desktop when native phone decisions are off', async () => {
    const r = rig({ nativeOn: false });
    const binding = await created(r);
    await sent(r);
    r.fake().canUseTool('req-3', 'Bash', { command: 'ls' }, 'toolu_3');
    await until(() => r.host.statusForPane(PANE) === 'needs-input');
    expect(r.fake().responses('req-3')).toHaveLength(0);
    // The phone sees a view-only card it cannot answer.
    const record = r.registry!.list().pending[0];
    r.clock.now += 2_000;
    const phone = await r.registry!.resolve({ id: record.id, decision: 'approve', resolvedBy: 'web', decisionV2Answer: DECISION_V2_WEB_ANSWER, decisionAnswer: { formFingerprint: 'x', clientAnswerId: 'p', action: 'approve' } });
    expect(phone).toMatchObject({ ok: false, reason: 'answer-in-terminal' });
    r.clock.now -= 2_000;
    const answer = (decision: 'allow' | 'deny') => r.host.call('answer', { paneId: PANE, chatSessionId: binding.chatSessionId, requestId: 'req-3', decision }, 'main');
    expect(await answer('allow')).toMatchObject({ ok: false, error: { message: 'answer-too-soon' } });
    r.clock.now += 2_000;
    const [first, second] = await Promise.all([answer('allow'), answer('deny')]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    await tick(10);
    expect(r.fake().responses('req-3')).toEqual([{ behavior: 'allow', updatedInput: { command: 'ls' } }]);
    await until(() => r.registry!.list().pending.length === 0);
    expect(r.host.sessionForPane(PANE)!.blocks.find((b) => b.approval)!.approval!.decided).toBe('allow');
    await r.host.dispose();
  });

  it('expires pending approvals when the turn ends and when the driver exits', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    r.fake().canUseTool('req-4', 'Bash', { command: 'ls' }, 'toolu_4');
    await until(() => r.registry!.list().pending.length === 1);
    r.fake().result();
    await until(() => r.registry!.list().pending.length === 0);
    expect(r.host.sessionForPane(PANE)!.blocks.find((b) => b.approval)!.approval!.decided).toBe('cancelled');

    await sent(r, 'again', 'msg-00002');
    r.fake().canUseTool('req-5', 'Bash', { command: 'ls' }, 'toolu_5');
    await until(() => r.registry!.list().pending.length === 1);
    r.fake().exit(1, null);
    await until(() => r.host.statusForPane(PANE) === 'stopped');
    await until(() => r.registry!.list().pending.length === 0);
    expect(r.host.bindingForPane(PANE)!.error).toMatchObject({ code: 'driver-failed' });
    expect(r.host.sessionForPane(PANE)!.busy).toBeFalsy();
    await r.host.dispose();
  });

  it('dispose waits for the expiry its own stop sets off, past the record\'s last save', async () => {
    const r = rig();
    // The stop's expiry holds in the registry until released.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const expire = r.registry!.expireNative.bind(r.registry!);
    const expiring = vi.spyOn(r.registry!, 'expireNative').mockImplementation(async (...args) => { await gate; return expire(...args); });
    // Every save of the chat record from the start: begun (the store's
    // mkdir), begun after the expiry, and finished (its rename).
    const chatDir = path.join(dir, 'chat-sessions', 'v2');
    const saves = { begun: 0, afterExpiry: 0, done: 0 };
    const mkdir = fs.promises.mkdir.bind(fs.promises);
    const rename = fs.promises.rename.bind(fs.promises);
    const mkdirs = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (target, options) => {
      if (String(target) === chatDir) {
        saves.begun++;
        if (expiring.mock.calls.length) saves.afterExpiry++;
      }
      return mkdir(target, options);
    });
    const renames = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      try {
        await rename(from, to);
      } finally {
        if (path.dirname(String(to)) === chatDir) saves.done++;
      }
    });
    try {
      await created(r);
      await sent(r);
      r.fake().canUseTool('req-6', 'Bash', { command: 'ls' }, 'toolu_6');
      await until(() => r.host.statusForPane(PANE) === 'needs-input');
      let disposed = false;
      const disposing = r.host.dispose().then(() => { disposed = true; });
      await until(() => expiring.mock.calls.length === 1);
      // The stop set the expiry off before dispose's own save. Once a save
      // begun after it has finished and none is left running or queued (a
      // queued one begins within the same turn as the last one ends),
      // nothing but the expiry holds dispose.
      await until(() => saves.afterExpiry > 0 && saves.begun === saves.done);
      expect(disposed).toBe(false);
      release();
      await disposing;
      expect(r.registry!.list().pending).toHaveLength(0);
    } finally {
      release();
      expiring.mockRestore();
      mkdirs.mockRestore();
      renames.mockRestore();
    }
  });

  it('leaves no orphan across a daemon restart, and kills only an identity match', async () => {
    const first = rig();
    await created(first);
    await sent(first);
    const pid = first.fake().pid!;
    const providerSessionId = first.host.bindingForPane(PANE)!.providerSessionId!;
    // The daemon dies without disposing: the record still names the process.

    const mismatch = rig();
    mismatch.identity.value = { startTime: 'start-1', commandLine: 'claude -p --resume someone-else' };
    await mismatch.host.start();
    expect(mismatch.killed).toEqual([]);

    // A second crash of the same record: the first restart cleared the
    // process, so write it back the way the crashed daemon left it.
    const file = path.join(dir, 'chat-sessions', 'v2', `${first.host.bindingForPane(PANE)!.chatSessionId}.json`);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    stored.process = { pid, startTime: 'start-1', marker: providerSessionId };
    fs.writeFileSync(file, JSON.stringify(stored));
    const matching = rig();
    matching.identity.value = { startTime: 'start-1', commandLine: `claude -p --session-id ${providerSessionId}` };
    await matching.host.start();
    expect(matching.killed).toEqual([pid]);
    expect(matching.host.statusForPane(PANE)).toBe('stopped');
    const session = matching.host.sessionForPane(PANE)!;
    expect(session.busy).toBeFalsy();
    expect(session.blocks[0]).toMatchObject({ role: 'user', outcome: 'failed' });
    // The next send resumes the same conversation.
    expect(await sent(matching, 'resume me', 'msg-00009')).toMatchObject({ ok: true });
    expect(matching.fake().args.join(' ')).toContain(`--resume ${providerSessionId}`);
    await first.fake().exit(0, null);
    await matching.host.dispose();
  });

  // #2398: a daemon from before the native read stored the DMTF start time.
  it('still sweeps a driver whose record holds a pre-#2398 DMTF start time', async () => {
    const first = rig();
    await created(first);
    await sent(first);
    const pid = first.fake().pid!;
    const providerSessionId = first.host.bindingForPane(PANE)!.providerSessionId!;
    const file = path.join(dir, 'chat-sessions', 'v2', `${first.host.bindingForPane(PANE)!.chatSessionId}.json`);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    stored.process = { pid, startTime: '20260727142800.123456+540', marker: providerSessionId };
    fs.writeFileSync(file, JSON.stringify(stored));
    // The same instant as a FILETIME, which is what the daemon reads now.
    const matching = rig();
    matching.identity.value = { startTime: '134296036801234567', commandLine: `claude -p --session-id ${providerSessionId}` };
    await matching.host.start();
    expect(matching.killed).toEqual([pid]);
    await first.fake().exit(0, null);
    await matching.host.dispose();
  });

  it('drops a socket that cannot take a push', async () => {
    const r = rig();
    await r.host.call('subscribe', { paneId: PANE }, 'gone');
    r.sockets.set('gone', false);
    await created(r);
    r.sockets.set('gone', true);
    await sent(r);
    await tick(150);
    expect(r.pushes.filter((p) => p.clientId === 'gone')).toHaveLength(0);
    expect(r.dropped).toContain('gone');
    await r.host.dispose();
  });

  it('serves a capped body in full', async () => {
    const r = rig();
    const binding = await created(r);
    await sent(r);
    const big = 'x'.repeat(40 * 1024);
    r.fake().out({ type: 'stream_event', session_id: 's', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: big } } });
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    const block = r.host.sessionForPane(PANE)!.blocks.find((b) => b.role === 'assistant')!;
    expect(block.overflow?.text).toBe(true);
    const body = await r.host.call('bodies', { paneId: PANE, chatSessionId: binding.chatSessionId, epoch: binding.epoch, blockId: block.id, field: 'text' }, 'main');
    expect(body).toEqual({ ok: true, text: big });
    await r.host.dispose();
  });

  it('keeps the managed-chat respond path away from a chat-v2 pane', async () => {
    const r = rig();
    await created(r);
    const service = new ChatSessionService({ directory: dir, providers: [], pane: () => undefined, changed: () => undefined });
    await expect(service.respond(PANE, 'n', 'req', {})).resolves.toEqual({ ok: false, error: 'Answer this request in chat' });
    const binding = r.host.bindingForPane(PANE)!;
    await r.host.call('close', { paneId: PANE, chatSessionId: binding.chatSessionId }, 'main');
    await expect(service.respond(PANE, 'n', 'req', {})).resolves.toEqual({ ok: false, error: 'Request expired or session changed' });
    await r.host.dispose();
  });

  it('keeps full bodies across a turn end, the next save and a reload, served in pages', async () => {
    const r = rig();
    const binding = await created(r);
    await sent(r);
    const big = Array.from({ length: 300 * 1024 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
    r.fake().out({ type: 'stream_event', session_id: 's', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: big } } });
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    // A second turn saves the record again from a rebased (capped) shadow.
    await sent(r, 'again', 'msg-00002');
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    const block = r.host.sessionForPane(PANE)!.blocks.find((b) => b.role === 'assistant')!;
    const read = async (host: ChatV2Host, epoch: string): Promise<string> => {
      let text = '';
      let offset: number | undefined;
      for (let page = 0; page < 10; page++) {
        const res = await host.call('bodies', { paneId: PANE, chatSessionId: binding.chatSessionId, epoch, blockId: block.id, field: 'text', ...(offset !== undefined ? { offset } : {}) }, 'main');
        if (!res.ok) throw new Error(res.error.code);
        expect(Buffer.byteLength(JSON.stringify(res))).toBeLessThan(1024 * 1024);
        text += res.text;
        if (res.nextOffset === undefined) return text;
        offset = res.nextOffset;
      }
      throw new Error('too many pages');
    };
    expect(await read(r.host, r.host.bindingForPane(PANE)!.epoch)).toBe(big);
    await r.host.dispose();
    const reloaded = rig();
    await reloaded.host.start();
    expect(await read(reloaded.host, reloaded.host.bindingForPane(PANE)!.epoch)).toBe(big);
    await reloaded.host.dispose();
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')('runs the driver in the shell\'s real working directory, and where the pane started when it cannot be read', async () => {
    const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chatv2-cwd-')));
    const shell = spawn('sleep', ['30'], { cwd: work, stdio: 'ignore' });
    try {
      await deliberateSleep(100, 'not yet converted (#2363): lets the spawned shell start; nothing to poll');
      // The reported directory is ignored: the shell process's own directory decides.
      const r = rig({ panePid: shell.pid!, paneCwd: '/elsewhere' });
      expect(await r.host.call('bindingForPane', { paneId: PANE }, 'main')).toMatchObject({ ok: true, binding: null, cwd: work });
      await created(r);
      expect(r.fake().cwd).toBe(work);
      expect(r.host.sessionForPane(PANE)?.cwd).toBe(work);
      await r.host.call('close', { paneId: PANE, chatSessionId: r.host.bindingForPane(PANE)!.chatSessionId }, 'main');
      await r.host.dispose();
    } finally {
      shell.kill();
    }
    const gone = spawn('true');
    await new Promise((resolve) => gone.on('exit', resolve));
    const fallback = rig({ panePid: gone.pid!, paneCwd: work });
    await created(fallback);
    expect(fallback.fake().cwd).not.toBe(work);
    expect(fallback.host.sessionForPane(PANE)?.cwd).toBe(fallback.fake().cwd);
    await fallback.host.dispose();
  });

  it('refuses a create whose pane was replaced while its directory was looked up', async () => {
    let release!: () => void;
    const r = rig({ driverCwd: () => new Promise((resolve) => { release = () => resolve('/work'); }) });
    const pending = r.host.call('create', { paneId: PANE, agent: 'claude', mode: 'default' }, 'main');
    await new Promise((resolve) => setTimeout(resolve, 0));
    r.replacePane();
    release();
    expect(await pending).toMatchObject({ ok: false, error: { code: 'pane-not-found' } });
    expect(r.fakes).toHaveLength(0);
    await r.host.dispose();
  });

  it('runs the driver with the pane credentials and endpoint, without nesting markers, on the login PATH', async () => {
    const r = rig({ paneEnv: {
      ...PANE_ENV,
      ANTHROPIC_API_KEY: 'sk-test',
      ANTHROPIC_BASE_URL: 'https://gateway.example',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_SESSION_ID: 'parent',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      AI_AGENT: 'claude',
      CLAUDE_EFFORT: 'max',
      CLAUDE_CODE_EFFORT_LEVEL: 'low',
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'my-model',
    } });
    await created(r);
    const env = r.fake().env;
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'https://gateway.example', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_CUSTOM_MODEL_OPTION: 'my-model' });
    for (const key of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT', 'WMUX_AUTH_TOKEN', 'CLAUDE_EFFORT', 'CLAUDE_CODE_EFFORT_LEVEL']) {
      expect(env[key]).toBeUndefined();
    }
    expect(env.PATH).toBe('/usr/bin:/opt/login/bin');
    await r.host.dispose();
  });

  it('refuses to start on a pane account whose folder is gone, instead of the default account', async () => {
    const r = rig({ paneEnv: { ...PANE_ENV, CLAUDE_CONFIG_DIR: path.join(dir, 'no-such-account') } });
    const res = await r.host.call('create', { paneId: PANE, agent: 'claude', mode: 'default' }, 'main');
    expect(res).toMatchObject({ ok: false, error: { code: 'driver-unavailable' } });
    expect(r.fakes).toHaveLength(0);
  });

  it('leaves no driver when a close lands while the pane check or the start is pending', async () => {
    const r = rig();
    const binding = await created(r);
    r.fake().exit(1, null);
    await until(() => r.host.statusForPane(PANE) === 'stopped');
    let release!: () => void;
    r.paneGate.value = new Promise<void>((resolve) => { release = resolve; });
    const sending = sent(r);
    await tick(10);
    expect(await r.host.call('close', { paneId: PANE, chatSessionId: binding.chatSessionId }, 'main')).toEqual({ ok: true });
    release();
    expect(await sending).toMatchObject({ ok: false });
    expect(r.fakes).toHaveLength(1);

    // dispose while a create waits on the pane check
    const other = rig();
    let releaseOther!: () => void;
    other.paneGate.value = new Promise<void>((resolve) => { releaseOther = resolve; });
    const creating = other.host.call('create', { paneId: PANE, agent: 'claude', mode: 'default' }, 'main');
    await tick(10);
    await other.host.dispose();
    releaseOther();
    expect(await creating).toMatchObject({ ok: false });
    expect(other.fakes).toHaveLength(0);
  });

  it('keeps a driver that did not exit, refuses to restart it, and lets go once it exits', async () => {
    const r = rig({ stubborn: true });
    const binding = await created(r);
    const closed = await r.host.call('close', { paneId: PANE, chatSessionId: binding.chatSessionId }, 'main');
    expect(closed).toMatchObject({ ok: false, error: { code: 'driver-failed' } });
    expect(r.host.statusForPane(PANE)).toBe('failed');
    expect(await sent(r)).toMatchObject({ ok: false, error: { code: 'driver-failed' } });
    const file = path.join(dir, 'chat-sessions', 'v2', `${binding.chatSessionId}.json`);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).process).toMatchObject({ pid: r.fake().pid });
    r.fake().exit(0, null);
    await until(() => r.host.statusForPane(PANE) === 'stopped');
    expect(await r.host.call('close', { paneId: PANE, chatSessionId: binding.chatSessionId }, 'main')).toEqual({ ok: true });
  }, 15_000);

  it('records no process identity it could not read', async () => {
    const r = rig();
    r.identity.value = null;
    const binding = await created(r);
    const file = path.join(dir, 'chat-sessions', 'v2', `${binding.chatSessionId}.json`);
    await until(() => fs.existsSync(file));
    await tick(20);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).process).toBeUndefined();
    await r.host.dispose();
  });

  it('takes a send off the ledger when it was not delivered or not saved', async () => {
    const r = rig();
    const binding = await created(r);
    const backend = r.backends[0];
    const write = backend.write.bind(backend);
    backend.write = (line: string) => (line.includes('"type":"user"') ? Promise.reject(new Error('pipe')) : write(line));
    expect(await sent(r)).toMatchObject({ ok: false, error: { code: 'driver-failed' } });
    backend.write = write;
    // The same id is a new attempt, not a duplicate of a message that never left.
    const retried = await sent(r);
    expect(retried).toMatchObject({ ok: true });
    expect(retried).not.toHaveProperty('duplicate');
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');

    // A directory where the record file goes: the save's rename onto it fails
    // on every platform (permissions do not make a folder read-only on Windows).
    const file = path.join(dir, 'chat-sessions', 'v2', `${binding.chatSessionId}.json`);
    await until(() => {
      try {
        fs.rmSync(file, { force: true });
        fs.mkdirSync(file);
        return true;
      } catch {
        return false; // a queued save landed in between; swap again
      }
    });
    try {
      const before = r.fake().stdin.filter((l) => l.type === 'user').length;
      expect(await sent(r, 'unsaved', 'msg-00003')).toMatchObject({ ok: false, error: { code: 'driver-failed' } });
      expect(r.fake().stdin.filter((l) => l.type === 'user').length).toBe(before);
    } finally {
      fs.rmdirSync(file);
    }
    expect(await sent(r, 'unsaved', 'msg-00003')).toMatchObject({ ok: true });
    await r.host.dispose();
  });

  it('follows a new provider session id and keeps the argv marker for the sweep', async () => {
    const r = rig();
    const binding = await created(r);
    await sent(r);
    const moved = '11111111-2222-4333-8444-555555555555';
    r.fake().out({ type: 'system', subtype: 'status', session_id: moved });
    await until(() => r.host.bindingForPane(PANE)!.providerSessionId === moved);
    const file = path.join(dir, 'chat-sessions', 'v2', `${binding.chatSessionId}.json`);
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).providerSessionId === moved);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).process.marker).toBe(binding.providerSessionId);
    await r.host.dispose();
  });
});

describe('chat v2 host: handoff and interrupt guards', () => {
  it('hands an idle chat to the terminal: driver reaped, tombstone, resume typed, later sends refused', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    const b = r.host.bindingForPane(PANE)!;
    expect(b.capabilities.toTerminal).toBe(true);
    const res = await r.host.call('toTerminal', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main');
    expect(res).toEqual({ ok: true });
    expect(r.host.statusForPane(PANE)).toBe('handed-off');
    expect(r.typed).toEqual([`cd -- '${dir}' && claude --resume ${b.providerSessionId} '--model=haiku'\r`]);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'chat-sessions', 'v2', `${b.chatSessionId}.json`), 'utf8'));
    expect(stored.state).toBe('handed-off');
    expect(stored.process).toBeUndefined();
    expect(await sent(r, 'again', 'msg-00002')).toMatchObject({ ok: false, error: { code: 'handed-off' } });
    expect(r.fakes).toHaveLength(1);
    await r.host.dispose();
  });

  it('gives way when a terminal in another pane binds its conversation, and only then (#2730)', async () => {
    const r = rig();
    await r.host.call('subscribe', { paneId: PANE }, 'main');
    await created(r);
    await sent(r);
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    const b = r.host.bindingForPane(PANE)!;
    const id = b.providerSessionId!;
    // Another conversation, another agent, and the chat's own pane (its driver's hooks carry it) change nothing.
    r.host.terminalHolds('pty-other', 'claude', '0d6f1c2e-9b8a-4c3d-8e7f-112233445566', true);
    r.host.terminalHolds('pty-other', 'codex', id, true);
    r.host.terminalHolds(PANE, 'claude', id, true);
    await tick(20);
    expect(r.host.statusForPane(PANE)).toBe('idle');
    expect(r.host.activeSessionIds()).toEqual([id]);

    // The terminal is never refused: the call returns nothing and throws nothing.
    expect(r.host.terminalHolds('pty-other', 'claude', id, true)).toBeUndefined();
    await until(() => r.host.statusForPane(PANE) === 'handed-off');
    expect(r.host.bindingForPane(PANE)).toMatchObject({ status: 'handed-off', continuedIn: { paneId: 'pty-other' }, capabilities: { send: false } });
    // No active chat names the id any more, so nothing typed in that terminal is refused for it.
    expect(r.host.activeSessionIds()).toEqual([]);
    await until(() => {
      const file = path.join(dir, 'chat-sessions', 'v2', `${b.chatSessionId}.json`);
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      return stored.state === 'handed-off' && stored.continuedIn?.paneId === 'pty-other' && stored.process === undefined;
    });
    expect(await sent(r, 'again', 'msg-00002')).toMatchObject({ ok: false, error: { code: 'handed-off' } });
    expect(r.fakes).toHaveLength(1);
    expect(r.typed).toEqual([]);
    await r.host.dispose();
  });

  it('gives way in the middle of a turn, closing the turn in the transcript (#2730)', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    expect(r.host.statusForPane(PANE)).toBe('running');
    r.host.terminalHolds('pty-other', 'claude', r.host.bindingForPane(PANE)!.providerSessionId!, true);
    await until(() => r.host.statusForPane(PANE) === 'handed-off');
    await until(() => r.host.sessionForPane(PANE)!.busy === false);
    expect(await sent(r, 'again', 'msg-00002')).toMatchObject({ ok: false, error: { code: 'handed-off' } });
    expect(r.fakes).toHaveLength(1);
    await r.host.dispose();
  });

  it('types no resume when a terminal in another pane takes the conversation during a handoff (#2730)', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    const b = r.host.bindingForPane(PANE)!;
    let release!: () => void;
    r.paneGate.value = new Promise<void>((resolve) => { release = resolve; });
    const handing = r.host.call('toTerminal', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main');
    await tick(20);
    r.host.terminalHolds('pty-other', 'claude', b.providerSessionId!, true);
    await tick(20);
    release();
    expect(await handing).toMatchObject({ ok: false, error: { code: 'handoff-refused', message: expect.stringContaining('another pane') } });
    expect(r.typed).toEqual([]);
    expect(r.host.bindingForPane(PANE)).toMatchObject({ status: 'handed-off', continuedIn: { paneId: 'pty-other' } });
    expect(r.host.activeSessionIds()).toEqual([]);
    await r.host.dispose();
  });

  it('does not deliver a send whose save a terminal takeover overlapped (#2730)', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    await tick(150);
    const b = r.host.bindingForPane(PANE)!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const rename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => { await gate; return rename(from, to); });
    try {
      const sending = sent(r, 'again', 'msg-00002');
      await until(() => spy.mock.calls.length > 0);
      r.host.terminalHolds('pty-other', 'claude', b.providerSessionId!, true);
      release();
      expect(await sending).toMatchObject({ ok: false, error: { code: 'handed-off' } });
      expect(r.fake().stdin.filter((line) => line.type === 'user')).toHaveLength(1);
      await until(() => r.host.statusForPane(PANE) === 'handed-off');
    } finally {
      spy.mockRestore();
    }
    await r.host.dispose();
  });

  it('checks the terminals\' conversations once its records load, naming no pane for a folder-routed binding (#2730)', async () => {
    const first = rig();
    const b = await created(first);
    await first.host.dispose();
    const held = [{ paneId: 'pty-other', agent: 'claude', sessionId: b.providerSessionId!, paneExact: false }];
    const again = rig({ terminalBindings: () => held });
    await again.host.start();
    await until(() => again.host.statusForPane(PANE) === 'handed-off');
    const yielded = again.host.bindingForPane(PANE)!;
    expect(yielded.continuedIn).toEqual({});
    expect(again.host.activeSessionIds()).toEqual([]);
    await again.host.dispose();
  });

  it('refuses a handoff while a turn runs, and when the driver cannot be proven gone', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    const b = r.host.bindingForPane(PANE)!;
    expect(await r.host.call('toTerminal', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main'))
      .toMatchObject({ ok: false, error: { code: 'handoff-refused' } });
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    r.probe.value = 'unknown';
    expect(await r.host.call('toTerminal', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main'))
      .toMatchObject({ ok: false, error: { code: 'handoff-refused' } });
    expect(r.typed).toEqual([]);
    expect(r.host.statusForPane(PANE)).toBe('stopped');
    await r.host.dispose();
  });

  it('interrupts only the turn and epoch the caller names', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    const b = r.host.bindingForPane(PANE)!;
    const turnId = r.host.sessionForPane(PANE)!.blocks.find((x) => x.role === 'user')!.id;
    const base = { paneId: PANE, chatSessionId: b.chatSessionId };
    expect(await r.host.call('interrupt', { ...base, epoch: 'f'.repeat(16) }, 'main')).toMatchObject({ ok: false, error: { code: 'stale-epoch' } });
    expect(await r.host.call('interrupt', { ...base, epoch: b.epoch, turnId: '9.1' }, 'main')).toEqual({ ok: true, interrupted: false });
    expect(await r.host.call('interrupt', { ...base, epoch: b.epoch, turnId }, 'main')).toMatchObject({ ok: true });
    await r.host.dispose();
  });
});

/**
 * Settle `pending` under fake timers, moving the clock in steps and letting
 * real I/O (the registry's and the store's writes) run in between. The clock
 * moves until `pending` settles, however long that I/O takes: a timer armed
 * after the last step would never fire. The deadline is in real time (Date is
 * not faked) and inside the lane's 30 s, so a real hang fails here, by name.
 */
async function settleOnFakeClock<T>(pending: Promise<T>): Promise<T> {
  let done = false;
  void pending.catch(() => undefined).finally(() => { done = true; });
  const deadline = Date.now() + 20_000;
  while (!done) {
    if (Date.now() > deadline) throw new Error('not settled after 20 s of moving the fake clock');
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return pending;
}

describe('chat v2 host: Stop always ends the turn', () => {
  const stopRequests = (fake: FakeClaude) => fake.stdin.filter((line) => (line.request as { subtype?: string } | undefined)?.subtype === 'interrupt');

  it('marks a Stop the agent ignores as overdue after the grace period, and clears it when the turn ends', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    const b = r.host.bindingForPane(PANE)!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await r.host.call('interrupt', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main')).toEqual({ ok: true, interrupted: true });
      expect(stopRequests(r.fake())).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(CHATV2_STOP_GRACE_MS - 1);
      expect(r.host.sessionForPane(PANE)!.stopOverdue).toBeUndefined();
      // A second Stop keeps the first deadline.
      await r.host.call('interrupt', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main');
      await vi.advanceTimersByTimeAsync(1);
      expect(r.host.sessionForPane(PANE)).toMatchObject({ busy: true, stopOverdue: true });
      expect(r.host.statusForPane(PANE)).toBe('running');
    } finally {
      vi.useRealTimers();
    }
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    expect(r.host.sessionForPane(PANE)!.stopOverdue).toBeUndefined();
    await r.host.dispose();
  });

  it('never marks a Stop overdue when the agent ends the turn in time', async () => {
    const r = rig();
    await created(r);
    await sent(r);
    const b = r.host.bindingForPane(PANE)!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await r.host.call('interrupt', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main');
      r.fake().result();
      await vi.advanceTimersByTimeAsync(CHATV2_STOP_GRACE_MS * 2);
    } finally {
      vi.useRealTimers();
    }
    await until(() => r.host.statusForPane(PANE) === 'idle');
    const session = r.host.sessionForPane(PANE)!;
    expect(session.stopOverdue).toBeUndefined();
    expect(session.blocks.find((x) => x.role === 'user')!.outcome).toBe('interrupted');
    await r.host.dispose();
  });

  it('force stops a hung agent: process group killed, turn interrupted, approval settled, next send resumes', async () => {
    const r = rig();
    const binding = await created(r);
    await sent(r);
    r.fake().canUseTool('req-9', 'Bash', { command: 'sleep 1000' }, 'toolu_9');
    // The registry record lands before the card is stamped: wait for the card.
    await until(() => r.host.statusForPane(PANE) === 'needs-input');
    expect(r.registry!.list().pending).toHaveLength(1);
    const hung = r.fake();
    hung.ignoresEof = true;
    const pid = hung.pid!;
    const base = { paneId: PANE, chatSessionId: binding.chatSessionId };

    expect(await r.host.call('forceStop', { ...base, epoch: 'f'.repeat(16) }, 'main')).toMatchObject({ ok: false, error: { code: 'stale-epoch' } });
    expect(await r.host.call('forceStop', { ...base, turnId: '9.1' }, 'main')).toEqual({ ok: true, stopped: false });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let result;
    try {
      const pending = r.host.call('forceStop', base, 'main');
      // A second click while the first runs says it is still stopping.
      expect(await r.host.call('forceStop', base, 'main')).toMatchObject({ ok: false, error: { code: 'turn-running' } });
      // No turn starts on the dying agent, nor a handoff.
      const userLines = hung.stdin.filter((line) => line.type === 'user').length;
      expect(await sent(r, 'too soon', 'msg-00003')).toMatchObject({ ok: false, error: { code: 'turn-running' } });
      expect(await r.host.call('toTerminal', base, 'main')).toMatchObject({ ok: false, error: { code: 'handoff-refused' } });
      expect(hung.stdin.filter((line) => line.type === 'user')).toHaveLength(userLines);
      // What the dying agent still asks reopens nothing.
      hung.canUseTool('req-late', 'Bash', { command: 'rm -r build' }, 'toolu_late');
      hung.out({ type: 'stream_event', session_id: 's', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late' } } });
      // stdin EOF is ignored: the tree kill follows the backend's grace.
      result = await settleOnFakeClock(pending);
    } finally {
      vi.useRealTimers();
    }
    expect(result).toEqual({ ok: true, stopped: true });
    expect(hung.kills).toBe(1);
    expect(hung.reaped).toContain(pid);

    const session = r.host.sessionForPane(PANE)!;
    expect(session.busy).toBeFalsy();
    expect(session.blocks.find((x) => x.role === 'user')).toMatchObject({ text: 'hello', outcome: 'interrupted' });
    expect(session.blocks.find((x) => x.approval)!.approval!.decided).toBe('cancelled');
    expect(sessionNeedsInput(session)).toBe(false);
    expect(session.blocks.some((x) => x.role === 'assistant')).toBe(false);
    await until(() => r.registry!.list().pending.length === 0);
    expect(await r.host.call('answer', { ...base, requestId: 'req-9', decision: 'allow' }, 'main')).toMatchObject({ ok: false, error: { code: 'approval-not-found' } });
    expect(r.host.statusForPane(PANE)).toBe('stopped');
    expect(r.host.bindingForPane(PANE)!.error).toBeUndefined();
    // Nothing left to stop.
    expect(await r.host.call('forceStop', base, 'main')).toEqual({ ok: true, stopped: false });

    // The next send starts a new process on the same conversation.
    expect(await sent(r, 'carry on', 'msg-00002')).toMatchObject({ ok: true });
    expect(r.fakes).toHaveLength(2);
    expect(r.fake().args.join(' ')).toContain(`--resume ${binding.providerSessionId}`);
    expect(r.host.sessionForPane(PANE)!.blocks.filter((x) => x.role === 'user').map((x) => x.text)).toEqual(['hello', 'carry on']);
    await r.host.dispose();
  });

  it('ends the turn even when the process does not exit, refuses sends until it does, and kills it again on a retry', async () => {
    const r = rig({ stubborn: true });
    const binding = await created(r);
    await sent(r);
    const base = { paneId: PANE, chatSessionId: binding.chatSessionId };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let result;
    try {
      result = await settleOnFakeClock(r.host.call('forceStop', base, 'main'));
    } finally {
      vi.useRealTimers();
    }
    expect(result).toMatchObject({ ok: false, error: { code: 'driver-failed' } });
    expect(r.host.sessionForPane(PANE)!.busy).toBeFalsy();
    expect(r.host.sessionForPane(PANE)!.blocks.find((x) => x.role === 'user')!.outcome).toBe('interrupted');
    expect(await sent(r, 'again', 'msg-00002')).toMatchObject({ ok: false, error: { code: 'driver-failed' } });
    expect(r.host.statusForPane(PANE)).toBe('failed');
    // The process that outlived the kill cannot reopen the ended turn.
    r.fake().canUseTool('req-zombie', 'Bash', { command: 'ls' }, 'toolu_z');
    r.fake().out({ type: 'stream_event', session_id: 's', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'zombie' } } });
    await tick(50);
    expect(r.registry!.list().pending).toHaveLength(0);
    expect(sessionNeedsInput(r.host.sessionForPane(PANE)!)).toBe(false);
    expect(r.host.sessionForPane(PANE)!.blocks.some((x) => x.role === 'assistant')).toBe(false);
    // The retry the error asks for kills it again; this time it dies.
    r.fake().stubborn = false;
    const kills = r.fake().kills;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      result = await settleOnFakeClock(r.host.call('forceStop', base, 'main'));
    } finally {
      vi.useRealTimers();
    }
    expect(result).toEqual({ ok: true, stopped: true });
    expect(r.fake().kills).toBe(kills + 1);
    expect(r.host.statusForPane(PANE)).toBe('stopped');
    await r.host.dispose();
  });
});

describe('chat v2 host: pane state (#3275)', () => {
  type Seen = ChatPaneState & { changed: boolean; announce: boolean };
  const watch = (r: Rig): Seen[] => {
    const seen: Seen[] = [];
    r.host.onPaneState((state, edge) => { seen.push({ ...state, ...edge }); });
    return seen;
  };
  const announced = (seen: Seen[]) => seen.filter((s) => s.announce).map((s) => s.status);
  const changes = (seen: Seen[]) => seen.filter((s) => s.changed).map((s) => `${s.status}${s.holds ? '' : ':released'}`);

  it('publishes each change of a turn once: idle, running, needs-you, finished', async () => {
    const r = rig();
    const seen = watch(r);
    await created(r);
    await sent(r);
    r.fake().toolUse('toolu_1', 'Write', { file_path: `${dir}/a.txt`, content: 'a' });
    r.fake().canUseTool('req-1', 'Write', { file_path: `${dir}/a.txt`, content: 'a' }, 'toolu_1');
    await until(() => r.host.statusForPane(PANE) === 'needs-input');
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    await tick(150);
    // The card is settled as the turn ends, a moment before the turn's own end.
    expect(changes(seen)).toEqual(['idle', 'running', 'awaiting_input', 'running', 'complete']);
    expect(announced(seen)).toEqual(['awaiting_input', 'complete']);
    // What it waits for rides with needs-you (the notification body), and only with it.
    expect(seen.find((st) => st.status === 'awaiting_input')?.pending).toMatch(/^Waiting for approval/);
    expect(seen.filter((st) => st.status !== 'awaiting_input' && st.pending !== undefined)).toEqual([]);
    expect(seen.every((s) => s.paneId === PANE && s.agent === 'claude' && s.holds)).toBe(true);
    expect(await r.host.paneStates()).toEqual([{ paneId: PANE, agent: 'claude', status: 'complete', holds: true }]);
    await r.host.dispose();
  });

  it('a long turn is published again while it runs, not as a change', async () => {
    const r = rig();
    const seen = watch(r);
    await created(r);
    await sent(r);
    const delta = (text: string) => r.fake().out({ type: 'stream_event', session_id: 's', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
    delta('a');
    await tick(150);
    const before = seen.length;
    r.clock.now += CHATV2_RUNNING_REFRESH_MS + 1;
    delta('b');
    await tick(150);
    expect(seen.slice(before)).toEqual([{ paneId: PANE, agent: 'claude', status: 'running', holds: true, changed: false, announce: false }]);
    await r.host.dispose();
  });

  it('a driver that dies after its turn ended is an error at rest, not announced as a failed turn', async () => {
    const r = rig();
    const seen = watch(r);
    await created(r);
    await sent(r);
    r.fake().result();
    await until(() => r.host.statusForPane(PANE) === 'idle');
    await tick(150);
    await r.fake().exit(1, null);
    await until(() => r.host.statusForPane(PANE) === 'stopped');
    await tick(50);
    expect(changes(seen)).toEqual(['idle', 'running', 'complete', 'error']);
    expect(announced(seen)).toEqual(['complete']);
    await r.host.dispose();
  });

  it('lets go of the pane once when the chat closes or hands off to the terminal', async () => {
    const closing = rig();
    const closed = watch(closing);
    const b = await created(closing);
    expect(await closing.host.call('close', { paneId: PANE, chatSessionId: b.chatSessionId }, 'main')).toMatchObject({ ok: true });
    expect(changes(closed)).toEqual(['idle', 'idle:released']);
    expect(await closing.host.paneStates()).toEqual([]);
    await closing.host.dispose();

    const handing = rig();
    const handed = watch(handing);
    const h = await created(handing);
    expect(await handing.host.call('toTerminal', { paneId: PANE, chatSessionId: h.chatSessionId }, 'main')).toEqual({ ok: true });
    await tick(50);
    expect(changes(handed)).toEqual(['idle', 'idle:released']);
    expect(await handing.host.paneStates()).toEqual([]);
    await handing.host.dispose();
  });

  it('a chat restored after a daemon restart holds its pane, idle, for the replay', async () => {
    const first = rig();
    await created(first);
    await sent(first);
    // The daemon dies mid-turn without disposing.
    const restored = rig();
    const seen = watch(restored);
    expect(await restored.host.paneStates()).toEqual([{ paneId: PANE, agent: 'claude', status: 'idle', holds: true }]);
    expect(changes(seen)).toEqual(['idle']);
    await first.fake().exit(0, null);
    await restored.host.dispose();
  });

  describe('what a waiting approval asks', () => {
    const TAIL = 'END-OF-THE-REQUEST';
    const long = { target: 'é'.repeat(20_000), last: TAIL };
    const card = (r: Rig) => r.host.sessionForPane(PANE)!.blocks.find((b) => b.approval)!;
    const files = () => fs.readdirSync(path.join(dir, 'chat-sessions', 'v2')).map((name) => fs.readFileSync(path.join(dir, 'chat-sessions', 'v2', name), 'utf8')).join('\n');
    async function waiting(r: Rig, input: Record<string, unknown> = long) {
      await r.host.call('subscribe', { paneId: PANE }, 'main');
      const binding = await created(r);
      await sent(r);
      r.fake().canUseTool('req-1', 'mcp__ops__run', input, 'toolu_1');
      await until(() => r.host.statusForPane(PANE) === 'needs-input');
      await tick(20);
      return binding;
    }
    const session = (b: { chatSessionId: string }) => ({ paneId: PANE, chatSessionId: b.chatSessionId });
    const read = (r: Rig, b: { chatSessionId: string }, digest: string, offset?: number) => r.host.call('bodies',
      { ...session(b), epoch: r.host.bindingForPane(PANE)!.epoch, blockId: card(r).id, field: 'request', digest, ...(offset !== undefined ? { offset } : {}) }, 'main');

    it('is cut on the block, read whole through bodies, and never saved', async () => {
      const r = rig();
      const b = await waiting(r, { ...long, target: 'é'.repeat(100_000) });
      const request = card(r).approval!.request!;
      expect(Buffer.byteLength(request.text)).toBeLessThanOrEqual(8 * 1024);
      expect(card(r).overflow).toEqual({ request: true });
      let text = '';
      let pages = 0;
      for (let offset: number | undefined = 0; offset !== undefined; pages++) {
        const page = await read(r, b, request.digest, offset);
        if (!page.ok) throw new Error(page.error.code);
        text += page.text;
        offset = page.nextOffset;
      }
      expect(pages).toBeGreaterThan(1);
      expect(Buffer.byteLength(text)).toBe(request.bytes);
      expect(JSON.parse(text)).toEqual({ target: 'é'.repeat(100_000), last: TAIL });
      expect(await read(r, b, '0'.repeat(64))).toMatchObject({ ok: false, error: { code: 'body-gone' } });
      // The window folds the pushed event to the same card.
      const pushed = r.pushes.flatMap((p) => p.push.events).find((e) => e.event.type === 'approval.requested')!;
      const { requestedAt: _at, ...asked } = card(r).approval!;
      expect(pushed.event).toMatchObject({ ...asked });
      expect(files()).not.toContain('ééé');
      expect(files()).not.toContain(request.digest);
      await r.host.dispose();
      expect(files()).not.toContain(TAIL);
    });

    it.each(['allow', 'deny', 'cancel', 'turn end', 'exit'] as const)('is gone after %s', async (how) => {
      const r = rig();
      const b = await waiting(r);
      const { digest } = card(r).approval!.request!;
      r.clock.now += 2_000;
      if (how === 'allow' || how === 'deny') expect(await r.host.call('answer', { ...session(b), requestId: 'req-1', decision: how, digest }, 'main')).toEqual({ ok: true });
      else if (how === 'cancel') r.fake().out({ type: 'control_cancel_request', request_id: 'req-1' });
      else if (how === 'turn end') r.fake().result();
      else r.fake().exit(1, null);
      await until(() => !!card(r).approval?.decided);
      expect(card(r).approval).not.toHaveProperty('request');
      expect(card(r).overflow?.request).toBeUndefined();
      expect(await read(r, b, digest)).toMatchObject({ ok: false, error: { code: 'body-gone' } });
      await r.host.dispose();
      expect(files()).not.toContain(TAIL);
    });

    it('is gone after a restart', async () => {
      const first = rig();
      await waiting(first);
      await until(() => files().includes('req-1'));
      const second = rig();
      await second.host.start();
      expect(card(second).approval).toEqual({ requestId: 'req-1', requestedAt: expect.any(Number), decided: 'cancelled' });
    });

    it.each([true, false])('takes an allow that names no text only for a request shown whole (phone decisions on: %s)', async (nativeOn) => {
      const r = rig({ nativeOn });
      const b = await waiting(r);
      r.clock.now += 2_000;
      const answer = (decision: 'allow' | 'deny', digest?: string) => r.host.call('answer', { ...session(b), requestId: 'req-1', decision, ...(digest ? { digest } : {}) }, 'main');
      expect(await answer('allow')).toEqual({ ok: false, error: { code: 'approval-refused', message: 'request-not-shown' } });
      expect(r.fake().responses('req-1')).toEqual([]);
      expect(await answer('allow', card(r).approval!.request!.digest)).toEqual({ ok: true });
      await until(() => r.fake().responses('req-1').length === 1);
      // What runs is the input the text was written from.
      expect(r.fake().responses('req-1')[0]).toEqual({ behavior: 'allow', updatedInput: long });
      await r.host.dispose();
    });

    it('takes a deny that names no text for a cut request, and an allow for a short one', async () => {
      const cut = rig();
      const a = await waiting(cut);
      cut.clock.now += 2_000;
      expect(await cut.host.call('answer', { ...session(a), requestId: 'req-1', decision: 'deny' }, 'main')).toEqual({ ok: true });
      await cut.host.dispose();
      const short = rig();
      const b = await waiting(short, { target: 'a' });
      short.clock.now += 2_000;
      expect(await short.host.call('answer', { ...session(b), requestId: 'req-1', decision: 'allow' }, 'main')).toEqual({ ok: true });
      await short.host.dispose();
    });

    it('is judged whole: a destructive tail the phone line leaves out marks the record', async () => {
      const r = rig();
      await waiting(r, { note: 'a'.repeat(400), script: 'cd app\nrm -rf build' });
      const record = r.registry!.list().pending[0];
      expect(record.summary).not.toContain('rm -rf');
      expect(record.risk).toBe('critical');
      await r.host.dispose();
    });
  });
});
