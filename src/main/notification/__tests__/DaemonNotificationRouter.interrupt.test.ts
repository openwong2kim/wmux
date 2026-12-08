// An interrupted turn on the daemon path: HookIngest broadcasts the hook Stop
// that Claude Code's `Interrupt` hook (2.1.335+) or the claude-mod sent as
// `complete`/'internal', and main must show it as a settle to idle, not a
// finished turn, carrying who stopped it for the Fleet row.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DaemonClient } from '../../DaemonClient';

vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('../../pipe/handlers/notify.rpc', () => ({ toastManager: { show: vi.fn() } }));
const mocks = vi.hoisted(() => ({ broadcastMetadataUpdate: vi.fn() }));
vi.mock('../../ipc/handlers/metadata.handler', () => ({
  broadcastMetadataUpdate: mocks.broadcastMetadataUpdate,
  getLastBroadcastAgentStatus: () => undefined,
  clearLastBroadcastAgentStatus: () => undefined,
  hasOutstandingRunningClaim: () => false,
}));
vi.mock('../dispatchNotification', () => ({ dispatchNotification: vi.fn() }));
vi.mock('../../pipe/handlers/_bridge', () => ({ sendToRenderer: vi.fn() }));

import { DaemonNotificationRouter } from '../DaemonNotificationRouter';
import { clearPty as clearSuppression } from '../idleSuppression';

const PTY = 'daemon-interrupt-pane';

function agentHandler(): (payload: { sessionId: string; event: unknown }) => void {
  let agent: ((payload: { sessionId: string; event: unknown }) => void) | undefined;
  const daemon = {
    on: vi.fn((event: string, cb: (payload: never) => void) => {
      if (event === 'session:agent') agent = cb as typeof agent;
    }),
    off: vi.fn(),
  } as unknown as DaemonClient;
  new DaemonNotificationRouter(daemon, () => null, undefined, Date.now, () => ({ peek: () => ({ entries: [], ageMs: 0 }) })).start();
  if (!agent) throw new Error('no session:agent handler');
  return agent;
}

/** The broadcast HookIngest ships for a lead Stop the alarm took as internal. */
function stopEvent(payload: Record<string, unknown>) {
  return {
    sessionId: PTY,
    event: {
      agent: 'Claude Code',
      status: 'complete',
      message: 'Task complete',
      source: 'hook',
      hookKind: 'agent.stop',
      decision: 'internal',
      signal: { kind: 'agent.stop', agent: 'claude', ptyId: PTY, cwd: '/repo', payload, ts: 1 },
    },
  };
}

const statusPatch = () => mocks.broadcastMetadataUpdate.mock.calls
  .map(([, patch]) => patch as Record<string, unknown>)
  .find((patch) => patch.ptyId === PTY && 'agentStatus' in patch);

describe('DaemonNotificationRouter — an interrupted turn', () => {
  beforeEach(() => {
    mocks.broadcastMetadataUpdate.mockClear();
    clearSuppression(PTY);
  });

  it.each(['user', 'session', 'system'] as const)('an Interrupt hook Stop settles to idle and says who stopped it: %s', (source) => {
    agentHandler()(stopEvent({ hook_event_name: 'Interrupt', source, reason: 'stop', wmux_turn_reason: 'aborted' }));
    expect(statusPatch()).toMatchObject({ agentStatus: 'idle', settled: true, stoppedBy: source });
  });

  it('the claude-mod\'s replayed Stop settles to idle and names nobody', () => {
    agentHandler()(stopEvent({ wmux_turn_reason: 'aborted', wmux_turn_ended_at: 1, wmux_source: 'mod' }));
    const patch = statusPatch();
    expect(patch).toMatchObject({ agentStatus: 'idle', settled: true });
    expect(patch).not.toHaveProperty('stoppedBy');
  });

  it('a source outside the documented three names nobody', () => {
    agentHandler()(stopEvent({ hook_event_name: 'Interrupt', source: 'robot', wmux_turn_reason: 'aborted' }));
    expect(statusPatch()).not.toHaveProperty('stoppedBy');
  });

  it('a turn that ended normally is still complete', () => {
    agentHandler()(stopEvent({ hook_event_name: 'Stop' }));
    const patch = statusPatch();
    expect(patch).toMatchObject({ agentStatus: 'complete' });
    expect(patch).not.toHaveProperty('settled');
    expect(patch).not.toHaveProperty('stoppedBy');
  });
});
