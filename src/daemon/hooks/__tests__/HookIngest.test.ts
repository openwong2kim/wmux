import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  HookIngest,
  PERMISSION_NOTIFY_GRACE_MS,
  gateInputIsCritical,
  routeSignal,
  sameConversation,
  shellAtPrompt,
  type DetectorHeldEventData,
  type HookAgentEventData,
  type HookIngestSession,
} from '../HookIngest';
import { DEFAULT_ALARM_WINDOW_MS } from '../../../shared/hooks/CompletionAlarm';
import type { AgentSignal, AgentSignalKind } from '../../../shared/hooks/signal-types';
import type { ResumeBinding } from '../../../shared/agentResume';
import os from 'node:os';
import path from 'node:path';
import { lifecycleAlarmScenarios, type AlarmReplayOutput } from '../../../shared/__tests__/fixtures/lifecycleAlarmScenarios';
import { replayTimeline } from '../../../shared/__tests__/fixtures/replayTimeline';
import { PromptEventLog, parseOsc133Payload } from '../../PromptEventLog';

// A transcript path the guard accepts: inside the real Claude projects root and
// named after the agent session id. Built from `os.homedir()` so the test is
// portable (the guard resolves the root the same way).
function projectsPath(agentSessionId: string): string {
  return path.join(os.homedir(), '.claude', 'projects', '-repo', `${agentSessionId}.jsonl`);
}

function makeSignal(overrides: Partial<AgentSignal> = {}): AgentSignal {
  return {
    kind: 'agent.stop',
    agent: 'claude',
    cwd: '/repo',
    payload: {},
    ts: 1_000,
    ...overrides,
  };
}

