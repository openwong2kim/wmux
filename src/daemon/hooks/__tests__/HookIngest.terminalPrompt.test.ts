// Where HookIngest records the agent's own terminal dialog as a
// `terminal_prompt`: Claude Code's PermissionRequest hook, and detector
// attention that survived its confirmation window.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  HookIngest,
  type DetectorHeldEventData,
  type HookAgentEventData,
  type HookIngestDeps,
  type HookIngestSession,
} from '../HookIngest';
import { DEFAULT_ALARM_WINDOW_MS } from '../../../shared/hooks/CompletionAlarm';
import { ENV_KEYS } from '../../../shared/constants';
import type { AgentSignal } from '../../../shared/hooks/signal-types';
import { deliberateSleep } from '../../../test-utils/waitFor';

type TerminalPromptInput = { sessionId: string; agent: string; workspaceId?: string; toolName?: string; summary?: string; source?: string };

function makeSignal(overrides: Partial<AgentSignal> = {}): AgentSignal {
  return { kind: 'agent.awaiting_input', agent: 'claude', cwd: '/repo', payload: {}, ts: 1_000, ptyId: 'pty-a', ...overrides };
}

const PERMISSION_REQUEST = {
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf build/cache', description: 'Remove the build cache' },
};

function makeIngest(opts: {
  sessions?: HookIngestSession[];
  emitDetector?: (sessionId: string, data: DetectorHeldEventData) => boolean | void;
} = {}) {
  const sessions = opts.sessions ?? [{ id: 'pty-a', cwd: '/repo', env: { WMUX_WORKSPACE_ID: 'ws-1' } }];
  const terminalPrompts: TerminalPromptInput[] = [];
  const awaitingInput: string[] = [];
  const emitted: HookAgentEventData[] = [];
  const detectorEmitted: DetectorHeldEventData[] = [];
  let clock = 10_000;
  const deps: HookIngestDeps = {
    listLiveSessions: () => sessions,
    emitAgentEvent: (_id, data) => { emitted.push(data); },
    emitDetectorEvent: (id, data) => {
      detectorEmitted.push(data);
      return opts.emitDetector?.(id, data);
    },
    applyResumeBinding: () => undefined,
    approvals: {
      noteHookAwaitingInput: (input) => { awaitingInput.push(input.sessionId); },
      noteGateAwaiting: () => 'gate-id',
      noteTerminalPrompt: (input) => { terminalPrompts.push(input); },
      expireForSession: () => undefined,
    },
    log: () => undefined,
    now: () => clock,
  };
  const ingest = new HookIngest(deps);
  return { ingest, terminalPrompts, awaitingInput, emitted, detectorEmitted, advance: (ms: number) => { clock += ms; } };
}

const AWAITING = { agent: 'Claude Code', status: 'awaiting_input', message: 'Approval requested' };

