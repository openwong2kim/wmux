// #3275: a chat-v2 chat's pane state, published by the daemon's chat host as an
// `agent.event` stamped `source: 'chat'`, reaches pane metadata the way a
// terminal agent's status does; a change into needs-you, finished or error goes
// through the notification path; the anchor shell's own edges leave it alone;
// main's replay is metadata only.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DaemonClient } from '../../DaemonClient';

vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('../../pipe/handlers/notify.rpc', () => ({ toastManager: { show: vi.fn() } }));
const mocks = vi.hoisted(() => ({ broadcastMetadataUpdate: vi.fn(), dispatchNotification: vi.fn() }));
vi.mock('../../ipc/handlers/metadata.handler', () => ({
  broadcastMetadataUpdate: mocks.broadcastMetadataUpdate,
  getLastBroadcastAgentStatus: () => 'running',
  clearLastBroadcastAgentStatus: () => undefined,
  hasOutstandingRunningClaim: () => false,
}));
vi.mock('../dispatchNotification', () => ({ dispatchNotification: mocks.dispatchNotification }));
vi.mock('../../pipe/handlers/_bridge', () => ({ sendToRenderer: vi.fn() }));

import { DaemonNotificationRouter } from '../DaemonNotificationRouter';

const PTY = 'chat-pane-1';
type Handler = (payload: never) => void;

function routerRig(replay: unknown = { ok: true, panes: [] }) {
  const handlers = new Map<string, Handler>();
  const daemon = {
    on: vi.fn((event: string, cb: Handler) => { handlers.set(event, cb); }),
    off: vi.fn(),
    rpc: vi.fn(async () => replay),
  } as unknown as DaemonClient;
  const router = new DaemonNotificationRouter(daemon, () => null, undefined, Date.now, () => ({ peek: () => ({ entries: [], ageMs: 0 }) }));
  router.start();
  const fire = (event: string, payload: unknown) => (handlers.get(event) as (p: unknown) => void)(payload);
  const chat = (status: string, extra: Record<string, unknown> = {}) => fire('session:agent', {
    sessionId: PTY,
    event: { agent: 'Codex CLI', status, message: 'Waiting for your answer', source: 'chat', decision: 'internal', chatAgent: 'codex', chatHolds: true, ...extra },
  });
  return { router, daemon, fire, chat };
}

const patches = () => mocks.broadcastMetadataUpdate.mock.calls.map(([, patch]) => patch as Record<string, unknown>).filter((p) => p.ptyId === PTY);