function session(overrides: Partial<HookIngestSession> & { id: string }): HookIngestSession {
  return {
    cwd: '/repo',
    env: { WMUX_WORKSPACE_ID: 'ws-1' },
    lastActivity: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// A minimal fake of exactly what HookIngest touches: the live session list, the
// broadcast sink, and the resume-binding writer. No real daemon/pty/pipe.
function makeDeps(sessions: HookIngestSession[] = [session({ id: 'pty-a' })]) {
  const emitted: Array<{ sessionId: string; data: HookAgentEventData }> = [];
  const bindings: Array<{ ptyId: string; binding: ResumeBinding }> = [];
  const nudges: Array<{ sessionId: string; kind: AgentSignalKind }> = [];
  // #770 — track every approval-sink call so the locally-answered expiry path
  // can be asserted (expireForSession reason + that nothing broadcasts).
  const approvalsCalls: Array<{ sessionId: string; reason: string; kind?: string }> = [];
  // The verdict gate's confirmed-detector outlet: a held detector candidate
  // broadcasts through this at window expiry, not through emitAgentEvent.
  const detectorEmitted: Array<{ sessionId: string; data: DetectorHeldEventData }> = [];
  let clock = 10_000;
  const deps = {
    listLiveSessions: () => sessions,
    emitAgentEvent: (sessionId: string, data: HookAgentEventData) => {
      emitted.push({ sessionId, data });
    },
    emitDetectorEvent: (sessionId: string, data: DetectorHeldEventData) => {
      detectorEmitted.push({ sessionId, data });
    },
    applyResumeBinding: (ptyId: string, binding: ResumeBinding) => {
      bindings.push({ ptyId, binding });
    },
    onTranscriptNudge: (sessionId: string, kind: AgentSignalKind) => {
      nudges.push({ sessionId, kind });
    },
    approvals: {
      noteHookAwaitingInput: () => { /* tracked at the registry level */ },
      noteGateAwaiting: () => 'gate-id',
      expireForSession: (sessionId: string, reason: string, kind?: string) => {
        approvalsCalls.push({ sessionId, reason, kind });
      },
    },
    log: () => { /* silent in tests */ },
    now: () => clock,
  };
  return {
    deps,
    emitted,
    detectorEmitted,
    bindings,
    nudges,
    approvalsCalls,
    advance: (ms: number) => { clock += ms; },
  };
}

describe('HookIngest', () => {
  let ingest: HookIngest;
  let fixture: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    // Fake timers: the verdict gate's provisional window is a real setTimeout
    // inside HookIngest, so confirmation is driven by advancing the clock.
    vi.useFakeTimers();
    fixture = makeDeps();
    ingest = new HookIngest(fixture.deps);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(lifecycleAlarmScenarios)('replays ingress alarm timeline: $name', (scenario) => {
    const startedAt = Date.now();
    const outputs: AlarmReplayOutput[] = [];
    const record = (event: HookAgentEventData | DetectorHeldEventData) => {
      // Status-only and vetoed events remain observable to the UI; this
      // contract measures exactly the confirmed notification outlets.
      if (event.decision !== 'emit') return;
      const status = event.status === 'waiting' ? 'complete' : event.status;
      if (status !== 'complete' && status !== 'error' && status !== 'awaiting_input') {
        throw new Error(`Unexpected alarm status: ${status}`);
      }
      outputs.push({ atMs: Date.now() - startedAt, status });
    };
    const replayIngest = new HookIngest({
      ...fixture.deps,
      now: () => Date.now(),
      emitAgentEvent: (_sessionId, data) => record(data),
      emitDetectorEvent: (_sessionId, data) => record(data),
    });
    try {
      replayTimeline(scenario, {
        advanceBy: (ms) => vi.advanceTimersByTime(ms),
        dispatch: (input) => {
          if (input.source === 'hook') {
            expect(replayIngest.handle(makeSignal({
              ptyId: 'pty-a', kind: input.kind, payload: input.payload ?? {}, ts: Date.now(),
            })).ok).toBe(true);
          } else {
            replayIngest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: input.status });
          }
        },
        checkpoint: (expected, atMs) => expect(outputs, `${scenario.name} at ${atMs}ms`).toEqual(expected),
      });
    } finally {
      replayIngest.dispose();
    }
  });

  it('hands every resolved signal, payload intact, to onResolvedSignal', () => {
    const seen: Array<[string, AgentSignal]> = [];
    const withHook = new HookIngest({ ...fixture.deps, onResolvedSignal: (id: string, signal: AgentSignal) => { seen.push([id, signal]); } });
    const failure = makeSignal({ ptyId: 'pty-a', kind: 'agent.stop_failure', payload: { error: 'rate_limit', last_assistant_message: "You've hit your limit" } });
    withHook.handle(failure);
    expect(seen).toEqual([['pty-a', failure]]);
    withHook.handle(makeSignal({ ptyId: 'nobody' , cwd: '/elsewhere' }));
    expect(seen).toHaveLength(1);
  });

  describe('envelope validation', () => {
    it('rejects anything that is not a canonical AgentSignal', () => {
      expect(ingest.handle(null).reason).toBe('invalid-envelope');
      expect(ingest.handle({ kind: 'nope', agent: 'claude', cwd: '/repo', payload: {}, ts: 1 }).reason)
        .toBe('invalid-envelope');
      // Unknown agent slug — an older/rogue bridge.
      expect(ingest.handle(makeSignal({ agent: 'ghost' as AgentSignal['agent'] })).reason)
        .toBe('invalid-envelope');
      expect(fixture.emitted).toHaveLength(0);
    });

    it('records signal health BEFORE resolution, so an unroutable hook still counts', () => {
      const unroutable = ingest.handle(makeSignal({ cwd: '/elsewhere', workspaceId: undefined }));
      expect(unroutable).toEqual({ ok: false, reason: 'no-workspace-match' });
      const stats = ingest.getLatencyMeter().getStats();
      expect(stats.total).toBe(1);
      expect(stats.workspaceMatchRate).toEqual({ matched: 0, missed: 1 });
    });
  });

  describe('emission', () => {
    it('broadcasts an agent.event carrying source/hookKind/decision and the display name', () => {
      // Arm the turn gate first — the alarm drops a stop on a pane it never
      // saw work (idle-chrome repaint protection).
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      const res = ingest.handle(makeSignal({ ptyId: 'pty-a', workspaceId: 'ws-1' }));
      // hold: the bridge is answered NOW; the broadcast waits out the
      // provisional window (the 2s hook budget must never block on it).
      expect(res).toEqual({ ok: true });
      expect(fixture.emitted).toHaveLength(1);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted).toHaveLength(2);
      const { sessionId, data } = fixture.emitted[1];
      expect(sessionId).toBe('pty-a');
      // Display name, not the slug: main reads this field straight into the
      // sidebar label and back through agentDisplayToSlug.
      expect(data.agent).toBe('Claude Code');
      expect(data.status).toBe('complete');
      expect(data.message).toBe('Task finished');
      expect(data.source).toBe('hook');
      expect(data.hookKind).toBe('agent.stop');
      expect(data.decision).toBe('emit');
      expect(data.signal.kind).toBe('agent.stop');
    });

    it('#1463 — a SubagentStop after the turn ended does not reopen it', () => {
      // Live dogfood (Claude Code 2.1.281): every Stop was followed ~6 s later
      // by a background SubagentStop, whose `running` repainted the finished
      // pane Running for two minutes.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.subagent_stop' }));
      // Inside the turn it is still the turn's work.
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ status: 'running', hookKind: 'agent.subagent_stop' });
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ status: 'complete', hookKind: 'agent.stop' });
      const count = fixture.emitted.length;
      vi.advanceTimersByTime(6_000);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.subagent_stop' }));
      expect(fixture.emitted).toHaveLength(count);
      // The next turn start reopens it, and its subagents count again.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.subagent_stop' }));
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ status: 'running', hookKind: 'agent.subagent_stop' });
    });

    it('marks a SessionStart at the prompt (no open turn), never one inside a running turn', () => {
      const compact = () => makeSignal({ ptyId: 'pty-a', kind: 'agent.session_start', payload: { source: 'compact' } });
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(compact());
      // Auto-compaction inside the turn: the turn goes on.
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.session_start' });
      expect(fixture.emitted.at(-1)?.data).not.toHaveProperty('atPrompt');
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      // `/compact` typed at the prompt after the turn ended.
      ingest.handle(compact());
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.session_start', atPrompt: true });
    });

    it('maps subagent_stop and awaiting_input to their own shapes', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.subagent_stop' }));
      // A subagent stop is never a lead-turn end: status-only, immediate, and
      // RUNNING — the pane's own turn is still going.
      expect(fixture.emitted[0].data).toMatchObject({
        status: 'running',
        message: 'Subagent finished',
        decision: 'internal',
      });
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.awaiting_input' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted[1].data).toMatchObject({
        status: 'awaiting_input',
        message: 'Awaiting input',
        decision: 'emit',
      });
    });

    it('reports a broadcast failure as internal-error rather than throwing at the bridge', () => {
      const boom = makeDeps();
      boom.deps.emitAgentEvent = () => { throw new Error('pipe closed'); };
      const failing = new HookIngest(boom.deps);
      // A gate-missed stop still broadcasts its status-only event immediately,
      // so the failure surfaces on the same path it always did.
      expect(failing.handle(makeSignal({ ptyId: 'pty-a' }))).toEqual({ ok: false, reason: 'internal-error' });
    });
  });

  describe('session_start broadcast (A3 — clearing stale labels on pane reuse)', () => {
    it('broadcasts as the metadata class, distinguished only by hookKind', () => {
      const res = ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.session_start',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: { session_id: 'raw-uuid' },
      }));
      expect(res).toEqual({ ok: true });
      expect(fixture.emitted).toHaveLength(1);
      const { sessionId, data } = fixture.emitted[0];
      expect(sessionId).toBe('pty-a');
      expect(data.agent).toBe('Claude Code');
      expect(data.status).toBe('running');
      expect(data.message).toBe('');
      expect(data.source).toBe('hook');
      // The ONLY thing separating this from an activity ping — main branches
      // on it to decide "clear the labels" vs "set the running label".
      expect(data.hookKind).toBe('agent.session_start');
      expect(data.decision).toBe('activity');
      expect(data.signal.payload).toEqual({ session_id: 'raw-uuid' });
    });

    it('keeps session_start out of the dedup ledger', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.session_start' }));
      // A ledger entry here would make the session's FIRST real turn-end land
      // as 'dedup' — a silent completion on every fresh session.
      expect(ingest.router.recordDetector('claude', 'agent.stop', 'pty-a', 10_000)).toBe('emit');
    });

    it('leaves the following turn-end a first-class emit', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.session_start' }));
      fixture.advance(100);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.map((e) => [e.data.hookKind, e.data.decision])).toEqual([
        ['agent.session_start', 'activity'],
        ['agent.activity', 'activity'],
        ['agent.stop', 'emit'],
      ]);
    });

    it('still captures the resume binding locally (unchanged by the broadcast)', () => {
      ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.session_start',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
      }));
      expect(fixture.bindings).toHaveLength(1);
      expect(fixture.bindings[0].binding.sessionId).toBe('0a1b2c3d-0000-4000-8000-000000000001');
    });
  });

  describe('user_prompt_submit broadcast (turn start — hook-driven running)', () => {
    it('broadcasts running immediately, stamped with its own hookKind', () => {
      const res = ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.user_prompt_submit',
        payload: { prompt: 'do the thing' },
      }));
      expect(res).toEqual({ ok: true });
      // No byte threshold, no throttle window: one hook, one broadcast.
      expect(fixture.emitted).toHaveLength(1);
      const { sessionId, data } = fixture.emitted[0];
      expect(sessionId).toBe('pty-a');
      expect(data.status).toBe('running');
      expect(data.agent).toBe('Claude Code');
      expect(data.source).toBe('hook');
      // The stamp is what lets main tell this apart from an activity ping and
      // light the status dot rather than write a Fleet activity line.
      expect(data.hookKind).toBe('agent.user_prompt_submit');
      expect(data.decision).toBe('activity');
    });

    it('keeps the turn start out of the dedup ledger', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      // A ledger entry here would make this turn's own end land as 'dedup' —
      // a silent completion on every turn.
      expect(ingest.router.recordDetector('claude', 'agent.stop', 'pty-a', 10_000)).toBe('emit');
    });

    it('arms the turn gate so this turn’s stop can announce', () => {
      // The alarm drops a stop on a pane it never saw work. Before the turn
      // start was classified it fell through to the non-emit drop, and a
      // hook-only turn (no tool calls) had no working evidence at all.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      fixture.advance(100);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.map((e) => [e.data.hookKind, e.data.decision])).toEqual([
        ['agent.user_prompt_submit', 'activity'],
        ['agent.stop', 'emit'],
      ]);
    });
  });

  describe('stop_failure broadcast (turn end on an API error)', () => {
    it('keeps an API failure when a generic Stop arrives before its alarm confirms', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop_failure' }));
      vi.advanceTimersByTime(100);
      fixture.advance(100);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      const alarms = fixture.emitted.filter((e) => e.data.decision === 'emit');
      expect(alarms.map((e) => [e.data.hookKind, e.data.status])).toEqual([
        ['agent.stop_failure', 'error'],
      ]);
    });

    it('broadcasts error, never complete, and says what failed', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop_failure' }));
      // The cue is `attention`, so the candidate always holds a window.
      expect(fixture.emitted).toHaveLength(1);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      const failure = fixture.emitted[1];
      expect(failure.sessionId).toBe('pty-a');
      expect(failure.data.status).toBe('error');
      expect(failure.data.hookKind).toBe('agent.stop_failure');
      expect(failure.data.decision).toBe('emit');
      // The message is the toast title main builds. "Task finished" here would
      // be the exact lie this kind exists to stop telling.
      expect(failure.data.message).toBe('Turn failed (API error)');
    });

    it('closes the turn gate, so a stray later stop cannot announce a completion', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop_failure' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      const afterFailure = fixture.emitted.length;
      // A Stop arriving behind the failure with no new work in between: the
      // alarm confirmed the attention window, so `announced` is set and
      // `seenWorking` cleared — the gate drops it to a status-only 'internal'
      // and no second, contradicting completion toast fires.
      fixture.advance(100);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.slice(afterFailure).map((e) => e.data.decision)).toEqual(['internal']);
    });

    it('is deduped against the detector the same way a stop is', () => {
      // A detector emission for the same pane and kind inside the window makes
      // the hook land as 'dedup' — the ledger is the shared one, not a
      // separate path bolted on for failures.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.router.recordDetector('claude', 'agent.stop_failure', 'pty-a', 10_000);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop_failure' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.at(-1)?.data.decision).toBe('dedup');
    });

    it('reports without a turn start — an API error on an unarmed pane still lands', () => {
      // Unlike a stop, this is not gated on working evidence: `attention`
      // windows skip the turn gate, and a turn that failed before any tool
      // call is exactly when the operator most needs to be told.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop_failure' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.map((e) => [e.data.hookKind, e.data.status])).toEqual([
        ['agent.stop_failure', 'error'],
      ]);
    });
  });

  describe('input_answered (#770 — locally-answered AskUserQuestion expires the phone card)', () => {
    it('expires the pending request with reason answered-locally and never broadcasts', () => {
      // PC answers an AskUserQuestion directly: the bridge promotes the
      // AskUserQuestion PostToolUse to agent.input_answered, and the daemon
      // expires the still-pending phone card mid-turn — before agent.stop.
      const res = ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.input_answered' }));
      expect(res).toEqual({ ok: true });
      expect(fixture.approvalsCalls).toEqual([
        { sessionId: 'pty-a', reason: 'answered-locally', kind: 'awaiting_input' },
      ]);
      // Not a turn boundary or even a metadata ping: nothing fans out.
      expect(fixture.emitted).toHaveLength(0);
    });

    it('#1463 — hands the answer to the daemon so the pane leaves Needs you now', () => {
      // The key check cannot see every answer (a mouse click on an option), so
      // the agent's own "answered" signal is the release path of last resort.
      // A permission gate answer is not a question answer and stays out.
      const answered: Array<[string, number]> = [];
      const withHook = new HookIngest({
        ...fixture.deps,
        onInputAnswered: (id: string, at: number) => { answered.push([id, at]); },
      });
      withHook.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.permission_answered' }));
      expect(answered).toEqual([]);
      // Routed only by cwd/workspace: a guess, which could be a sibling pane's
      // agent answering its own question — never released on that.
      withHook.handle(makeSignal({ kind: 'agent.input_answered', workspaceId: 'ws-1' }));
      // It DID resolve to pty-a (the card sweep ran) — only the release is withheld.
      expect(fixture.approvalsCalls.at(-1)).toEqual({ sessionId: 'pty-a', reason: 'answered-locally', kind: 'awaiting_input' });
      expect(answered).toEqual([]);
      withHook.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.input_answered', ts: 2_000 }));
      expect(answered).toEqual([['pty-a', 2_000]]);
      // The status still travels on the daemon's `answered` broadcast, never here.
      expect(fixture.emitted).toHaveLength(0);
    });

    it('scopes the sweep to awaiting_input so a parallel permission gate survives', () => {
      // A turn can open a gate and an AskUserQuestion at once. Answering the
      // question locally says nothing about the gate, and expiring the gate
      // record drops its waiter — the tool falls back to the local prompt
      // while the phone operator just sees the card vanish.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.input_answered' }));
      expect(fixture.approvalsCalls[0].kind).toBe('awaiting_input');
    });

    it('scopes a locally-answered permission gate to awaiting_permission', () => {
      // The mirror of the rule above: a gate answered in the TUI must not
      // expire a question card still on screen.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.permission_answered' }));
      expect(fixture.approvalsCalls).toEqual([
        { sessionId: 'pty-a', reason: 'answered-locally', kind: 'awaiting_permission' },
      ]);
    });

    it('does not capture a resume binding or nudge the transcript (early return)', () => {
      ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.input_answered',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
      }));
      expect(fixture.bindings).toHaveLength(0);
      expect(fixture.nudges).toHaveLength(0);
    });

    it('keeps the agent.stop backstop — a later stop still expires + broadcasts', () => {
      // If PostToolUse never arrives (turn interrupted), agent.stop is the
      // backstop. A second expireForSession on an already-expired record is a
      // registry-level no-op; here we confirm the signal path still routes it.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.input_answered' }));
      fixture.advance(100);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      // The turn-ended expiry rides the resume closure: a REBUTTED stop must
      // leave the phone card alive, so it may only fire at confirmation.
      expect(fixture.approvalsCalls).toEqual([
        { sessionId: 'pty-a', reason: 'answered-locally', kind: 'awaiting_input' },
      ]);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.approvalsCalls).toEqual([
        { sessionId: 'pty-a', reason: 'answered-locally', kind: 'awaiting_input' },
        // The backstop stays kind-agnostic: the turn ended, so every pending
        // record on the pane is moot regardless of kind.
        { sessionId: 'pty-a', reason: 'turn-ended', kind: undefined },
      ]);
      // Only the stop broadcasts — input_answered stayed silent.
      const stops = fixture.emitted.filter((e) => e.data.hookKind === 'agent.stop');
      expect(stops).toHaveLength(1);
      expect(stops[0].data.decision).toBe('emit');
    });
  });

  describe('activity broadcast (A2 — main’s Fleet activity line)', () => {
    const toolPayload = { tool_name: 'Bash', tool_input: { command: 'npm test' } };

    it('broadcasts PostToolUse as a running/activity event carrying the raw payload', () => {
      const res = ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.activity',
        payload: toolPayload,
      }));
      expect(res).toEqual({ ok: true });
      expect(fixture.emitted).toHaveLength(1);
      const { sessionId, data } = fixture.emitted[0];
      expect(sessionId).toBe('pty-a');
      expect(data.agent).toBe('Claude Code');
      expect(data.status).toBe('running');
      expect(data.message).toBe('');
      expect(data.source).toBe('hook');
      expect(data.hookKind).toBe('agent.activity');
      expect(data.decision).toBe('activity');
      // The daemon stays dumb: main summarizes the tool name from the envelope.
      expect(data.signal.payload).toEqual(toolPayload);
    });

    it('keeps activity out of the dedup ledger entirely', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: toolPayload }));
      // An activity ledger entry would have poisoned the real turn boundary.
      expect(ingest.router.recordDetector('claude', 'agent.stop', 'pty-a', 10_000)).toBe('emit');
      // ...and the hook's own Stop must still be a first-class 'emit'.
      const other = makeDeps();
      const i2 = new HookIngest(other.deps);
      i2.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: toolPayload }));
      i2.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(other.emitted.map((e) => e.data.decision)).toEqual(['activity', 'emit']);
    });

    it('does not throttle — the bridge already rate-limits at the source', () => {
      for (let n = 0; n < 5; n++) {
        ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: toolPayload }));
      }
      expect(fixture.emitted).toHaveLength(5);
    });

    it('still marks the pane hook-governed', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: toolPayload }));
      expect(ingest.router.isGovernedFor('pty-a', 'claude', 10_000)).toBe(true);
    });

    it('drops an activity signal that resolves to no live pane', () => {
      expect(ingest.handle(makeSignal({ cwd: '/elsewhere', kind: 'agent.activity' })))
        .toEqual({ ok: false, reason: 'no-workspace-match' });
      expect(fixture.emitted).toHaveLength(0);
    });
  });

  describe('daemon.hooks.health payload (A2)', () => {
    it('reports cumulative latency stats and a null flood window when idle', () => {
      const health = ingest.health();
      expect(health.latency.total).toBe(0);
      expect(health.latency.workspaceMatchRate).toEqual({ matched: 0, missed: 0 });
      expect(health.refused).toEqual({ claimedPaneNotLive: 0, gateBypassedOnRefusedClaim: 0, gateUnverifiedRoute: 0 });
      // Nothing recorded yet → no partial window to report.
      expect(health.flood).toBeNull();
    });

    it('moves both counters as signals land', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity' }));
      ingest.handle(makeSignal({ cwd: '/elsewhere' })); // unroutable
      const health = ingest.health();
      expect(health.latency.total).toBe(3);
      expect(health.latency.workspaceMatchRate).toEqual({ matched: 2, missed: 1 });
      expect(health.latency.perAgent.claude).toBe(3);
      expect(health.flood).toMatchObject({ total: 3, degraded: 0, fastPathed: 3 });
    });

    it('is non-destructive, so polling never blanks the daemon’s own log line', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      expect(ingest.health().flood?.total).toBe(1);
      // A second read sees the same window — health() must not flush it.
      expect(ingest.health().flood?.total).toBe(1);
    });
  });

  describe('the Iron Rule, arbitrated locally', () => {
    it('collapses a detector repaint against a confirmed emit inside the dedup window', () => {
      // Detector-ONLY pane: a hook-armed pane vetoes the detector before the
      // alarm ever sees it (covered below), so the repaint collapse this test
      // pins is the detector→detector one. 'running' is the working evidence.
      ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'running' });
      ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'complete' });
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.detectorEmitted.at(-1)?.data.decision).toBe('emit');
      // The next turn's working evidence re-arms the gate (clears `announced`)
      // so the repaint can arbitrate at all — and inside the 10s window of the
      // confirmed emit it lands as 'dedup' at ITS confirmation.
      fixture.advance(200);
      ingest.notePaneWorking('pty-a', 'claude');
      expect(ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'complete' }))
        .toEqual({ source: 'detector', decision: 'pending' });
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.detectorEmitted.at(-1)?.data.decision).toBe('dedup');
    });

    it('replaces a pending detector window with the hook Stop — decision stays "emit", never a stale "dedup"', () => {
      // detect-then-hook race: the detector's repaint leads by tens of ms,
      // the hook's Stop replaces its provisional window (R2). The detector's
      // stash never fires, and because ledger writes happen at CONFIRMATION
      // (R1), the hook's recordHook runs against an empty ledger — 'emit'.
      ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'running' });
      ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'complete' });
      fixture.advance(50);
      expect(ingest.handle(makeSignal({ ptyId: 'pty-a' }))).toEqual({ ok: true });
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.detectorEmitted).toHaveLength(0);
      expect(fixture.emitted).toHaveLength(1);
      expect(fixture.emitted[0].data.decision).toBe('emit');
    });

    it('lets a different kind through — a Stop after an awaiting_input is a distinct event', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.awaiting_input' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      // The user answers and the agent works again — that clears `announced`
      // and re-arms the gate, so the turn's real end announces.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      fixture.advance(100);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.map((e) => [e.data.hookKind, e.data.decision])).toEqual([
        ['agent.awaiting_input', 'emit'],
        ['agent.activity', 'activity'],
        ['agent.stop', 'emit'],
      ]);
    });
  });

  describe('the verdict gate, end-to-end through handle()', () => {
    it('rebuttal inside the window: no broadcast ever fires and the ledger stays clean', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      expect(ingest.handle(makeSignal({ ptyId: 'pty-a' }))).toEqual({ ok: true });
      // A tool call resumes inside the provisional window — the stop was a
      // repaint, not a turn end.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Edit' } }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
      expect(fixture.emitted.filter((e) => e.data.hookKind === 'agent.stop')).toHaveLength(0);
      // R1: a rebutted candidate wrote nothing to the dedup ledger — the turn's
      // real Stop must still arbitrate against an empty ledger, not a ghost.
      fixture.advance(100);
      expect(ingest.router.recordDetector('claude', 'agent.stop', 'pty-a', 10_100)).toBe('emit');
    });

    it('a stop stamped with leftover background work drops immediately and arms the gate', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      const res = ingest.handle(makeSignal({
        ptyId: 'pty-a',
        payload: { wmux_leftover_work: 2 },
      }));
      // Not held — the bridge is answered and the candidate is rejected NOW.
      expect(res).toEqual({ ok: true });
      // #1096 — the projection must agree with the verdict: the turn has NOT
      // ended, so the status says running, not eventShapeFor's 'complete'
      // (which sat on the roster for the whole background-agent hold).
      expect(fixture.emitted.at(-1)?.data).toMatchObject({
        hookKind: 'agent.stop',
        decision: 'internal',
        status: 'running',
        message: 'Waiting on background agents',
      });
      // The leftover stop counts as WORKING evidence (the turn is still going),
      // so a subsequent clean stop in the same turn may still announce — and
      // that real stop projects 'complete' exactly as before.
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.at(-1)?.data).toMatchObject({
        decision: 'emit',
        status: 'complete',
      });
    });

    it('a stop held for a background shell, then its task-notification turn, ends at complete', () => {
      // Live hook sequence (DocuCompare pane, 2026-10-11): the turn ends with
      // one background shell still running, the shell finishes, and Claude
      // Code runs a task-notification turn that fires UserPromptSubmit and
      // Stop like any other. That last Stop is the one that must close the
      // pane; its leftover count comes from the bridge's transcript miner.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', payload: { wmux_leftover_work: 1 } }));
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.stop', status: 'running' });

      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.at(-1)?.data).toMatchObject({
        hookKind: 'agent.stop',
        decision: 'emit',
        status: 'complete',
      });
    });

    it('an interrupted-turn Stop settles the pane without a completion', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      fixture.advance(1_000);
      ingest.handle(makeSignal({
        ptyId: 'pty-a',
        payload: { wmux_turn_reason: 'aborted', wmux_turn_ended_at: 10_500 },
      }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
      expect(fixture.emitted.at(-1)?.data).toMatchObject({
        hookKind: 'agent.stop',
        decision: 'internal',
        status: 'complete',
      });
    });

    it('an interrupted-turn Stop that lands after the next prompt is dropped', () => {
      // The mod sends the Stop a second after the interrupt; the user typed a
      // new prompt in between, so that prompt's turn owns the pane.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      fixture.advance(1_000);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      const before = fixture.emitted.length;
      expect(ingest.handle(makeSignal({
        ptyId: 'pty-a',
        payload: { wmux_turn_reason: 'aborted', wmux_turn_ended_at: 10_500 },
      }))).toEqual({ ok: true });
      expect(fixture.emitted).toHaveLength(before);
      // The new turn's own Stop still announces.
      fixture.advance(100);
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ decision: 'emit', status: 'complete' });
    });

    describe('Claude Code\'s Interrupt hook (2.1.335+), as the bridge sends it', () => {
      // The bridge's envelope for an Interrupt: an interrupted Stop carrying
      // the hook's own fields. Its `ts` is the interrupt's time.
      const interrupt = (source: string, ts: number, extra: Record<string, unknown> = {}) => makeSignal({
        ptyId: 'pty-a',
        ts,
        payload: { hook_event_name: 'Interrupt', source, reason: 'stop', ...extra, wmux_turn_reason: 'aborted' },
      });
      const startTurn = () => {
        ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
        ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
        fixture.advance(1_000);
      };

      it.each([
        ['user', { via: 'terminal' }],
        ['user', { via: 'client' }],
        ['session', {}],
        ['system', { reason: 'permission_denied' }],
      ] as const)('settles the pane at once, with no completion alarm: source %s', (source, extra) => {
        startTurn();
        expect(ingest.handle(interrupt(source, 11_000, extra))).toEqual({ ok: true });
        // At once: no window is held for it.
        expect(fixture.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.stop', decision: 'internal', status: 'complete' });
        expect(fixture.emitted.at(-1)?.data.signal.payload).toMatchObject({ hook_event_name: 'Interrupt', source });
        vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
        expect(fixture.emitted.some((e) => e.data.decision === 'emit')).toBe(false);
      });

      it('a prompt queued right behind the interrupt shows running, and its own Stop still announces', () => {
        startTurn();
        ingest.handle(interrupt('user', 11_000, { via: 'terminal' }));
        fixture.advance(20);
        ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
        expect(fixture.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.user_prompt_submit', status: 'running' });
        ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Edit' } }));
        fixture.advance(500);
        ingest.handle(makeSignal({ ptyId: 'pty-a' }));
        vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
        expect(fixture.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.stop', decision: 'emit', status: 'complete' });
      });

      it('an Interrupt delivered after the queued prompt landed has no effect', () => {
        // Two hook processes: the interrupt's started first (its ts), the
        // queued prompt's reached the daemon first.
        startTurn();
        fixture.advance(30);
        ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
        const before = fixture.emitted.length;
        expect(ingest.handle(interrupt('user', 11_000))).toEqual({ ok: true });
        expect(fixture.emitted).toHaveLength(before);
      });

      it('a prompt that landed while the Interrupt\'s hook was still starting owns the pane', () => {
        // The bridge run started 200 ms after the prompt reached the daemon:
        // within the hook's spawn time, so the prompt came after the interrupt.
        startTurn();
        ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
        const before = fixture.emitted.length;
        ingest.handle(interrupt('user', 11_200));
        expect(fixture.emitted).toHaveLength(before);
      });

      it('the claude-mod\'s replay a second later changes nothing', () => {
        startTurn();
        ingest.handle(interrupt('session', 11_000));
        fixture.advance(1_000);
        ingest.handle(makeSignal({ ptyId: 'pty-a', payload: { wmux_turn_reason: 'aborted', wmux_turn_ended_at: 11_000, wmux_source: 'mod' } }));
        vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
        expect(fixture.emitted.some((e) => e.data.decision === 'emit')).toBe(false);
      });
    });

    it('an answered cue cancels a pending attention window before its broadcast', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.awaiting_input' }));
      // The user answers in the TUI before the window expires: the bridge
      // promotes the PostToolUse to input_answered, which must cancel the
      // held broadcast — the question no longer exists.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.input_answered' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
      expect(fixture.emitted.filter((e) => e.data.hookKind === 'agent.awaiting_input')).toHaveLength(0);
    });

    it('dropPty cancels an open provisional window — a reused id starts from an empty gate', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      ingest.dropPty('pty-a');
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
      expect(fixture.emitted.filter((e) => e.data.hookKind === 'agent.stop')).toHaveLength(0);
    });

    it('a confirmed completion makes the same turn\'s next stop an internal repaint', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.emitted.at(-1)?.data.decision).toBe('emit');
      // A second stop with no working evidence in between — `announced` is
      // still set, so the alarm rejects it as a repaint of the SAME turn and
      // it broadcasts immediately as internal (status dot only, no ledger).
      expect(ingest.handle(makeSignal({ ptyId: 'pty-a' }))).toEqual({ ok: true });
      expect(fixture.emitted.at(-1)?.data).toMatchObject({
        hookKind: 'agent.stop',
        decision: 'internal',
      });
    });
  });

  describe('hook authority', () => {
    it('is touched by EVERY resolved kind, including the non-emit ones', () => {
      expect(ingest.router.isGovernedFor('pty-a', 'claude', 10_000)).toBe(false);
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.session_start' }));
      expect(ingest.router.isGovernedFor('pty-a', 'claude', 10_000)).toBe(true);
      // A different agent on the same pane is a genuinely distinct source.
      expect(ingest.router.isGovernedFor('pty-a', 'codex', 10_000)).toBe(false);
    });

    it('is dropped with the pane, so a reused id falls back to the detector', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.session_start' }));
      ingest.dropPty('pty-a');
      expect(ingest.router.isGovernedFor('pty-a', 'claude', 10_000)).toBe(false);
    });
  });

  describe('resume binding', () => {
    // #1823: a Codex hook pointed at the Claude bridge sends `agent: 'claude'`
    // with the rollout's filename stem as the id. Shape from the report.
    const ROLLOUT_STEM = 'rollout-2026-10-03T12-48-30-01234567-89ab-7cde-8fab-0123456789ab';
    const rolloutSignal = (kind: AgentSignalKind) => makeSignal({
      ptyId: 'pty-a',
      kind,
      cwd: 'C:\\work\\repo',
      agentSessionId: ROLLOUT_STEM,
      payload: { transcript_path: `C:\\Users\\me\\.codex\\sessions\\2026\\10\\03\\${ROLLOUT_STEM}.jsonl` },
    });

    it('drops a Claude-bridge signal that carries a Codex rollout, logging once per pane (#1823)', () => {
      const logs: string[] = [];
      const i = new HookIngest({ ...fixture.deps, log: (_level: string, m: string) => { logs.push(m); } });
      expect(i.handle(rolloutSignal('agent.session_start'))).toEqual({ ok: true });
      expect(i.handle(rolloutSignal('agent.stop'))).toEqual({ ok: true });
      expect(fixture.bindings).toEqual([]);
      expect(fixture.emitted).toEqual([]);
      expect(i.router.isGovernedFor('pty-a', 'claude', 10_000)).toBe(false);
      expect(logs.filter((m) => m.includes('Codex rollout'))).toHaveLength(1);
    });

    it('drops it on the transcript basename alone, POSIX or Windows (#1823)', () => {
      for (const transcript_path of [
        `/home/me/.codex/sessions/2026/10/03/${ROLLOUT_STEM}.jsonl`,
        `C:\\Users\\me\\.codex\\sessions\\2026\\10\\03\\${ROLLOUT_STEM}.jsonl`,
      ]) {
        ingest.handle(makeSignal({
          ptyId: 'pty-a',
          kind: 'agent.stop',
          agentSessionId: '01234567-89ab-7cde-8fab-0123456789ab',
          payload: { transcript_path },
        }));
      }
      expect(fixture.bindings).toEqual([]);
    });

    it('refuses a binding whose id the agent cannot resume, but keeps the signal (#1823)', () => {
      expect(ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop', agentSessionId: 'not-a-uuid' }))).toEqual({ ok: true });
      expect(fixture.bindings).toEqual([]);
      expect(fixture.emitted).toHaveLength(1);
    });

    it('refuses a binding for a different agent than the one alive in the pane (#1823)', () => {
      let live: string | undefined = 'codex';
      const i = new HookIngest({ ...fixture.deps, liveAgentFor: () => live });
      const claudeStop = makeSignal({ ptyId: 'pty-a', kind: 'agent.stop', agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001' });
      i.handle(claudeStop);
      expect(fixture.bindings).toEqual([]);
      // Codex exited and the operator started Claude: switching still binds.
      live = undefined;
      i.handle({ ...claudeStop, ts: 2_000 });
      expect(fixture.bindings.map((b) => b.binding.agent)).toEqual(['claude']);
    });

    it('captures on session-lifecycle kinds, with permission mode and transcript path', () => {
      ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.session_start',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: { permissionMode: 'bypassPermissions', transcript_path: projectsPath('0a1b2c3d-0000-4000-8000-000000000001') },
      }));
      expect(fixture.bindings).toEqual([{
        ptyId: 'pty-a',
        binding: {
          agent: 'claude',
          sessionId: '0a1b2c3d-0000-4000-8000-000000000001',
          cwd: '/repo',
          permissionMode: 'bypassPermissions',
          transcriptPath: projectsPath('0a1b2c3d-0000-4000-8000-000000000001'),
          ts: 1_000,
        },
      }]);
    });

    // The envelope is authenticated but not trusted: an unvalidated
    // transcript_path is a daemon-side arbitrary-file-read whose contents are
    // rendered as the pane's conversation. Refusal must cost the path only —
    // never the binding and never the signal.
    it('refuses a transcript_path outside the Claude projects root', () => {
      const res = ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.stop',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: { transcript_path: '/etc/0a1b2c3d-0000-4000-8000-000000000001.jsonl' },
      }));
      expect(res).toEqual({ ok: true });
      expect(fixture.bindings).toHaveLength(1);
      expect(fixture.bindings[0].binding.transcriptPath).toBeUndefined();
      expect(fixture.bindings[0].binding.sessionId).toBe('0a1b2c3d-0000-4000-8000-000000000001');
    });

    it('refuses a transcript_path whose basename is not the agent session id', () => {
      ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.stop',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: { transcript_path: projectsPath('someone-else') },
      }));
      expect(fixture.bindings[0].binding.transcriptPath).toBeUndefined();
    });

    it('refuses a traversal that climbs out of the projects root', () => {
      ingest.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.stop',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: {
          transcript_path: path.join(
            os.homedir(), '.claude', 'projects', '..', '..', '0a1b2c3d-0000-4000-8000-000000000001.jsonl',
          ),
        },
      }));
      expect(fixture.bindings[0].binding.transcriptPath).toBeUndefined();
    });

    // #2270: a WSL pane's Claude reports its transcript as a Linux path inside
    // the distro, which this process cannot open as given. Its own projects
    // file is kept as the Linux path only (wslTranscriptPath), never as
    // transcriptPath, and not warned about; any other path keeps the refusal.
    describe('a WSL pane\'s transcript path', () => {
      const SID = '0a1b2c3d-0000-4000-8000-000000000001';
      const own = `/home/dev/.claude/projects/-home-dev-repo/${SID}.jsonl`;
      function wslIngest(wslTarget?: { distribution: string; user: string }) {
        const f = makeDeps([session({ id: 'pty-a', ...(wslTarget ? { wslTarget } : {}) })]);
        const logs: Array<{ level: string; message: string }> = [];
        const i = new HookIngest({ ...f.deps, log: (level: string, message: string) => { logs.push({ level, message }); } });
        const stop = (transcript_path: string) => i.handle(makeSignal({
          ptyId: 'pty-a', kind: 'agent.stop', agentSessionId: SID,
          payload: { transcript_path, permissionMode: 'bypassPermissions' },
        }));
        const warned = () => logs.some((l) => l.level === 'warn' && l.message.includes('refused transcript_path'));
        return { f, stop, warned };
      }

      it('keeps the distro user\'s own file as its Linux path only, without a refusal', () => {
        const w = wslIngest({ distribution: 'Ubuntu', user: 'dev' });
        expect(w.stop(own)).toEqual({ ok: true });
        expect(w.warned()).toBe(false);
        expect(w.f.bindings).toHaveLength(1);
        expect(w.f.bindings[0].binding).toMatchObject({ sessionId: SID, permissionMode: 'bypassPermissions', wslTranscriptPath: own });
        expect(w.f.bindings[0].binding.transcriptPath).toBeUndefined();
      });

      it('binds the mode a turn starts in, before any Stop, and keeps the latest one', () => {
        const w = wslIngest({ distribution: 'Ubuntu', user: 'dev' });
        const signal = (kind: AgentSignalKind, permissionMode?: string, ts = 1) => makeSignal({
          ptyId: 'pty-a', kind, agentSessionId: SID, ts,
          payload: { transcript_path: own, ...(permissionMode ? { permissionMode } : {}) },
        });
        const i = new HookIngest(w.f.deps);
        // SessionStart has no mode on a WSL pane; the first prompt does.
        expect(i.handle(signal('agent.session_start', undefined, 1))).toEqual({ ok: true });
        expect(i.handle(signal('agent.user_prompt_submit', 'bypassPermissions', 2))).toEqual({ ok: true });
        expect(w.f.bindings.map((b) => b.binding.permissionMode)).toEqual([undefined, 'bypassPermissions']);
        expect(w.f.bindings[1].binding).toMatchObject({ agent: 'claude', sessionId: SID });
        expect(i.handle(signal('agent.user_prompt_submit', 'acceptEdits', 3))).toEqual({ ok: true });
        expect(w.f.bindings[2].binding.permissionMode).toBe('acceptEdits');
      });

      it('still refuses another user\'s file, a traversal, and the same path from a non-WSL pane', () => {
        for (const [target, p] of [
          [{ distribution: 'Ubuntu', user: 'dev' }, `/home/other/.claude/projects/-repo/${SID}.jsonl`],
          [{ distribution: 'Ubuntu', user: 'dev' }, `/home/dev/.claude/projects/-repo/../../../../etc/${SID}.jsonl`],
          [undefined, own],
        ] as const) {
          const w = wslIngest(target);
          w.stop(p);
          expect(w.warned()).toBe(true);
          expect(w.f.bindings[0].binding.transcriptPath).toBeUndefined();
          expect(w.f.bindings[0].binding.wslTranscriptPath).toBeUndefined();
        }
      });
    });

    it('accepts a projects root relocated by CLAUDE_CONFIG_DIR in the pane env', () => {
      const f = makeDeps([session({
        id: 'pty-a',
        env: { WMUX_WORKSPACE_ID: 'ws-1', CLAUDE_CONFIG_DIR: '/opt/claude-cfg' },
      })]);
      const i = new HookIngest(f.deps);
      i.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.stop',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: { transcript_path: '/opt/claude-cfg/projects/-repo/0a1b2c3d-0000-4000-8000-000000000001.jsonl' },
      }));
      expect(f.bindings[0].binding.transcriptPath)
        .toBe('/opt/claude-cfg/projects/-repo/0a1b2c3d-0000-4000-8000-000000000001.jsonl');
    });

    it('drops an unknown permission mode instead of persisting it', () => {
      ingest.handle(makeSignal({
        ptyId: 'pty-a',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: { permissionMode: 'yolo' },
      }));
      expect(fixture.bindings[0].binding.permissionMode).toBeUndefined();
    });

    it('skips kinds that carry no session identity', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' })); // no agentSessionId
      expect(fixture.bindings).toHaveLength(0);
    });

    it('does not lose the signal when the binding write fails', () => {
      const f = makeDeps();
      f.deps.applyResumeBinding = () => { throw new Error('state write failed'); };
      const i = new HookIngest(f.deps);
      expect(i.handle(makeSignal({ ptyId: 'pty-a', agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001' }))).toEqual({ ok: true });
      expect(f.emitted).toHaveLength(1);
    });
  });

  describe('agent restart (#3391)', () => {
    const NEW_ID = '0a1b2c3d-0000-4000-8000-0000000000aa';
    const OLD_ID = '0a1b2c3d-0000-4000-8000-0000000000bb';
    const restarts = (sessions: HookIngestSession[], signal: Partial<AgentSignal>): Array<[string, string]> => {
      const f = makeDeps(sessions);
      const seen: Array<[string, string]> = [];
      const i = new HookIngest({ ...f.deps, onAgentRestart: (id: string, agent: string) => { seen.push([id, agent]); } });
      i.handle(makeSignal({ kind: 'agent.session_start', agentSessionId: NEW_ID, ...signal }));
      return seen;
    };
    const bound = [session({ id: 'pty-a', resumeBinding: { agent: 'claude', sessionId: OLD_ID } })];

    it('a pane-exact SessionStart from a start or resume (startup, resume) that binds a new session id is a restart', () => {
      for (const source of ['startup', 'resume']) {
        expect(restarts(bound, { ptyId: 'pty-a', payload: { source } })).toEqual([['pty-a', 'claude']]);
      }
    });

    it('so is one that keeps the session id (`claude -c`, `--resume <id>`)', () => {
      for (const source of ['startup', 'resume']) {
        expect(restarts(bound, { ptyId: 'pty-a', agentSessionId: OLD_ID, payload: { source } })).toEqual([['pty-a', 'claude']]);
      }
    });

    it('a clear or a compaction (the same process), no source, or a guessed route is not', () => {
      for (const source of ['clear', 'compact', undefined]) {
        expect(restarts(bound, { ptyId: 'pty-a', payload: source ? { source } : {} })).toEqual([]);
      }
      expect(restarts(bound, { payload: { source: 'startup' } })).toEqual([]);
    });
  });

  describe('transcript nudge (Chat View)', () => {
    // All five kinds a resolved signal can carry. Chat View needs every one:
    // the stop kinds are turn boundaries (and the first nudge that can carry a
    // freshly-captured transcriptPath), activity is the mid-turn liveness
    // nudge, awaiting_input puts the last assistant line on screen before the
    // composer locks, and session_start invalidates a reused pane's rows.
    const kinds: AgentSignalKind[] = [
      'agent.stop',
      'agent.subagent_stop',
      'agent.activity',
      'agent.awaiting_input',
      'agent.session_start',
    ];

    for (const kind of kinds) {
      it(`fires for ${kind}`, () => {
        const f = makeDeps();
        const i = new HookIngest(f.deps);
        i.handle(makeSignal({ ptyId: 'pty-a', kind, agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001' }));
        expect(f.nudges).toEqual([{ sessionId: 'pty-a', kind }]);
      });
    }

    it('fires AFTER the resume binding is captured, so the path is available', () => {
      const order: string[] = [];
      const f = makeDeps();
      f.deps.applyResumeBinding = () => { order.push('binding'); };
      f.deps.onTranscriptNudge = () => { order.push('nudge'); };
      const i = new HookIngest(f.deps);
      i.handle(makeSignal({
        ptyId: 'pty-a',
        kind: 'agent.stop',
        agentSessionId: '0a1b2c3d-0000-4000-8000-000000000001',
        payload: { transcript_path: '/t/0a1b2c3d-0000-4000-8000-000000000001.jsonl' },
      }));
      expect(order).toEqual(['binding', 'nudge']);
    });

    it('does NOT fire for an unresolved signal', () => {
      const f = makeDeps([session({ id: 'pty-a', cwd: '/elsewhere', env: {} })]);
      const i = new HookIngest(f.deps);
      expect(i.handle(makeSignal({ cwd: '/nowhere' })).reason).toBe('no-workspace-match');
      expect(f.nudges).toHaveLength(0);
    });

    it('does NOT fire for an invalid envelope', () => {
      const f = makeDeps();
      const i = new HookIngest(f.deps);
      i.handle({ kind: 'nope' });
      expect(f.nudges).toHaveLength(0);
    });

    it('does not lose the signal when the nudge throws', () => {
      const f = makeDeps();
      f.deps.onTranscriptNudge = () => { throw new Error('projector exploded'); };
      const i = new HookIngest(f.deps);
      expect(i.handle(makeSignal({ ptyId: 'pty-a' }))).toEqual({ ok: true });
      expect(f.emitted).toHaveLength(1);
    });
  });

  describe('detector arbitration (the daemon-side emission site)', () => {
    const complete = { agent: 'Claude Code', status: 'complete' };
    const awaiting = { agent: 'Claude Code', status: 'awaiting_input' };

    it('tags a plain detector emission and records it in the shared ledger', () => {
      // 'running' arms the turn gate — the only working evidence an
      // ungoverned pane's alarm ever sees.
      expect(ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'running' }))
        .toEqual({ source: 'detector' });
      expect(ingest.arbitrateDetector('pty-a', complete)).toEqual({ source: 'detector', decision: 'pending' });
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.detectorEmitted.at(-1)?.data.decision).toBe('emit');
      // Same-kind repeat inside the dedup window is the detector→detector
      // collapse — again held first, 'dedup' only at confirmation.
      ingest.notePaneWorking('pty-a', 'claude');
      expect(ingest.arbitrateDetector('pty-a', complete)).toEqual({ source: 'detector', decision: 'pending' });
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.detectorEmitted.at(-1)?.data.decision).toBe('dedup');
    });

    it('vetoes rather than dedups a detector turn-end that follows a hook', () => {
      // The veto is checked BEFORE the ledger, exactly as main ordered it: any
      // hook signal makes the pane governed, so the follow-up detector never
      // reaches recordDetector. 'dedup' would still suppress the toast, but it
      // would ALSO write the detector into the ledger and let a lifecycle tee
      // through — the veto is the stronger, hook-canonical outcome.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      fixture.advance(200);
      expect(ingest.arbitrateDetector('pty-a', complete)).toEqual({ source: 'detector', decision: 'veto' });
    });

    it('vetoes a turn-end on a hook-governed pane, but never an approval prompt', () => {
      // A non-emit kind is enough to establish authority.
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity' }));
      expect(ingest.arbitrateDetector('pty-a', complete)).toEqual({ source: 'detector', decision: 'veto' });
      // awaiting_input has no hook for the common approval prompts — vetoing
      // it would silence a genuinely blocked pane for the authority TTL. It is
      // still HELD (attention window) before its broadcast.
      expect(ingest.arbitrateDetector('pty-a', awaiting)).toEqual({ source: 'detector', decision: 'pending' });
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS);
      expect(fixture.detectorEmitted.at(-1)?.data).toMatchObject({
        status: 'awaiting_input',
        decision: 'emit',
      });
    });

    it('leaves authority for one agent from vetoing a different one on the same pane', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity' }));
      // The Codex turn DID work (byte-activity backstop), so its stop is
      // merely held, not vetoed by Claude's authority.
      ingest.notePaneWorking('pty-a', 'codex');
      expect(ingest.arbitrateDetector('pty-a', { agent: 'Codex CLI', status: 'complete' }))
        .toEqual({ source: 'detector', decision: 'pending' });
    });

    it('carries no decision for statuses that never participated in dedup', () => {
      expect(ingest.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'running' }))
        .toEqual({ source: 'detector' });
      expect(ingest.arbitrateDetector('pty-a', { agent: 'Some Unknown Agent', status: 'complete' }))
        .toEqual({ source: 'detector' });
    });
  });

  describe('signal health', () => {
    it('counts a burst without a single unresolved signal', () => {
      // The daemon resolves in-process, so a burst that would have saturated
      // main's renderer round-trip costs nothing here.
      for (let n = 0; n < 12; n++) ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      const stats = ingest.getLatencyMeter().getStats();
      expect(stats.total).toBe(12);
      expect(stats.workspaceMatchRate).toEqual({ matched: 12, missed: 0 });
      expect(stats.perAgent.claude).toBe(12);
    });
  });

  describe('Claude Code\'s post-turn fork through the permission gate', () => {
    const fork = { agent_id: 'a1b2c3', agent_type: '' };
    const gate = (payload: Record<string, unknown>) => makeSignal({ kind: 'agent.awaiting_permission', ptyId: 'pty-a', payload: { tool_name: 'Read', ...payload } });

    it('a fork\'s tool ~2 s after the Stop neither cancels the completion nor marks the pane running', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      fixture.advance(2_000);
      expect(ingest.handlePermissionGate(gate(fork))).toEqual({ ok: true, sessionId: 'pty-a' });
      expect(fixture.emitted.filter((e) => e.data.hookKind === 'agent.tool_started')).toHaveLength(0);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
      expect(fixture.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.stop', decision: 'emit', status: 'complete' });
    });

    it('a fork\'s gated tool raises no gate card: it follows the session\'s own permission flow', () => {
      let gates = 0;
      const gating = new HookIngest({ ...fixture.deps, gateConfig: () => ({ gatedTools: ['Bash'] }), approvals: { ...fixture.deps.approvals, noteGateAwaiting: () => { gates += 1; return 'gate-id'; } } });
      expect(gating.handlePermissionGate(makeSignal({ kind: 'agent.awaiting_permission', ptyId: 'pty-a', payload: { tool_name: 'Bash', ...fork } }))).toEqual({ ok: true, sessionId: 'pty-a' });
      expect(gates).toBe(0);
      expect(gating.handlePermissionGate(makeSignal({ kind: 'agent.awaiting_permission', ptyId: 'pty-a', payload: { tool_name: 'Bash' } }))).toMatchObject({ ok: true, gateId: 'gate-id' });
    });

    it('the lead\'s own tool and a real subagent\'s still mark the turn running and rebut the Stop', () => {
      ingest.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
      ingest.handle(makeSignal({ ptyId: 'pty-a' }));
      ingest.handlePermissionGate(gate({}));
      ingest.handlePermissionGate(gate({ agent_id: 'sub-1', agent_type: 'general-purpose' }));
      expect(fixture.emitted.filter((e) => e.data.hookKind === 'agent.tool_started' && e.data.status === 'running')).toHaveLength(2);
      vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
      expect(fixture.emitted.filter((e) => e.data.hookKind === 'agent.stop' && e.data.decision === 'emit')).toHaveLength(0);
    });
  });

  describe('permission gate vs the session permission mode', () => {
    // Build an ingest whose gate config actually gates Bash, and count the
    // gate records it opens. The shared fixture leaves gateConfig unset (=
    // nothing gated), which would make every assertion here vacuously pass.
    function gatingIngest() {
      const base = makeDeps();
      let gatesOpened = 0;
      const ingestWithGate = new HookIngest({
        ...base.deps,
        gateConfig: () => ({ gatedTools: ['Bash'] }),
        approvals: {
          ...base.deps.approvals,
          noteGateAwaiting: () => {
            gatesOpened += 1;
            return 'gate-id';
          },
        },
      });
      return { ingestWithGate, gates: () => gatesOpened, emitted: base.emitted };
    }

    function gateSignal(permissionMode?: string): AgentSignal {
      return makeSignal({
        kind: 'agent.awaiting_permission',
        ptyId: 'pty-a',
        payload: {
          tool_name: 'Bash',
          ...(permissionMode ? { permission_mode: permissionMode } : {}),
        },
      });
    }

    // The summary stops at 200 characters; the danger verdict must not.
    it('flags a gate critical from the FULL command, past the summary cut', () => {
      const base = makeDeps();
      const seen: Array<{ toolInputSummary?: string; risk?: 'critical' }> = [];
      const ingestWithGate = new HookIngest({
        ...base.deps,
        gateConfig: () => ({ gatedTools: ['Bash'] }),
        approvals: {
          ...base.deps.approvals,
          noteGateAwaiting: (input) => {
            seen.push(input);
            return 'gate-id';
          },
        },
      });
      const command = `echo ${'a'.repeat(250)} && rm -rf ./build`;
      ingestWithGate.handlePermissionGate(makeSignal({
        kind: 'agent.awaiting_permission',
        ptyId: 'pty-a',
        payload: { tool_name: 'Bash', tool_input: { command } },
      }));
      expect(seen).toHaveLength(1);
      expect(seen[0]!.toolInputSummary).not.toContain('rm -rf');
      expect(seen[0]!.risk).toBe('critical');

      seen.length = 0;
      ingestWithGate.handlePermissionGate(makeSignal({
        kind: 'agent.awaiting_permission',
        ptyId: 'pty-a',
        payload: { tool_name: 'Bash', tool_input: { command: 'ls -la' } },
      }));
      expect(seen[0]!.risk).toBeUndefined();
    });

    it('finds a critical command in nested input: MultiEdit edits[] and an MCP argument tree', () => {
      expect(gateInputIsCritical({ tool_input: { file_path: 'a.sh', edits: [{ old_string: 'x', new_string: 'rm -rf /tmp/y ' }] } })).toBe(true);
      expect(gateInputIsCritical({ tool_input: { args: { steps: [{ run: { sh: 'git push --force origin main' } }] } } })).toBe(true);
      expect(gateInputIsCritical({ tool_input: { edits: [{ old_string: 'a', new_string: 'b' }] } })).toBe(false);
      // Past the walk's bounds the unread rest is not evidence of safety.
      expect(gateInputIsCritical({ tool_input: { content: 'a'.repeat(1_000_001) } })).toBe(true);
    });

    it("reads the PowerShell tool's input as PowerShell, where `rm -r` is Remove-Item -Recurse (#1939)", () => {
      expect(gateInputIsCritical({ tool_name: 'PowerShell', tool_input: { command: 'rm -r .\\src' } })).toBe(true);
      expect(gateInputIsCritical({ tool_name: 'PowerShell', tool_input: { command: 'rm .\\a.txt' } })).toBe(false);
      // In Bash `rm -r` without -f stays unflagged, as before.
      expect(gateInputIsCritical({ tool_name: 'Bash', tool_input: { command: 'rm -r ./src' } })).toBe(false);
    });

    it('marks a gate exact only when the hook named the pane, inexact when routed by cwd', () => {
      const base = makeDeps();
      const seen: Array<{ attribution?: string }> = [];
      const ingestWithGate = new HookIngest({
        ...base.deps,
        gateConfig: () => ({ gatedTools: ['Bash'] }),
        approvals: { ...base.deps.approvals, noteGateAwaiting: (input) => { seen.push(input); return 'gate-id'; } },
      });
      ingestWithGate.handlePermissionGate(makeSignal({ kind: 'agent.awaiting_permission', ptyId: 'pty-a', payload: { tool_name: 'Bash' } }));
      ingestWithGate.handlePermissionGate(makeSignal({ kind: 'agent.awaiting_permission', ptyId: undefined, payload: { tool_name: 'Bash' } }));
      expect(seen.map((g) => g.attribution)).toEqual(['exact', 'inexact']);
    });

    it('passes a bypassPermissions session straight through without opening a gate', () => {
      // The user launched with --dangerously-skip-permissions: re-asking is the
      // exact thing they opted out of, and with no phone attached every gated
      // call would stall until the deadline.
      const { ingestWithGate, gates, emitted } = gatingIngest();
      const result = ingestWithGate.handlePermissionGate(gateSignal('bypassPermissions'));

      expect(result.ok).toBe(true);
      expect(result.gateId).toBeUndefined();
      expect(gates()).toBe(0);
      // Liveness still flows, so the phone header keeps showing the pane busy.
      expect(emitted.at(-1)?.data.hookKind).toBe('agent.tool_started');
    });

    it('opens no gate for a pane in the scheduled-run registry (and still gates others)', () => {
      const base = makeDeps();
      let gatesOpened = 0;
      const ingestWithGate = new HookIngest({
        ...base.deps,
        gateConfig: () => ({ gatedTools: ['Bash'] }),
        isAutomationPane: (id) => id === 'pty-a',
        approvals: {
          ...base.deps.approvals,
          noteGateAwaiting: () => {
            gatesOpened += 1;
            return 'gate-id';
          },
        },
      });
      const result = ingestWithGate.handlePermissionGate(gateSignal());
      expect(result.ok).toBe(true);
      expect(result.gateId).toBeUndefined();
      expect(gatesOpened).toBe(0);
      expect(base.emitted.at(-1)?.data.hookKind).toBe('agent.tool_started');
    });

    it('still gates the same tool when the session prompts (acceptEdits / default / absent)', () => {
      // acceptEdits auto-approves edits but still prompts for Bash, so its gate
      // stays meaningful — only bypassPermissions is a declared opt-out.
      for (const mode of ['acceptEdits', 'default', 'plan', undefined]) {
        const { ingestWithGate, gates } = gatingIngest();
        const result = ingestWithGate.handlePermissionGate(gateSignal(mode));

        expect(result.gateId, `mode=${String(mode)}`).toBe('gate-id');
        expect(gates(), `mode=${String(mode)}`).toBe(1);
      }
    });
  });

  describe('#1397 — the orchestrator brain pane produces no approval record', () => {
    // The brain's TUI is a live daemon session like any other, and every
    // device-facing surface already refuses it. The approvals pipeline did not:
    // a brain record was merely unlikely, because `ClaudePtyBrainAdapter` spawns
    // the brain with `WMUX_HOOKS_TO_MAIN=1` and these hooks are therefore not
    // armed for it. That is a property of one adapter's spawn profile, not a
    // gate — so these drive the hooks AS IF they were armed, which is the case
    // that has to hold.
    function ingestFor(sessions: HookIngestSession[]) {
      const base = makeDeps(sessions);
      const awaitingInput: string[] = [];
      const gates: string[] = [];
      const ingestWithGate = new HookIngest({
        ...base.deps,
        gateConfig: () => ({ gatedTools: ['Bash'] }),
        approvals: {
          ...base.deps.approvals,
          noteHookAwaitingInput: (input) => { awaitingInput.push(input.sessionId); },
          noteGateAwaiting: (input) => { gates.push(input.sessionId); return 'gate-id'; },
        },
      });
      return { ingestWithGate, awaitingInput, gates, emitted: base.emitted };
    }

    // Both marks, because either one alone can be the only one present: the env
    // marker travels with the session record, the id prefix is what a listing
    // without env still carries.
    const brains: Array<[string, HookIngestSession]> = [
      ['env marker', session({ id: 'pty-brain', env: { WMUX_WORKSPACE_ID: 'ws-1', WMUX_BRAIN_PTY: '1' } })],
      ['id prefix', session({ id: 'brain-abc' })],
    ];

    it.each(brains)('opens no permission gate for a brain pane (%s)', (_label, brain) => {
      const { ingestWithGate, gates, emitted } = ingestFor([brain]);

      const result = ingestWithGate.handlePermissionGate(makeSignal({
        kind: 'agent.awaiting_permission',
        ptyId: brain.id,
        payload: { tool_name: 'Bash' },
      }));

      // Refused as NOT GATED, exactly like a bypassPermissions session: the
      // tool is allowed and the agent keeps its own local prompt, which is what
      // happens today. A refusal that returned a gateId would block the brain
      // on a card nobody can answer.
      expect(result.ok).toBe(true);
      expect(result.gateId).toBeUndefined();
      expect(gates).toEqual([]);
      expect(emitted.at(-1)?.data.hookKind).toBe('agent.tool_started');
    });

    it.each(brains)('raises no awaiting_input card for a brain pane (%s)', (_label, brain) => {
      const { ingestWithGate, awaitingInput } = ingestFor([brain]);

      ingestWithGate.handle(makeSignal({ kind: 'agent.awaiting_input', ptyId: brain.id }));

      expect(awaitingInput).toEqual([]);
    });

    it('still records both for a worker pane', () => {
      const worker = session({ id: 'pty-a' });
      const { ingestWithGate, gates, awaitingInput } = ingestFor([worker]);

      const gated = ingestWithGate.handlePermissionGate(makeSignal({
        kind: 'agent.awaiting_permission',
        ptyId: 'pty-a',
        payload: { tool_name: 'Bash' },
      }));
      ingestWithGate.handle(makeSignal({ kind: 'agent.awaiting_input', ptyId: 'pty-a' }));

      expect(gated.gateId).toBe('gate-id');
      expect(gates).toEqual(['pty-a']);
      expect(awaitingInput).toEqual(['pty-a']);
    });
  });

  describe('Claude PermissionRequest is pane status only', () => {
    // The approval card's keystroke map and screen check are built for an
    // AskUserQuestion select. A permission dialog carries no question to show,
    // so a card would let a phone press `1` on a Bash command nobody read.
    function ingestTracking() {
      const base = makeDeps([session({ id: 'pty-a' })]);
      const awaitingInput: string[] = [];
      const ingestWithCards = new HookIngest({
        ...base.deps,
        approvals: {
          ...base.deps.approvals,
          noteHookAwaitingInput: (input) => { awaitingInput.push(input.sessionId); },
        },
      });
      return { ingestWithCards, awaitingInput, emitted: base.emitted };
    }

    it('broadcasts awaiting_input (after its Notification grace) but raises no approval card', () => {
      const { ingestWithCards, awaitingInput, emitted } = ingestTracking();

      ingestWithCards.handle(makeSignal({
        kind: 'agent.awaiting_input',
        ptyId: 'pty-a',
        payload: { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } },
      }));
      vi.advanceTimersByTime(PERMISSION_NOTIFY_GRACE_MS + DEFAULT_ALARM_WINDOW_MS);

      expect(awaitingInput).toEqual([]);
      expect(emitted.at(-1)?.data).toMatchObject({ status: 'awaiting_input', source: 'hook' });
    });

    it('an AskUserQuestion awaiting_input still raises its card', () => {
      const { ingestWithCards, awaitingInput } = ingestTracking();

      ingestWithCards.handle(makeSignal({
        kind: 'agent.awaiting_input',
        ptyId: 'pty-a',
        payload: { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' },
      }));

      expect(awaitingInput).toEqual(['pty-a']);
    });

    const PERMISSION_REQUEST = { hook_event_name: 'PermissionRequest', tool_name: 'Bash' };
    const awaitingEmits = (base: { emitted: Array<{ data: HookAgentEventData }> }) =>
      base.emitted.filter((e) => e.data.status === 'awaiting_input');

    it('an answer before it is raised cancels the held awaiting (no late re-lock)', () => {
      const base = makeDeps([session({ id: 'pty-a' })]);
      const ing = new HookIngest(base.deps);
      ing.handle(makeSignal({ kind: 'agent.awaiting_input', ptyId: 'pty-a', payload: PERMISSION_REQUEST }));
      vi.advanceTimersByTime(300);
      ing.noteAnswered('pty-a', 'claude');
      vi.advanceTimersByTime(PERMISSION_NOTIFY_GRACE_MS + DEFAULT_ALARM_WINDOW_MS * 2);
      expect(awaitingEmits(base)).toEqual([]);
    });

    it('subagent tool activity before it is raised does not cancel it', () => {
      const base = makeDeps([session({ id: 'pty-a' })]);
      const ing = new HookIngest(base.deps);
      ing.handle(makeSignal({ kind: 'agent.awaiting_input', ptyId: 'pty-a', payload: PERMISSION_REQUEST }));
      ing.handle(makeSignal({ kind: 'agent.activity', ptyId: 'pty-a', payload: { tool_name: 'Grep' } }));
      ing.notePaneWorking('pty-a', 'claude');
      vi.advanceTimersByTime(PERMISSION_NOTIFY_GRACE_MS + DEFAULT_ALARM_WINDOW_MS);
      expect(awaitingEmits(base)).toHaveLength(1);
    });

    it('the hook and the detector reporting one dialog produce one awaiting broadcast', () => {
      const base = makeDeps([session({ id: 'pty-a' })]);
      const ing = new HookIngest(base.deps);
      ing.handle(makeSignal({ kind: 'agent.awaiting_input', ptyId: 'pty-a', payload: PERMISSION_REQUEST }));
      vi.advanceTimersByTime(100);
      const arb = ing.arbitrateDetector('pty-a', { agent: 'Claude Code', status: 'awaiting_input', message: 'Approval requested' });
      expect(arb.decision).toBe('pending');
      vi.advanceTimersByTime(PERMISSION_NOTIFY_GRACE_MS + DEFAULT_ALARM_WINDOW_MS * 2);
      // Both may broadcast (the hook's later one is a dedup); one toast.
      const detectorToasts = base.detectorEmitted.filter((e) => e.data.status === 'awaiting_input' && e.data.decision === 'emit');
      const hookToasts = awaitingEmits(base).filter((e) => e.data.decision === 'emit');
      expect(hookToasts.length + detectorToasts.length).toBe(1);
    });

    it('leaves the Codex PermissionRequest card path as it was', () => {
      const { ingestWithCards, awaitingInput } = ingestTracking();

      ingestWithCards.handle(makeSignal({
        kind: 'agent.awaiting_input',
        agent: 'codex',
        ptyId: 'pty-a',
        payload: { hook_event_name: 'PermissionRequest', tool_name: 'Bash' },
      }));

      expect(awaitingInput).toEqual(['pty-a']);
    });
  });
});