describe('HookIngest — terminal_prompt records', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  describe('from the PermissionRequest hook', () => {
    it('records the dialog with its tool and input summary, and no answerable card', () => {
      const f = makeIngest();
      f.ingest.handle(makeSignal({ payload: PERMISSION_REQUEST }));
      expect(f.terminalPrompts).toEqual([{
        sessionId: 'pty-a',
        agent: 'claude',
        workspaceId: 'ws-1',
        toolName: 'Bash',
        summary: 'rm -rf build/cache',
        // The hook's own tool input: a binding when the transcript has none.
        toolInput: { command: 'rm -rf build/cache', description: 'Remove the build cache' },
        source: 'hook',
      }]);
      expect(f.awaitingInput).toEqual([]);
    });

    it('records ExitPlanMode as a terminal_prompt with its whole plan as the tool input (the plan form binds to it)', () => {
      const f = makeIngest();
      const plan = '# Plan: create hello.txt\n\n1. Write hello.txt with hi.';
      f.ingest.handle(makeSignal({
        payload: { hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan }, session_id: 'claude-1' },
      }));
      expect(f.terminalPrompts).toEqual([{
        sessionId: 'pty-a',
        agent: 'claude',
        workspaceId: 'ws-1',
        toolName: 'ExitPlanMode',
        toolInput: { plan },
        hookSessionId: 'claude-1',
        source: 'hook',
      }]);
      expect(f.awaitingInput).toEqual([]);
    });

    it('carries the hook\'s Claude session_id and prompt_id (2.1.283 sends no tool_use_id)', () => {
      const f = makeIngest();
      f.ingest.handle(makeSignal({
        payload: { ...PERMISSION_REQUEST, session_id: 'sess-1', prompt_id: 'prompt-1', permission_mode: 'default' },
      }));
      expect(f.terminalPrompts).toMatchObject([{ hookSessionId: 'sess-1', promptId: 'prompt-1', source: 'hook' }]);
      expect(f.terminalPrompts[0]).not.toHaveProperty('toolUseId');
      expect(f.terminalPrompts[0]).not.toHaveProperty('agentId');
    });

    it('tells which subagent ended', () => {
      const ended: string[] = [];
      const ingest = new HookIngest({
        listLiveSessions: () => [{ id: 'pty-a', cwd: '/repo', env: { WMUX_WORKSPACE_ID: 'ws-1' } }],
        emitAgentEvent: () => undefined,
        emitDetectorEvent: () => undefined,
        applyResumeBinding: () => undefined,
        approvals: {
          noteHookAwaitingInput: () => undefined,
          noteGateAwaiting: () => 'gate-id',
          expireForSession: () => undefined,
          endAgent: (_id, agentId) => { ended.push(agentId); },
        },
      });
      for (const payload of [{ agent_id: 'a1' }, {}]) ingest.handle(makeSignal({ kind: 'agent.subagent_stop', payload: { hook_event_name: 'SubagentStop', ...payload } }));
      expect(ended).toEqual(['a1']);
    });

    it('tells which subagents still run when the lead\'s turn ends, and has a card that stays watched', () => {
      const ended: string[][] = [];
      const expired: string[] = [];
      const watched: string[] = [];
      let stays = true;
      const ingest = new HookIngest({
        listLiveSessions: () => [{ id: 'pty-a', cwd: '/repo', env: { WMUX_WORKSPACE_ID: 'ws-1' } }],
        emitAgentEvent: () => undefined,
        emitDetectorEvent: () => undefined,
        applyResumeBinding: () => undefined,
        approvals: {
          noteHookAwaitingInput: () => undefined,
          noteGateAwaiting: () => 'gate-id',
          expireForSession: (_id, reason) => { expired.push(reason); },
          endTurnBehindAgents: (_id, running) => { ended.push([...running]); return stays; },
        },
        onTentativeDialogLapsed: (id) => { watched.push(id); },
      });
      const stop = (background_tasks?: unknown) => ingest.handle(makeSignal({ kind: 'agent.stop', payload: { hook_event_name: 'Stop', ...(background_tasks ? { background_tasks } : {}) } }));
      const task = (id: string, more = {}) => ({ id, type: 'subagent', status: 'running', ...more });
      stop([task('a1'), task('a2', { status: 'completed' }), task('b1', { type: 'shell' }), null, task('a3')]);
      expect(ended).toEqual([['a1', 'a3']]);
      expect(watched).toEqual(['pty-a']);
      stays = false;
      stop([task('a1')]);
      expect(watched).toEqual(['pty-a']);
      expect(expired).toEqual([]);
      for (const none of [undefined, [], 'a1', [task('a2', { status: 'completed' })]]) stop(none);
      expect(ended).toHaveLength(2);
      expect(expired).toEqual(['turn-ended', 'turn-ended', 'turn-ended', 'turn-ended']);
    });

    it('carries the agent_id of a subagent\'s call', () => {
      const f = makeIngest();
      f.ingest.handle(makeSignal({
        payload: { ...PERMISSION_REQUEST, session_id: 'sess-1', agent_id: 'a1b2c3d4e5f6a7b8c', agent_type: 'general-purpose' },
      }));
      expect(f.terminalPrompts).toMatchObject([{ hookSessionId: 'sess-1', agentId: 'a1b2c3d4e5f6a7b8c' }]);
    });

    it('carries the one rule permission_suggestions offers, read-only; nothing for another shape', () => {
      const f = makeIngest();
      const suggestion = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm -rf build/*' }], behavior: 'allow', destination: 'localSettings' };
      f.ingest.handle(makeSignal({ payload: { ...PERMISSION_REQUEST, permission_suggestions: [suggestion] } }));
      f.ingest.handle(makeSignal({ payload: { ...PERMISSION_REQUEST, permission_suggestions: [suggestion, suggestion] } }));
      f.ingest.handle(makeSignal({ payload: { ...PERMISSION_REQUEST, permission_suggestions: 'Bash(*)' } }));
      expect(f.terminalPrompts[0]).toMatchObject({ ruleSuggestion: { rule: 'Bash(rm -rf build/*)', sessionOnly: false } });
      expect(f.terminalPrompts[1]).not.toHaveProperty('ruleSuggestion');
      expect(f.terminalPrompts[2]).not.toHaveProperty('ruleSuggestion');
    });

    it('covers the whole Claude family', () => {
      const f = makeIngest();
      f.ingest.handle(makeSignal({ agent: 'openclaude', payload: PERMISSION_REQUEST }));
      expect(f.terminalPrompts).toMatchObject([{ agent: 'openclaude', toolName: 'Bash' }]);
      expect(f.awaitingInput).toEqual([]);
    });

    it('records nothing for the orchestrator brain pane', () => {
      const f = makeIngest({ sessions: [{ id: 'pty-a', cwd: '/repo', env: { [ENV_KEYS.BRAIN_PTY]: '1' } }] });
      f.ingest.handle(makeSignal({ payload: PERMISSION_REQUEST }));
      expect(f.terminalPrompts).toEqual([]);
      expect(f.awaitingInput).toEqual([]);
    });

    it('leaves a Codex PermissionRequest on its existing card path', () => {
      const f = makeIngest();
      f.ingest.handle(makeSignal({ agent: 'codex', payload: PERMISSION_REQUEST }));
      expect(f.terminalPrompts).toEqual([]);
      expect(f.awaitingInput).toEqual(['pty-a']);
    });

    it('is recorded by the hook once when the detector reports the same dialog', () => {
      // The request is tentative and opens no alarm window, so the detector's
      // window is not firm and its confirmation notes the dialog too. That
      // second note is the registry's to refuse (a record is already pending
      // for the pane); the hook's own record, with the tool, comes first.
      for (const detectorFirst of [false, true]) {
        const f = makeIngest();
        if (detectorFirst) f.ingest.arbitrateDetector('pty-a', AWAITING);
        f.ingest.handle(makeSignal({ payload: PERMISSION_REQUEST }));
        if (!detectorFirst) f.ingest.arbitrateDetector('pty-a', AWAITING);
        vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
        const fromHook = f.terminalPrompts.filter((n) => n.source === 'hook');
        expect(fromHook, `detector first: ${detectorFirst}`).toHaveLength(1);
        expect(fromHook[0]?.toolName).toBe('Bash');
        expect(f.terminalPrompts[0]).toBe(fromHook[0]);
      }
    });
  });

  it('a sink whose record creation rejects never leaves an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    vi.useRealTimers();
    try {
      const logs: string[] = [];
      const ingest = new HookIngest({
        listLiveSessions: () => [{ id: 'pty-a', cwd: '/repo', env: {} }],
        emitAgentEvent: () => undefined,
        applyResumeBinding: () => undefined,
        approvals: {
          noteHookAwaitingInput: () => undefined,
          noteGateAwaiting: () => 'gate-id',
          noteTerminalPrompt: async () => { throw new Error('registry exploded'); },
          expireForSession: () => undefined,
        },
        log: (_level, message) => { logs.push(message); },
      });
      ingest.handle(makeSignal({ payload: PERMISSION_REQUEST }));
      await deliberateSleep(10, 'negative: a failed record leaves no unhandled rejection');
      expect(unhandled).toEqual([]);
      expect(logs.some((l) => l.includes('terminal prompt record failed'))).toBe(true);
      ingest.dispose();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  describe('from confirmed detector attention', () => {
    it('records a question-less dialog once the window confirms', () => {
      const f = makeIngest();
      expect(f.ingest.arbitrateDetector('pty-a', AWAITING).decision).toBe('pending');
      expect(f.terminalPrompts).toEqual([]);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(f.detectorEmitted).toHaveLength(1);
      expect(f.terminalPrompts).toEqual([{ sessionId: 'pty-a', agent: 'claude', workspaceId: 'ws-1', source: 'detector' }]);
    });

    it('records nothing when the answer lands inside the window', () => {
      const f = makeIngest();
      f.ingest.arbitrateDetector('pty-a', AWAITING);
      vi.advanceTimersByTime(300);
      f.ingest.noteAnswered('pty-a', 'claude');
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
      expect(f.terminalPrompts).toEqual([]);
    });

    it('records nothing when the daemon withheld the broadcast (#919 suppression)', () => {
      const f = makeIngest({ emitDetector: () => false });
      f.ingest.arbitrateDetector('pty-a', AWAITING);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(f.terminalPrompts).toEqual([]);
    });

    it('records nothing for the brain pane, a non-Claude agent, or a pane that is gone', () => {
      const brain = makeIngest({ sessions: [{ id: 'pty-a', cwd: '/repo', env: { [ENV_KEYS.BRAIN_PTY]: '1' } }] });
      brain.ingest.arbitrateDetector('pty-a', AWAITING);
      const codex = makeIngest();
      codex.ingest.arbitrateDetector('pty-a', { ...AWAITING, agent: 'Codex CLI' });
      const gone = makeIngest({ sessions: [] });
      gone.ingest.arbitrateDetector('pty-a', AWAITING);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(brain.terminalPrompts).toEqual([]);
      expect(codex.terminalPrompts).toEqual([]);
      expect(gone.terminalPrompts).toEqual([]);
    });

    it('a confirmed completion window records nothing', () => {
      const f = makeIngest();
      f.ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'running', message: '' });
      f.ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'complete', message: 'Task finished' });
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(f.detectorEmitted.map((d) => d.status)).toEqual(['complete']);
      expect(f.terminalPrompts).toEqual([]);
    });
  });
});