describe('DaemonNotificationRouter — a chat pane\'s state (#3275)', () => {
  beforeEach(() => {
    mocks.broadcastMetadataUpdate.mockClear();
    mocks.dispatchNotification.mockClear();
  });

  it('a chat that needs you: the pane reads needs-you under its agent, and the approval notification fires', () => {
    const { chat } = routerRig();
    chat('awaiting_input', { decision: 'emit', chatPending: 'Waiting for approval: Write notes.txt' });
    expect(patches()).toEqual([{ ptyId: PTY, agentStatus: 'awaiting_input', agentName: 'Codex CLI', agentSlug: 'codex', chatHolds: 'codex', daemonTurnOpen: false, pendingQuestion: 'Waiting for approval: Write notes.txt' }]);
    expect(mocks.dispatchNotification).toHaveBeenCalledTimes(1);
    // The body says what it waits for (the panel's needs-you line reads the same pendingQuestion), never "see its terminal".
    expect(mocks.dispatchNotification.mock.calls[0][2]).toEqual({ type: 'agent', title: 'Codex CLI: Waiting for your answer', body: 'Waiting for approval: Write notes.txt', category: 'approval' });
    // Answered: running again clears it.
    chat('running');
    expect(patches()[1]).toMatchObject({ agentStatus: 'running', pendingQuestion: '' });
  });

  it('a running chat opens the turn latch and announces nothing; a finished turn is an agent-turn notification', () => {
    const { chat } = routerRig();
    chat('running');
    expect(patches()[0]).toMatchObject({ agentStatus: 'running', daemonTurnOpen: true, chatHolds: 'codex' });
    expect(mocks.dispatchNotification).not.toHaveBeenCalled();
    chat('complete', { decision: 'emit', message: 'Turn finished' });
    expect(mocks.dispatchNotification.mock.calls[0][2]).toMatchObject({ body: 'Task finished', category: 'agent-turn' });
    // A refresh or a replay of the same state is not announced again.
    chat('complete', { decision: 'internal' });
    expect(mocks.dispatchNotification).toHaveBeenCalledTimes(1);
  });

  it('a chat that lets go of the pane clears it, and its anchor shell\'s edges count again', () => {
    const { router, chat, fire } = routerRig();
    chat('running');
    expect(router.isChatHeld(PTY)).toBe(true);
    mocks.broadcastMetadataUpdate.mockClear();
    // The anchor shell idling at its prompt is no settle of the chat's turn.
    fire('session:idle', { sessionId: PTY });
    expect(patches()).toEqual([]);
    chat('idle', { chatHolds: false });
    expect(patches()).toEqual([{ ptyId: PTY, agentStatus: 'idle', chatHolds: '', daemonTurnOpen: false, settled: true, pendingQuestion: '' }]);
    expect(router.isChatHeld(PTY)).toBe(false);
  });

  it('is never vetoed or re-arbitrated as a hook or detector event', () => {
    const { chat } = routerRig();
    chat('awaiting_input', { decision: 'emit', hookKind: 'agent.stop' });
    expect(patches()[0]).toMatchObject({ agentStatus: 'awaiting_input' });
    expect(mocks.dispatchNotification).toHaveBeenCalledTimes(1);
  });

  it('a replay brings back what holds the pane, not a finished turn\'s attention; a chat that waits still does', async () => {
    const { router } = routerRig({ ok: true, panes: [
      { paneId: PTY, agent: 'codex', status: 'complete', holds: true },
      { paneId: 'chat-pane-3', agent: 'claude', status: 'awaiting_input', holds: true, pending: 'Waiting for approval: Write a.txt' },
    ] });
    await router.replayChatPaneStates();
    const all = mocks.broadcastMetadataUpdate.mock.calls.map(([, p]) => p as Record<string, unknown>);
    expect(all).toEqual([
      { ptyId: PTY, agentStatus: 'idle', agentName: 'Codex CLI', agentSlug: 'codex', chatHolds: 'codex', daemonTurnOpen: false, settled: true, pendingQuestion: '' },
      { ptyId: 'chat-pane-3', agentStatus: 'awaiting_input', agentName: 'Claude Code', agentSlug: 'claude', chatHolds: 'claude', daemonTurnOpen: false, pendingQuestion: 'Waiting for approval: Write a.txt' },
    ]);
    expect(mocks.dispatchNotification).not.toHaveBeenCalled();
  });

  it('a replay answer older than a live event that landed meanwhile is not applied', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { router, daemon, chat } = routerRig();
    (daemon.rpc as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    chat('running');
    const replay = router.replayChatPaneStates();
    chat('complete', { decision: 'emit' });
    answer({ ok: true, panes: [{ paneId: PTY, agent: 'codex', status: 'running', holds: true }] });
    await replay;
    expect(patches().map((p) => p.agentStatus)).toEqual(['running', 'complete']);
  });

  it('the replay is metadata only, and lets go of a pane the daemon no longer reports', async () => {
    const { router, daemon, chat } = routerRig({ ok: true, panes: [{ paneId: 'chat-pane-2', agent: 'claude', status: 'idle', holds: true }] });
    chat('running');
    mocks.broadcastMetadataUpdate.mockClear();
    await router.replayChatPaneStates();
    expect(daemon.rpc).toHaveBeenCalledWith('daemon.chatv2.paneStates', {}, { timeoutMs: 5_000 });
    const all = mocks.broadcastMetadataUpdate.mock.calls.map(([, p]) => p as Record<string, unknown>);
    expect(all).toEqual([
      { ptyId: PTY, agentStatus: 'idle', chatHolds: '', daemonTurnOpen: false, settled: true, pendingQuestion: '' },
      { ptyId: 'chat-pane-2', agentStatus: 'idle', agentName: 'Claude Code', agentSlug: 'claude', chatHolds: 'claude', daemonTurnOpen: false, settled: true, pendingQuestion: '' },
    ]);
    expect(mocks.dispatchNotification).not.toHaveBeenCalled();
    expect(router.isChatHeld('chat-pane-2')).toBe(true);
  });

  it('a chat at rest settles the pane (the activity stamp goes too)', () => {
    const { chat } = routerRig();
    chat('running');
    chat('idle');
    expect(patches()[1]).toMatchObject({ agentStatus: 'idle', settled: true, daemonTurnOpen: false });
  });

  it('a terminal-agent event for a pane a chat holds is ignored', () => {
    const { chat, fire } = routerRig();
    chat('awaiting_input');
    mocks.broadcastMetadataUpdate.mockClear();
    fire('session:agent', { sessionId: PTY, event: { agent: 'Claude Code', status: 'running', message: '', source: 'detector' } });
    expect(patches()).toEqual([]);
    expect(mocks.dispatchNotification).not.toHaveBeenCalled();
  });

  it('a replay answer read before the pane\'s session ended does not bring the pane back', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { router, daemon, fire } = routerRig();
    (daemon.rpc as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const replay = router.replayChatPaneStates();
    fire('session:died', { sessionId: PTY, exitCode: 0 });
    answer({ ok: true, panes: [{ paneId: PTY, agent: 'codex', status: 'idle', holds: true }] });
    await replay;
    expect(router.isChatHeld(PTY)).toBe(false);
    expect(patches().filter((p) => p.chatHolds === 'codex')).toEqual([]);
  });
});