const resolveRoute = (...args: Parameters<typeof routeSignal>) => routeSignal(...args).sessionId;

describe('routeSignal', () => {
  const sessions: HookIngestSession[] = [
    session({ id: 'pty-a', cwd: '/repo', env: { WMUX_WORKSPACE_ID: 'ws-1' } }),
    session({ id: 'pty-b', cwd: '/repo/sub', env: { WMUX_WORKSPACE_ID: 'ws-1' } }),
    session({ id: 'pty-c', cwd: '/other', env: { WMUX_WORKSPACE_ID: 'ws-2' } }),
  ];

  it('prefers the exact ptyId — the pane the hook actually fired from', () => {
    expect(resolveRoute(
      makeSignal({ ptyId: 'pty-b', cwd: '/repo', workspaceId: 'ws-1' }),
      sessions,
    )).toBe('pty-b');
  });

  it('refuses a ptyId that claims the wrong workspace', () => {
    // Pane env is writable from inside the pane, so an authenticated hook must
    // not be able to target a sibling pane by id. Refused outright: guessing a
    // pane by cwd/workspace for a signal that named another one misroutes it.
    expect(resolveRoute(
      makeSignal({ ptyId: 'pty-c', cwd: '/repo', workspaceId: 'ws-1' }),
      sessions,
    )).toBeNull();
  });

  it('refuses a ptyId that names no live session — no cwd/workspace fallback', () => {
    expect(resolveRoute(
      makeSignal({ ptyId: 'pty-gone', cwd: '/other' }),
      sessions,
    )).toBeNull();
    expect(resolveRoute(
      makeSignal({ ptyId: 'pty-gone', cwd: '/other', workspaceId: 'ws-2' }),
      sessions,
    )).toBeNull();
  });

  it('resolves a lone pane in the claimed workspace when cwd cannot place it, only with proof', () => {
    const lone = [session({ id: 'pty-c', cwd: '/other', env: { WMUX_WORKSPACE_ID: 'ws-2' }, resumeBinding: { agent: 'claude', sessionId: 'conv-c' } })];
    expect(resolveRoute(
      makeSignal({ cwd: '/tmp/unrelated', workspaceId: 'ws-2', agentSessionId: 'conv-c' }),
      lone,
    )).toBe('pty-c');
    expect(resolveRoute(
      makeSignal({ cwd: '/tmp/unrelated', workspaceId: 'ws-2' }),
      sessions,
    )).toBeNull();
  });

  it('falls through rather than guessing between sibling panes', () => {
    expect(resolveRoute(
      makeSignal({ cwd: '/tmp/unrelated', workspaceId: 'ws-1' }),
      sessions,
    )).toBeNull();
  });

  it('matches cwd exactly before falling back to the longest prefix', () => {
    const picked = (cwd: string) => routeSignal(makeSignal({ cwd, agentSessionId: 'conv-x' }), sessions).drops.map((d) => d.sessionId);
    expect(resolveRoute(makeSignal({ cwd: '/repo/sub' }), sessions)).toBe('pty-b');
    expect(picked('/repo/sub/deep')).toEqual(['pty-b']);
    expect(picked('/repo/other')).toEqual(['pty-a']);
  });

  it('requires a proper directory prefix', () => {
    expect(resolveRoute(makeSignal({ cwd: '/repository' }), sessions)).toBeNull();
  });

  it('collapses `..` so a payload cannot walk past the prefix check', () => {
    // Without normalization this reads as a subdirectory of /repo.
    expect(resolveRoute(makeSignal({ cwd: '/repo/../elsewhere' }), sessions)).toBeNull();
  });

  it('normalizes Windows paths to the same key', () => {
    const win = [session({ id: 'pty-w', cwd: 'D:\\wmux', env: {} })];
    expect(resolveRoute(makeSignal({ cwd: 'd:/wmux' }), win)).toBe('pty-w');
    expect(routeSignal(makeSignal({ cwd: 'd:/wmux/src' }), win).drops).toEqual([{ sessionId: 'pty-w', reason: 'cwd-not-exact' }]);
  });

  it('breaks a cwd tie toward the most recently active pane', () => {
    const tied = [
      session({ id: 'pty-old', cwd: '/repo', env: {}, lastActivity: '2026-01-01T00:00:00.000Z' }),
      session({ id: 'pty-new', cwd: '/repo', env: {}, lastActivity: '2026-02-01T00:00:00.000Z' }),
    ];
    expect(resolveRoute(makeSignal({ cwd: '/repo' }), tied)).toBe('pty-new');
  });

  it('takes an unbound pane on an exact cwd match only, never by prefix', () => {
    const unbound = [session({ id: 'pty-a', cwd: '/repo', env: {} })];
    expect(resolveRoute(makeSignal({ cwd: '/repo', agentSessionId: 'conv-1' }), unbound)).toBe('pty-a');
    expect(resolveRoute(makeSignal({ cwd: '/repo/sub', agentSessionId: 'conv-1' }), unbound)).toBeNull();
  });

  it('does not first-bind a pane whose shell sits at its prompt', () => {
    // A shell-only pane at the session's folder ("Open a wmux pane here", a
    // restored pane): nothing runs there for the hook to come from.
    const unbound = [session({ id: 'pty-a', cwd: '/repo', env: {} })];
    const outside = makeSignal({ cwd: '/repo', agentSessionId: 'conv-1' });
    expect(routeSignal(outside, unbound, { shellAtPromptFor: () => true })).toEqual({
      sessionId: null,
      drops: [{ sessionId: 'pty-a', reason: 'shell-at-prompt' }],
    });
    // The pane runs a command (`tmux attach`, `ssh`): the first bind holds.
    expect(resolveRoute(outside, unbound, { shellAtPromptFor: () => false })).toBe('pty-a');
    // A live agent process outranks the prompt mark.
    expect(resolveRoute(outside, unbound, { shellAtPromptFor: () => true, liveAgentFor: () => 'claude' })).toBe('pty-a');
  });

  it('takes a bound pane for its own conversation, without a pid, even by prefix', () => {
    const bound = [
      session({ id: 'pty-a', cwd: '/repo', env: {}, lastActivity: '2026-02-01T00:00:00.000Z', resumeBinding: { agent: 'claude', sessionId: 'conv-1' } }),
      session({ id: 'pty-b', cwd: '/repo', env: {}, lastActivity: '2026-01-01T00:00:00.000Z', resumeBinding: { agent: 'claude', sessionId: 'conv-2' } }),
    ];
    // The pane bound to this conversation wins even though the other is more recent.
    expect(resolveRoute(makeSignal({ cwd: '/repo', agentSessionId: 'conv-2' }), bound)).toBe('pty-b');
    expect(resolveRoute(makeSignal({ cwd: '/repo/sub', agentSessionId: 'conv-2' }), bound)).toBe('pty-b');
    // Same agent, another conversation, no pid: neither pane.
    expect(resolveRoute(makeSignal({ cwd: '/repo', agentSessionId: 'conv-3' }), bound)).toBeNull();
    expect(resolveRoute(makeSignal({ cwd: '/repo' }), bound)).toBeNull();
  });

  it('reaches an ancestor-folder pane only with id or pid proof', () => {
    const panes = [
      session({ id: 'pty-home', cwd: '/home/me', env: {}, resumeBinding: { agent: 'claude', sessionId: 'conv-9' } }),
      session({ id: 'pty-proj', cwd: '/home/me/proj', env: {}, resumeBinding: { agent: 'claude', sessionId: 'conv-1' } }),
    ];
    // The exact pane refuses another conversation; the ancestor pane is bound to this one.
    expect(resolveRoute(makeSignal({ cwd: '/home/me/proj', agentSessionId: 'conv-9' }), panes)).toBe('pty-home');
    // Its tracked agent process sent the hook.
    const fromPid = { ...makeSignal({ cwd: '/home/me/proj', agentSessionId: 'conv-new' }), agentPid: 4242 };
    expect(resolveRoute(fromPid, panes, { agentPidFor: (id) => (id === 'pty-home' ? 4242 : undefined) })).toBe('pty-home');
    // No proof: neither the refused exact pane nor the unbound ancestor.
    const unboundHome = [{ ...panes[0], resumeBinding: undefined }, panes[1]];
    expect(resolveRoute(makeSignal({ cwd: '/home/me/proj', agentSessionId: 'conv-new' }), unboundHome)).toBeNull();
  });

  it('does not take a WSL hook\'s parent as the agent pid', () => {
    const pane = [session({ id: 'pty-a', cwd: '/repo', env: {}, resumeBinding: { agent: 'claude', sessionId: 'conv-1' } })];
    const wsl = { ...makeSignal({ cwd: '/repo', agentSessionId: 'conv-2', wslAgentProcess: '7 1' }), agentPid: 4242 };
    expect(resolveRoute(wsl, pane, { agentPidFor: () => 4242 })).toBeNull();
  });

  it('follows an agent switch only when the switched-to agent is live in the pane', () => {
    const pane = [session({ id: 'pty-a', cwd: '/repo', env: {}, resumeBinding: { agent: 'claude', sessionId: 'conv-1' } })];
    const codex = makeSignal({ agent: 'codex', cwd: '/repo', agentSessionId: '0a1b2c3d-0000-7000-8000-00000000c0de' });
    expect(resolveRoute(codex, pane, { liveAgentFor: () => 'codex' })).toBe('pty-a');
    expect(resolveRoute(codex, pane, { liveAgentFor: () => 'claude' })).toBeNull();
    // A stale detector marker is not a live process.
    expect(resolveRoute(codex, [{ ...pane[0], lastDetectedAgent: 'codex' }])).toBeNull();
  });
});

