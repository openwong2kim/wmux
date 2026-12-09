// A Stop ends the turn's terminal_prompt records whichever path it takes:
// with or without Claude's permission_prompt Notification before it (the
// realistic deny path: PermissionRequest → Notification → Stop, no PostToolUse).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { HookIngest, type HookIngestDeps, type HookIngestSession } from '../HookIngest';
import { DEFAULT_ALARM_WINDOW_MS } from '../../../shared/hooks/CompletionAlarm';
import type { AgentSignal } from '../../../shared/hooks/signal-types';

function makeSignal(overrides: Partial<AgentSignal> = {}): AgentSignal {
  return { kind: 'agent.awaiting_input', agent: 'claude', cwd: '/repo', payload: {}, ts: 1_000, ptyId: 'pty-a', ...overrides };
}

const PERMISSION_REQUEST = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } };
const PERMISSION_NOTIFICATION = { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' };

function makeIngest() {
  const sessions: HookIngestSession[] = [{ id: 'pty-a', cwd: '/repo', env: { WMUX_WORKSPACE_ID: 'ws-1' } }];
  // A tiny registry: terminal_prompt records by pane, retired by expireForSession.
  const pending = new Map<string, number>();
  const expired: Array<{ sessionId: string; reason: string }> = [];
  let clock = 10_000;
  const deps: HookIngestDeps = {
    listLiveSessions: () => sessions,
    emitAgentEvent: () => undefined,
    emitDetectorEvent: () => undefined,
    applyResumeBinding: () => undefined,
    approvals: {
      noteHookAwaitingInput: () => undefined,
      noteGateAwaiting: () => 'gate-id',
      noteTerminalPrompt: (input) => { pending.set(input.sessionId, (pending.get(input.sessionId) ?? 0) + 1); },
      expireForSession: (sessionId, reason, kind) => {
        expired.push({ sessionId, reason });
        if (kind === undefined || kind === 'terminal_prompt') pending.delete(sessionId);
      },
    },
    log: () => undefined,
    now: () => clock,
  };
  return { ingest: new HookIngest(deps), pending, expired, advance: (ms: number) => { clock += ms; vi.advanceTimersByTime(ms); } };
}

describe('a Stop ends the turn\'s terminal_prompt records', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function turn(f: ReturnType<typeof makeIngest>): void {
    f.ingest.handle(makeSignal({ kind: 'agent.session_start', payload: { hook_event_name: 'SessionStart' } }));
    f.ingest.handle(makeSignal({ kind: 'agent.user_prompt_submit', payload: { hook_event_name: 'UserPromptSubmit' } }));
    f.advance(50);
    f.ingest.handle(makeSignal({ payload: PERMISSION_REQUEST }));
  }

  it('after PermissionRequest → Notification(permission_prompt) → Stop', () => {
    const f = makeIngest();
    turn(f);
    expect(f.pending.get('pty-a')).toBe(1);
    f.advance(3_000);
    f.ingest.handle(makeSignal({ kind: 'agent.awaiting_input', payload: PERMISSION_NOTIFICATION }));
    f.advance(2_000);
    f.ingest.handle(makeSignal({ kind: 'agent.stop', payload: { hook_event_name: 'Stop' } }));
    f.advance(DEFAULT_ALARM_WINDOW_MS + 5_000);
    expect(f.pending.has('pty-a')).toBe(false);
    expect(f.expired.some((e) => e.reason === 'turn-ended')).toBe(true);
  });

  it('after PermissionRequest → Stop (the control)', () => {
    const f = makeIngest();
    turn(f);
    f.advance(500);
    f.ingest.handle(makeSignal({ kind: 'agent.stop', payload: { hook_event_name: 'Stop' } }));
    f.advance(DEFAULT_ALARM_WINDOW_MS + 5_000);
    expect(f.pending.has('pty-a')).toBe(false);
  });
});
