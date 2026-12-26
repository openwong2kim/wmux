import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonEvent } from '../../../shared/rpc';
import type { SessionPromptScheduleResult } from '../../../shared/sessionPromptSchedule';
import { USAGE_LIMIT_RESUME_GRACE_MS, USAGE_LIMIT_UNKNOWN_HOLD_MS } from '../../../shared/usageLimit';
import { AgentProcessTracker } from '../../AgentProcessTracker';
import { USAGE_LIMIT_MAX_BUSY_RETRIES, UsageLimitRegistry, type UsageLimitAgentIdentity } from '../UsageLimitRegistry';

const NOW = Date.UTC(2026, 9, 3, 10, 0);
const LIMIT_TEXT = "You've hit your limit · resets 11:30pm (Asia/Seoul)"; // 14:30Z today
const RESET = Date.UTC(2026, 9, 3, 14, 30);
const PAST_RESET = RESET - NOW + USAGE_LIMIT_RESUME_GRACE_MS;

function setup(result: SessionPromptScheduleResult = 'sent', agent: UsageLimitAgentIdentity | null = { slug: 'claude', incarnationId: 'inc-1' }) {
  let now = NOW;
  let identity = agent;
  const events: DaemonEvent[] = [];
  const deliverContinue = vi.fn(async (_id: string, _expected: UsageLimitAgentIdentity, _stillWanted: () => boolean, _armed: boolean) => result);
  const registry = new UsageLimitRegistry({
    broadcast: (e) => events.push(e),
    identify: () => identity,
    deliverContinue,
    now: () => now,
    setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => undefined,
  });
  return {
    registry, events, deliverContinue,
    advance: (ms: number) => { now += ms; },
    swapAgent: (next: UsageLimitAgentIdentity | null) => { identity = next; },
  };
}

const limitHit = { kind: 'agent.stop_failure', payload: { error: 'rate_limit', last_assistant_message: LIMIT_TEXT } };