describe('shellAtPrompt', () => {
  // Marks as the daemon logs them: each at the ring's byte count when it was read.
  function shell(...steps: Array<string | number>) {
    const log = new PromptEventLog();
    let written = 0;
    for (const step of steps) {
      const event = typeof step === 'string' ? parseOsc133Payload(step, 0, written) : null;
      if (event) log.append(event);
      if (typeof step === 'number') written += step;
    }
    return shellAtPrompt(log, written);
  }

  it('reads a shell at its first prompt with no line read', () => {
    expect(shell('D;0', 'A', 20, 'B')).toBe(true);
    expect(shell('D;0', 'A', 20, 'B', 8)).toBe(true);
  });

  it('reads a shell back at its prompt after a command', () => {
    expect(shell('A', 'B', 'C', 900, 'D;0', 'A', 20, 'B', 300)).toBe(true);
  });

  it('is false while a command runs, and when the marks cannot tell', () => {
    expect(shell('A', 'B', 'C', 900)).toBe(false);
    // No command-start yet, but output after the prompt: a shell without PS0 running a program.
    expect(shell('A', 'B', 4_000)).toBe(false);
    // No marks at all: no shell integration.
    expect(shell(4_000)).toBe(false);
  });
});

describe('sameConversation', () => {
  it('reads the transcript stem and the session_id form on both sides', () => {
    const binding = { sessionId: 'sid-1', transcriptPath: '/home/me/.claude/projects/-repo/stem-1.jsonl' };
    expect(sameConversation({ agentSessionId: 'stem-1', payload: {} }, binding)).toBe(true);
    expect(sameConversation({ agentSessionId: 'other', payload: { session_id: 'sid-1' } }, binding)).toBe(true);
    expect(sameConversation({ agentSessionId: 'other', payload: { transcript_path: 'C:\\Users\\me\\stem-1.jsonl' } }, binding)).toBe(true);
    expect(sameConversation({ agentSessionId: 'other', payload: { session_id: 'sid-2' } }, binding)).toBe(false);
  });
});

