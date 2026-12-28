// A usage-limit hold taken over from the last daemon, with the real process
// tracker: the rest of the registry is in UsageLimitRegistry.test.ts.
import { describe, expect, it, vi } from 'vitest';
import type { SessionPromptScheduleResult } from '../../../shared/sessionPromptSchedule';
import { USAGE_LIMIT_RESUME_GRACE_MS } from '../../../shared/usageLimit';
import { AgentProcessTracker } from '../../AgentProcessTracker';
import type { SavedUsageLimit } from '../../types';
import { UsageLimitRegistry } from '../UsageLimitRegistry';

const RESET = Date.UTC(2026, 9, 3, 14, 30);

describe('UsageLimitRegistry with the process tracker', () => {
  // An agent at its limit prints nothing and sends no hook, so nothing but `look` ever arms the tracker for it.
  it('finds a silent agent in the next daemon through the process tracker, also when its first look came too early', async () => {
    const saved: SavedUsageLimit = {
      limit: { ptyId: 'p1', provider: 'claude', detectedAt: RESET - 60_000, source: 'hook', resetsAt: RESET, autoResume: true },
      identity: { slug: 'claude', incarnationId: 'inc-1' },
    };

    const shell = { pid: 100, ppid: 1, name: 'pwsh.exe' };
    const claude = { pid: 200, ppid: 100, name: 'claude.exe', cmdline: 'claude' };
    let table = [shell];
    const tracker = new AgentProcessTracker({ watch: () => undefined, unwatch: () => undefined }, async () => table, undefined, undefined, undefined, 'win32');
    let now = RESET + USAGE_LIMIT_RESUME_GRACE_MS;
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
});
