// #1904 ACP tier: an `agent.event` stamped `source: 'acp'` (a managed ACP
// session's phase, daemon/chat/acpPaneStatus.ts) beside the hook and screen
// sources. Main has no branch for it: it takes the detector path, so a hook
// still wins on a pane the hook governs, and on a screen-only pane it reads
// like a detector read.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DaemonClient } from '../../DaemonClient';
import type { HookSignalRouter } from '../../hooks/HookSignalRouter';

vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('../../pipe/handlers/notify.rpc', () => ({ toastManager: { show: vi.fn() } }));
const mocks = vi.hoisted(() => ({ broadcastMetadataUpdate: vi.fn(), dispatchNotification: vi.fn() }));
vi.mock('../../ipc/handlers/metadata.handler', () => ({
  broadcastMetadataUpdate: mocks.broadcastMetadataUpdate,
  getLastBroadcastAgentStatus: () => undefined,
  clearLastBroadcastAgentStatus: () => undefined,
  hasOutstandingRunningClaim: () => false,
}));
vi.mock('../dispatchNotification', () => ({ dispatchNotification: mocks.dispatchNotification }));
vi.mock('../../pipe/handlers/_bridge', () => ({ sendToRenderer: vi.fn() }));

import { DaemonNotificationRouter } from '../DaemonNotificationRouter';

const PTY = 'acp-pane-1';
type Handler = (payload: never) => void;

/** `hookAgent`: the agent a hook governs the pane as (pane-wide authority), or none. */
function routerRig(hookAgent?: string) {
  const handlers = new Map<string, Handler>();
  const daemon = {
    on: vi.fn((event: string, cb: Handler) => { handlers.set(event, cb); }),
    off: vi.fn(),
    rpc: vi.fn(async () => ({ ok: true, panes: [] })),
  } as unknown as DaemonClient;
  // Every other router method a no-op: only the governance answers matter here.
  const hookRouter = new Proxy({}, { get: (_t, key) => {
    if (key === 'authorityAgentFor') return () => (hookAgent ? { slug: hookAgent, ageMs: 0, exact: true } : undefined);
    if (key === 'isGovernedFor') return (_pty: string, slug: string) => slug === hookAgent;
    return () => undefined;
  } }) as unknown as HookSignalRouter;
  const router = new DaemonNotificationRouter(daemon, () => null, () => hookRouter);
  router.start();
  const fire = (event: Record<string, unknown>) => (handlers.get('session:agent') as (p: unknown) => void)({ sessionId: PTY, event });
  const acp = (status: string, message: string) => fire({ agent: 'Gemini CLI', status, message, source: 'acp' });
  const hook = (status: string) => fire({
    agent: 'Gemini CLI', status, message: '', source: 'hook', hookKind: 'agent.stop', decision: 'emit',
    signal: { kind: 'agent.stop', agent: 'gemini', ptyId: PTY, cwd: '/repo', payload: {}, ts: 1 },
  });
  const detector = (status: string, message: string) => fire({ agent: 'Gemini CLI', status, message });
  return { acp, hook, detector };
}

const statuses = () => mocks.broadcastMetadataUpdate.mock.calls
  .map(([, patch]) => patch as { ptyId?: string; agentStatus?: string })
  .filter((p) => p.ptyId === PTY && p.agentStatus !== undefined)
  .map((p) => p.agentStatus);

describe('DaemonNotificationRouter — ACP status beside the hook and screen sources', () => {
  beforeEach(() => {
    mocks.broadcastMetadataUpdate.mockClear();
    mocks.dispatchNotification.mockClear();
  });

  it('(a) a hook-governed pane: a later ACP running edge does not move the hook\'s status', () => {
    // The daemon sends none for a hook-held pane (acpPaneStatus.test.ts); this is main's own guard.
    const { acp, hook } = routerRig('gemini');
    hook('complete');
    const before = statuses();
    expect(before.at(-1)).toBe('complete');
    acp('running', 'Working');
    expect(statuses()).toEqual(before);
  });

  it('(a) pane-wide: a hook that governs the pane as another agent still keeps an ACP status off it', () => {
    const { acp, detector } = routerRig('claude');
    detector('waiting', 'Ready for input');
    const before = statuses();
    expect(before.at(-1)).toBe('waiting');
    acp('running', 'Working');
    expect(statuses()).toEqual(before);
  });

  it('(b) an ACP status, then a hook event: the hook\'s status is the pane\'s', () => {
    const { acp, hook } = routerRig();
    acp('running', 'Working');
    hook('complete');
    expect(statuses().at(-1)).toBe('complete');
  });

  it('(c) a screen-only pane: an ACP status reads like a detector read, last one standing', () => {
    const { acp, detector } = routerRig();
    detector('waiting', 'Ready for input');
    acp('awaiting_input', 'Approval requested');
    expect(statuses()).toEqual(['waiting', 'awaiting_input']);
  });
});