describe('UsageLimitRegistry', () => {
  it('holds a pane from a usage-limit StopFailure until the reset, and ignores a plain 429', () => {
    const { registry, events, advance } = setup();
    registry.noteHookSignal('p1', { kind: 'agent.stop_failure', payload: { error: 'rate_limit', last_assistant_message: 'API Error: 429' } });
    expect(registry.holds('p1')).toBe(false);

    registry.noteHookSignal('p1', limitHit);
    expect(registry.get('p1')).toMatchObject({ provider: 'claude', source: 'hook', resetsAt: RESET });
    expect(registry.holds('p1')).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'usage.limit.changed', sessionId: 'p1' });

    advance(PAST_RESET);
    expect(registry.holds('p1')).toBe(false);
  });

  it('goes on in the next daemon with a pane that runs on, and waits there until its agent was seen', async () => {
    const first = setup();
    first.registry.noteHookSignal('p1', limitHit);
    await first.registry.update('p1', { autoResume: true });
    const saved = JSON.parse(JSON.stringify(first.registry.saved('p1')));
    expect(first.registry.saved('p2')).toBeUndefined();

    const next = setup('sent', null);
    next.registry.takeOver('p1', saved);
    expect(next.registry.holds('p1')).toBe(true);
    expect(next.events.at(-1)).toMatchObject({ type: 'usage.limit.changed', data: { limit: { autoResume: true, resetsAt: RESET } } });
    next.advance(PAST_RESET);
    await next.registry.tick();
    expect(next.deliverContinue).not.toHaveBeenCalled();
    next.swapAgent({ slug: 'claude', incarnationId: 'inc-1' });
    await next.registry.tick();
    expect(next.deliverContinue).toHaveBeenCalledWith('p1', { slug: 'claude', incarnationId: 'inc-1' }, expect.any(Function), true);
    expect(next.registry.get('p1')).toBeUndefined();
  });

  // An agent at its limit prints nothing and sends no hook, so nothing but `look` ever arms the tracker for it.
  it('finds a silent agent in the next daemon through the process tracker, also when its first look came too early', async () => {
    const first = setup();
    first.registry.noteHookSignal('p1', limitHit);
    await first.registry.update('p1', { autoResume: true });
    const saved = first.registry.saved('p1')!;

    const shell = { pid: 100, ppid: 1, name: 'pwsh.exe' };
    const claude = { pid: 200, ppid: 100, name: 'claude.exe', cmdline: 'claude' };
    let table = [shell];
    const tracker = new AgentProcessTracker({ watch: () => undefined, unwatch: () => undefined }, async () => table, undefined, undefined, undefined, 'win32');
    let now = NOW + PAST_RESET;
    const deliverContinue = vi.fn(async (): Promise<SessionPromptScheduleResult> => 'sent');
    const registry = new UsageLimitRegistry({
      broadcast: () => undefined,
      identify: (id) => {
        const agent = tracker.identityFor(id);
        return agent?.alive && agent.slug ? { slug: agent.slug, incarnationId: 'inc-1' } : null;
      },
      look: (id) => tracker.armIfAgent(id, shell.pid),
      deliverContinue,
      now: () => now,
      setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => undefined,
    });
    registry.takeOver('p1', saved);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const tick = async (): Promise<void> => {
        await registry.tick();
        await new Promise((resolve) => { setImmediate(resolve); });
        now += 30_000;
      };
      await tick(); // The process table does not show it yet.
      expect(registry.get('p1')?.autoResume).toBe(true);
      table = [shell, claude];
      await tick(); // Looks again: found.
      expect(deliverContinue).not.toHaveBeenCalled();
      await tick();
      expect(deliverContinue).toHaveBeenCalledWith('p1', { slug: 'claude', incarnationId: 'inc-1' }, expect.any(Function), true);
      expect(registry.get('p1')).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  it('a person\'s Continue on such a pane looks for the agent too, and keeps the hold until it was found', async () => {
    const first = setup();
    first.registry.noteHookSignal('p1', limitHit);
    const next = setup('sent', null);
    next.registry.takeOver('p1', first.registry.saved('p1')!);
    await next.registry.update('p1', { resumeNow: true });
    expect(next.deliverContinue).not.toHaveBeenCalled();
    expect(next.registry.holds('p1')).toBe(true);
    next.swapAgent({ slug: 'claude', incarnationId: 'inc-1' });
    await next.registry.update('p1', { resumeNow: true });
    expect(next.deliverContinue).toHaveBeenCalledTimes(1);
  });

  it('holds a session from the usage-limit error its own transcript shows (no hook), with the same reset', () => {
    const { registry, advance } = setup();
    registry.noteTranscriptLimit('p1', LIMIT_TEXT);
    expect(registry.get('p1')).toMatchObject({ provider: 'claude', source: 'hook', resetsAt: RESET });
    expect(registry.holds('p1')).toBe(true);
    // The same error read again is the same hold.
    registry.noteTranscriptLimit('p1', LIMIT_TEXT);
    expect(registry.get('p1')?.detectedAt).toBe(NOW);
    advance(PAST_RESET);
    expect(registry.holds('p1')).toBe(false);
  });

  it('never sends a continue unless armed, and sends exactly one to the agent seen at the limit', async () => {
    const { registry, deliverContinue, advance, swapAgent } = setup('sent');
    registry.noteHookSignal('p1', limitHit);
    swapAgent({ slug: 'claude', incarnationId: 'inc-2' }); // relaunched later
    advance(PAST_RESET);
    await registry.tick();
    expect(deliverContinue).not.toHaveBeenCalled();

    await registry.update('p1', { autoResume: true });
    await Promise.all([registry.tick(), registry.tick()]);
    await registry.tick();
    expect(deliverContinue).toHaveBeenCalledTimes(1);
    // The expectation is the detection-time agent, so the proof refuses the relaunch.
    expect(deliverContinue.mock.calls[0][1]).toEqual({ slug: 'claude', incarnationId: 'inc-1' });
    expect(registry.get('p1')).toBeUndefined();
  });

  it('ignores a limit that names a different agent than the pane runs', () => {
    const { registry } = setup('sent', { slug: 'codex', incarnationId: 'inc-1' });
    registry.noteHookSignal('p1', limitHit);
    expect(registry.get('p1')).toBeUndefined();
  });

  it('withdraws an in-flight continue the operator dismissed', async () => {
    const { registry, deliverContinue, advance } = setup('sent');
    let wantedAtSend: boolean | null = null;
    deliverContinue.mockImplementationOnce(async (_id, _e, stillWanted) => {
      await registry.update('p1', { dismiss: true });
      wantedAtSend = stillWanted();
      return 'error';
    });
    registry.noteHookSignal('p1', limitHit);
    await registry.update('p1', { autoResume: true });
    advance(PAST_RESET);
    await registry.tick();
    expect(wantedAtSend).toBe(false);
    expect(registry.get('p1')).toBeUndefined();
  });

  it('retries a busy pane up to a cap, disarms on error, and clears on the next submit', async () => {
    const { registry, deliverContinue, advance } = setup('busy');
    registry.noteHookSignal('p1', limitHit);
    await registry.update('p1', { autoResume: true });
    advance(PAST_RESET);
    for (let i = 0; i < USAGE_LIMIT_MAX_BUSY_RETRIES - 1; i++) await registry.tick();
    expect(registry.get('p1')?.autoResume).toBe(true);
    await registry.tick();
    expect(registry.get('p1')?.autoResume).toBe(false);

    await registry.update('p1', { autoResume: true });
    deliverContinue.mockResolvedValueOnce('error');
    await registry.tick();
    expect(registry.get('p1')?.autoResume).toBe(false);

    registry.noteSubmitted('p1');
    expect(registry.get('p1')).toBeUndefined();
  });

  it('waits at a folder-trust prompt on the normal tick, spending no busy retry and never disarming', async () => {
    const { registry, deliverContinue, advance } = setup('folder_trust');
    registry.noteHookSignal('p1', limitHit);
    await registry.update('p1', { autoResume: true });
    advance(PAST_RESET);
    for (let i = 0; i < USAGE_LIMIT_MAX_BUSY_RETRIES * 2; i++) await registry.tick();
    expect(registry.get('p1')?.autoResume).toBe(true);
    expect(deliverContinue).toHaveBeenCalledTimes(USAGE_LIMIT_MAX_BUSY_RETRIES * 2);
    // The automatic continue is automated; a person's Continue is not.
    expect(deliverContinue.mock.calls[0][3]).toBe(true);
    await registry.update('p1', { resumeNow: true });
    expect(deliverContinue.mock.calls.at(-1)?.[3]).toBe(false);
    // The cap is still there for a pane that is genuinely busy.
    deliverContinue.mockResolvedValue('busy');
    for (let i = 0; i < USAGE_LIMIT_MAX_BUSY_RETRIES; i++) await registry.tick();
    expect(registry.get('p1')?.autoResume).toBe(false);
  });

  it('does not move a known reset when the same screen row is redrawn, nor re-hold a dismissed one', async () => {
    const { registry, advance } = setup('sent', { slug: 'codex', incarnationId: 'inc-1' });
    const row = "■ You've hit your usage limit. Try again in 2 hours.";
    registry.noteScreenLimit('c1', 'codex', { resetsAt: NOW + 7_200_000, message: row });
    advance(600_000);
    registry.noteScreenLimit('c1', 'codex', { resetsAt: NOW + 600_000 + 7_200_000, message: row });
    expect(registry.get('c1')?.resetsAt).toBe(NOW + 7_200_000);

    await registry.update('c1', { dismiss: true });
    registry.noteScreenLimit('c1', 'codex', { resetsAt: NOW + 9_000_000, message: row });
    expect(registry.get('c1')).toBeUndefined();

    // After a submit the agent's fresh report is honoured, same words or not.
    registry.noteSubmitted('c1');
    registry.noteScreenLimit('c1', 'codex', { resetsAt: NOW + 9_000_000, message: row });
    expect(registry.holds('c1')).toBe(true);
  });

  it.each([
    ['gemini', 'Usage limit reached for gemini-2.5-pro.'],
    ['agy', 'You have exhausted your quota on this model.'],
  ] as const)('holds a %s pane from its screen row, fills the reset from the next row, and lifts on dismiss or at the reset', async (provider, row) => {
    const { registry, advance } = setup('sent', { slug: provider, incarnationId: 'inc-1' });
    // A head row with no reset, then the row under it that names one.
    registry.noteScreenLimit('g1', provider, { message: row });
    registry.noteScreenLimit('g1', provider, { resetsAt: NOW + 3_600_000, message: row });
    expect(registry.get('g1')).toMatchObject({ provider, source: 'screen', resetsAt: NOW + 3_600_000 });
    expect(registry.holds('g1')).toBe(true);
    // The dialog redrawn after a dismiss is not a new limit.
    await registry.update('g1', { dismiss: true });
    registry.noteScreenLimit('g1', provider, { message: row });
    expect(registry.get('g1')).toBeUndefined();

    registry.noteSubmitted('g1');
    registry.noteScreenLimit('g1', provider, { resetsAt: NOW + 3_600_000, message: row });
    expect(registry.holds('g1')).toBe(true);
    advance(3_600_000 + USAGE_LIMIT_RESUME_GRACE_MS);
    expect(registry.holds('g1')).toBe(false);
    // A row of the other provider on this pane is not its limit.
    const other = setup('sent', { slug: provider, incarnationId: 'inc-1' });
    other.registry.noteScreenLimit('g2', provider === 'gemini' ? 'agy' : 'gemini', { message: row });
    expect(other.registry.get('g2')).toBeUndefined();
  });

  it('holds again with a fresh sighting once a capped hold expired', () => {
    const { registry, advance } = setup('sent', { slug: 'codex', incarnationId: 'inc-1' });
    registry.noteScreenLimit('c1', 'codex', { message: 'a' });
    advance(USAGE_LIMIT_UNKNOWN_HOLD_MS + 1);
    expect(registry.holds('c1')).toBe(false);
    registry.noteScreenLimit('c1', 'codex', { message: 'b' });
    expect(registry.holds('c1')).toBe(true);
    expect(registry.get('c1')?.detectedAt).toBe(NOW + USAGE_LIMIT_UNKNOWN_HOLD_MS + 1);
  });

  it('forgets a long-ended hold that can never resume, even when armed', async () => {
    const { registry, advance } = setup('sent', { slug: 'codex', incarnationId: 'inc-1' });
    registry.noteScreenLimit('c1', 'codex', {});
    await registry.update('c1', { autoResume: true });
    advance(30 * 60 * 60 * 1000);
    await registry.tick();
    expect(registry.get('c1')).toBeUndefined();
  });

  it('keeps the hold through output while held, and lets main fill an unknown reset', async () => {
    const { registry } = setup('sent', { slug: 'codex', incarnationId: 'inc-1' });
    registry.noteScreenLimit('c1', 'codex', { message: "You've hit your usage limit." });
    registry.noteActive('c1');
    expect(registry.holds('c1')).toBe(true);
    expect(registry.get('c1')?.resetsAt).toBeUndefined();
    await registry.update('c1', { resetsAt: RESET });
    await registry.update('c1', { resetsAt: RESET + 1 });
    expect(registry.get('c1')?.resetsAt).toBe(RESET);
  });
});

describe("the daemon's screen-limit wiring", () => {
  // A screen row holds a pane only while the agent it belongs to (Codex, Gemini
  // CLI, agy) is the pane's verified agent: index.ts is read as text.
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'index.ts'), 'utf8');

  it('takes each provider row only on a pane verified as that agent', () => {
    const handler = src.slice(src.indexOf("sessionManager.on('session:usageLimit'"), src.indexOf("sessionManager.on('session:inputSubmitted'"));
    expect(handler).toContain('provider: ScreenUsageLimitProvider');
    expect(handler).toContain('agentDisplayToSlug(state.agentName) !== payload.event.provider || !state.agentVerified) return;');
  });
});