describe('HookIngest — a session outside any pane in a bound pane\'s folder', () => {
  const PANE_CONV = '11111111-1111-4111-8111-111111111111';
  const boundPane = session({ id: 'pty-a', cwd: '/repo', env: {}, resumeBinding: { agent: 'claude', sessionId: PANE_CONV } });
  const fromPid = (overrides: Partial<AgentSignal>, agentPid?: number) => ({
    ...makeSignal({ cwd: '/repo', ...overrides }),
    ...(agentPid !== undefined ? { agentPid } : {}),
  });

  it('neither rebinds, lights nor gates the pane while the pane\'s own claude is live', () => {
    // Measured: a Claude started in another terminal in the pane's folder sends
    // SessionStart, UserPromptSubmit and StopFailure with no ptyId; the cwd tier
    // handed all three to the pane, rebinding it and flipping it to running, then error.
    const fixture = makeDeps([boundPane]);
    const logs: string[] = [];
    const ingest = new HookIngest({
      ...fixture.deps,
      agentPidFor: () => 4242,
      liveAgentFor: () => 'claude',
      log: (_level, message) => { logs.push(message); },
    });
    const outside = (kind: AgentSignalKind) => fromPid({ kind, agentSessionId: '22222222-2222-4222-8222-222222222222' }, 5151);
    for (const kind of ['agent.session_start', 'agent.user_prompt_submit', 'agent.stop_failure'] as const) {
      expect(ingest.handle(outside(kind))).toEqual({ ok: false, reason: 'no-workspace-match' });
    }
    // No opinion: the bridge writes no permissionDecision for a refusal.
    expect(ingest.handlePermissionGate(outside('agent.awaiting_permission'))).toEqual({ ok: false, reason: 'foreign-process' });
    expect(fixture.bindings).toHaveLength(0);
    expect(fixture.emitted).toHaveLength(0);
    expect(fixture.nudges).toHaveLength(0);
    expect(ingest.health().refused.gateUnverifiedRoute).toBe(1);
    expect(logs.filter((m) => m.includes('bound-to-another-session'))).toHaveLength(1);
  });

  it('does not reach a home-folder pane by prefix', () => {
    const fixture = makeDeps([session({ id: 'pty-home', cwd: '/home/me', env: {} })]);
    const ingest = new HookIngest(fixture.deps);
    expect(ingest.handle(makeSignal({ kind: 'agent.session_start', cwd: '/home/me/proj', agentSessionId: 'conv-9' })).ok).toBe(false);
    expect(fixture.bindings).toHaveLength(0);
  });

  it('still rebinds when the pane\'s own agent process starts a new session without the pane env', () => {
    // A claude launched in the pane with a scrubbed env (no WMUX_PTY_ID) that
    // runs /clear: a new session id, but the hook comes from the pane's tracked agent.
    const fixture = makeDeps([boundPane]);
    const ingest = new HookIngest({ ...fixture.deps, agentPidFor: () => 4242 });
    const cleared = (agentPid: number) => fromPid({ kind: 'agent.session_start', agentSessionId: '33333333-3333-4333-8333-333333333333' }, agentPid);
    expect(ingest.handle(cleared(5151))).toEqual({ ok: false, reason: 'no-workspace-match' });
    expect(ingest.handle(cleared(4242)).ok).toBe(true);
    expect(fixture.bindings).toEqual([
      expect.objectContaining({ ptyId: 'pty-a', binding: expect.objectContaining({ sessionId: '33333333-3333-4333-8333-333333333333' }) }),
    ]);
  });

  it('accepts the pane\'s own conversation without a pid', () => {
    const fixture = makeDeps([boundPane]);
    const ingest = new HookIngest(fixture.deps);
    expect(ingest.handle(fromPid({ kind: 'agent.user_prompt_submit', agentSessionId: PANE_CONV })).ok).toBe(true);
    expect(fixture.emitted.map((e) => e.sessionId)).toEqual(['pty-a']);
  });
});

describe('HookIngest — a signal whose claimed pane is gone is refused (#1523)', () => {
  // The live bug: a Codex notify carrying the identity of a pane that has since
  // closed. The dead ptyId used to be dropped and routing fell back to the
  // workspace tier, where the ONE live pane left (a Claude pane) took the
  // conversation — overwriting its resume binding.
  const claudePane = session({
    id: 'pty-claude',
    cwd: '/repo',
    env: { WMUX_WORKSPACE_ID: 'ws-1' },
    resumeBinding: { agent: 'claude' },
  });
  const otherWorkspacePane = session({ id: 'pty-other', cwd: '/other', env: { WMUX_WORKSPACE_ID: 'ws-2' } });
  const codexStop = (overrides: Partial<AgentSignal> = {}) => makeSignal({
    kind: 'agent.stop',
    agent: 'codex',
    cwd: '/repo',
    agentSessionId: '0a1b2c3d-0000-7000-8000-00000000c0de',
    ...overrides,
  });

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('dead ptyId + one live Claude pane in the same workspace → refused, nothing lands on the Claude pane', () => {
    const fixture = makeDeps([claudePane, otherWorkspacePane]);
    const ingest = new HookIngest(fixture.deps);
    const res = ingest.handle(codexStop({ ptyId: 'pty-closed', workspaceId: 'ws-1' }));
    vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS + 1);
    expect(res).toEqual({ ok: false, reason: 'no-workspace-match' });
    expect(fixture.bindings).toHaveLength(0);
    expect(fixture.emitted).toHaveLength(0);
    expect(fixture.nudges).toHaveLength(0);
  });

  it('Codex hooks-bridge Stop shape with a dead ptyId → refused, counted, logged once', () => {
    // Exactly what buildCodexHookEnvelope emits for a Stop from an inherited
    // pane env: ptyId + workspaceId + surfaceId, metadata-only payload.
    const fixture = makeDeps([claudePane]);
    const logs: Array<{ level: string; message: string }> = [];
    const ingest = new HookIngest({ ...fixture.deps, log: (level, message) => { logs.push({ level, message }); } });
    const bridgeStop = (ts: number) => codexStop({
      ts,
      ptyId: 'pty-closed',
      workspaceId: 'ws-1',
      surfaceId: 'surface-closed',
      payload: { turn_id: 'turn-1', transcript_path: '/home/u/.codex/sessions/rollout.jsonl' },
    });
    expect(ingest.handle(bridgeStop(1_000))).toEqual({ ok: false, reason: 'no-workspace-match' });
    expect(ingest.handle(bridgeStop(2_000))).toEqual({ ok: false, reason: 'no-workspace-match' });
    vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS + 1);
    expect(fixture.bindings).toHaveLength(0);
    expect(fixture.emitted).toHaveLength(0);
    expect(fixture.nudges).toHaveLength(0);
    expect(ingest.health().refused).toEqual({ claimedPaneNotLive: 2, gateBypassedOnRefusedClaim: 0, gateUnverifiedRoute: 0 });
    const refusals = logs.filter((l) => l.message.includes('claimed-pane-not-live'));
    expect(refusals).toEqual([{ level: 'info', message: expect.stringContaining('pty-closed') }]);
  });

  it('an ordinary no-ptyId miss is not counted as a refused claim', () => {
    const fixture = makeDeps([claudePane]);
    const ingest = new HookIngest(fixture.deps);
    expect(ingest.handle(codexStop({ cwd: '/elsewhere' })).ok).toBe(false);
    expect(ingest.handlePermissionGate(codexStop({ kind: 'agent.awaiting_permission', cwd: '/elsewhere' })).ok)
      .toBe(false);
    expect(ingest.health().refused).toEqual({ claimedPaneNotLive: 0, gateBypassedOnRefusedClaim: 0, gateUnverifiedRoute: 0 });
  });

  it('ptyId of a live pane in ANOTHER workspace → refused', () => {
    const fixture = makeDeps([claudePane, otherWorkspacePane]);
    const ingest = new HookIngest(fixture.deps);
    const res = ingest.handle(codexStop({ ptyId: 'pty-other', workspaceId: 'ws-1' }));
    vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS + 1);
    expect(res).toEqual({ ok: false, reason: 'no-workspace-match' });
    expect(fixture.bindings).toHaveLength(0);
    expect(fixture.emitted).toHaveLength(0);
  });

  it('a refused permission gate fails open without touching the Claude pane, and leaves a trace', () => {
    const fixture = makeDeps([claudePane]);
    const logs: string[] = [];
    const ingest = new HookIngest({ ...fixture.deps, log: (_level, message) => { logs.push(message); } });
    const gate = () => ingest.handlePermissionGate(codexStop({
      kind: 'agent.awaiting_permission',
      ptyId: 'pty-closed',
      workspaceId: 'ws-1',
      payload: { tool_name: 'Bash' },
    }));
    expect(gate()).toEqual({ ok: false, reason: 'no-workspace-match' });
    expect(gate()).toEqual({ ok: false, reason: 'no-workspace-match' });
    expect(fixture.emitted).toHaveLength(0);
    expect(ingest.health().refused).toEqual({ claimedPaneNotLive: 0, gateBypassedOnRefusedClaim: 2, gateUnverifiedRoute: 0 });
    const traces = logs.filter((m) => m.includes('ungated'));
    expect(traces).toHaveLength(1);
    expect(traces[0]).toContain('Bash');
    expect(traces[0]).toContain('pty-closed');
  });

  it('exact live ptyId → routed as before', () => {
    const fixture = makeDeps([claudePane, otherWorkspacePane]);
    const ingest = new HookIngest(fixture.deps);
    const res = ingest.handle(codexStop({ ptyId: 'pty-other', workspaceId: 'ws-2', cwd: '/other' }));
    expect(res.ok).toBe(true);
    expect(fixture.bindings).toEqual([
      expect.objectContaining({ ptyId: 'pty-other', binding: expect.objectContaining({ agent: 'codex', sessionId: '0a1b2c3d-0000-7000-8000-00000000c0de' }) }),
    ]);
  });

  it('no ptyId → an unbound pane still takes a workspace or folder route on an exact cwd', () => {
    const fixture = makeDeps([session({ id: 'pty-a', cwd: '/repo' }), otherWorkspacePane]);
    const ingest = new HookIngest(fixture.deps);
    expect(ingest.handle(codexStop({ workspaceId: 'ws-1', cwd: '/repo' })).ok).toBe(true);
    expect(ingest.handle(codexStop({ cwd: '/other' })).ok).toBe(true);
    expect(ingest.handle(codexStop({ cwd: '/other/sub' })).ok).toBe(false);
    expect(fixture.bindings.map((b) => b.ptyId)).toEqual(['pty-a', 'pty-other']);
  });

  it('a guessed route never overwrites another agent’s resume binding', () => {
    const fixture = makeDeps([claudePane]);
    const ingest = new HookIngest(fixture.deps);
    // No ptyId: routed by workspace to the lone pane, but that pane is bound to
    // claude — a codex binding from a guess must not replace it.
    expect(ingest.handle(codexStop({ workspaceId: 'ws-1' })).ok).toBe(true);
    expect(fixture.bindings).toHaveLength(0);
  });

  it('a guessed route may rebind when the tracker sees the new agent live in the pane', () => {
    // The pane went claude → codex and the sender carries no ptyId: the old
    // binding is the stale one, so the new session must be captured.
    const fixture = makeDeps([claudePane]);
    const ingest = new HookIngest({ ...fixture.deps, liveAgentFor: () => 'codex' });
    expect(ingest.handle(codexStop({ workspaceId: 'ws-1' })).ok).toBe(true);
    expect(fixture.bindings).toEqual([
      expect.objectContaining({ ptyId: 'pty-claude', binding: expect.objectContaining({ agent: 'codex' }) }),
    ]);
  });

  it('a guessed route still cannot clobber when the pane is still running the bound agent', () => {
    const stillClaude = { ...claudePane, lastDetectedAgent: 'claude' };
    const fixture = makeDeps([stillClaude]);
    const ingest = new HookIngest(fixture.deps);
    expect(ingest.handle(codexStop({ workspaceId: 'ws-1' })).ok).toBe(true);
    expect(fixture.bindings).toHaveLength(0);
  });

  it('an exact-ptyId signal may rebind the pane to a different agent', () => {
    const fixture = makeDeps([claudePane]);
    const ingest = new HookIngest(fixture.deps);
    expect(ingest.handle(codexStop({ ptyId: 'pty-claude', workspaceId: 'ws-1' })).ok).toBe(true);
    expect(fixture.bindings).toEqual([
      expect.objectContaining({ ptyId: 'pty-claude', binding: expect.objectContaining({ agent: 'codex' }) }),
    ]);
  });
});

describe('HookIngest — #1463 /clear queued behind a turn', () => {
  it('a SessionStart inside the verdict window swallows the held Stop (why main must close the turn)', () => {
    vi.useFakeTimers();
    const f = makeDeps();
    const i = new HookIngest(f.deps);
    i.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.user_prompt_submit' }));
    i.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.activity', payload: { tool_name: 'Bash' } }));
    i.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.stop' }));
    f.advance(60);
    i.handle(makeSignal({ ptyId: 'pty-a', kind: 'agent.session_start', payload: { source: 'clear' } }));
    vi.advanceTimersByTime(DEFAULT_ALARM_WINDOW_MS * 2);
    expect(f.emitted.map((e) => e.data.hookKind)).not.toContain('agent.stop');
    expect(f.emitted.at(-1)?.data).toMatchObject({ hookKind: 'agent.session_start' });
    vi.useRealTimers();
  });
});
