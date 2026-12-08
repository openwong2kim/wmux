import { describe, expect, it, vi } from 'vitest';
import type { MemoryPressureLevel } from '../../../shared/daemon/daemonProgress';
import { CRITICAL_INTERVAL_MS, PaneTreeHealth, PRESSURE_INTERVAL_MS, WARNING_INTERVAL_MS, type PaneTreeHealthDeps } from '../paneTreeHealth';

function harness(levels: MemoryPressureLevel[]) {
  let i = 0;
  let now = 1_000;
  const broadcast = vi.fn();
  const readTable = vi.fn(async () => ({
    rows: [{ pid: 10, ppid: 1, tty: 't', uid: 501 }, { pid: 11, ppid: 10, tty: 't', uid: 501 }],
    metric: 'footprint' as const,
    memoryOf: () => 1024,
  }));
  const deps: PaneTreeHealthDeps = {
    pressure: async () => levels[Math.min(i++, levels.length - 1)],
    roots: () => [{ sessionId: 's', pid: 10, startKernel: 'b:1' }],
    readTable,
    startOf: (pid) => `b:${pid - 9}`,
    selfPid: 999,
    ownUid: 501,
    broadcast,
    now: () => now,
  };
  return { health: new PaneTreeHealth(deps), broadcast, readTable, advance: (ms: number) => { now += ms; } };
}

describe('PaneTreeHealth', () => {
  it('reads no table and broadcasts nothing while pressure is normal', async () => {
    const { health, broadcast, readTable } = harness(['normal']);
    expect(await health.tick()).toBe(PRESSURE_INTERVAL_MS);
    expect(readTable).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('reads the trees at warning and critical, faster at critical, then broadcasts the first normal sample once', async () => {
    const { health, broadcast, readTable } = harness(['warning', 'critical', 'normal', 'normal']);
    expect(await health.tick()).toBe(WARNING_INTERVAL_MS);
    expect(await health.tick()).toBe(CRITICAL_INTERVAL_MS);
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({
      pressure: 'critical', metric: 'footprint',
      panes: [{ sessionId: 's', bytes: 2048, count: 2, detached: 0, unread: 0 }],
    }));
    expect(await health.tick()).toBe(PRESSURE_INTERVAL_MS);
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ pressure: 'normal', panes: [] }));
    await health.tick();
    expect(broadcast).toHaveBeenCalledTimes(3);
    expect(readTable).toHaveBeenCalledTimes(2);
  });

  it('keeps the last panes when the table cannot be read', async () => {
    const { health, readTable, advance } = harness(['critical']);
    await health.tick();
    const readAt = health.latest().panesReadAt;
    expect(readAt).toBe(health.latest().sampledAt);
    advance(5_000);
    readTable.mockResolvedValueOnce(null as never);
    await health.tick();
    expect(health.latest().panes).toHaveLength(1);
    // Kept panes say when they were read, not when the failed sample ran.
    expect(health.latest().panesReadAt).toBe(readAt);
    expect(health.latest().sampledAt).toBeGreaterThan(readAt ?? Infinity);
  });

  it('answers an on-demand read whatever the pressure, reusing a fresh sample', async () => {
    const { health, readTable, advance } = harness(['normal']);
    const first = await health.sampleNow();
    expect(first.panes).toHaveLength(1);
    expect(first).not.toHaveProperty('treesReadAt');
    advance(500);
    expect(await health.sampleNow()).toEqual(first);
    advance(5_000);
    await health.sampleNow();
    expect(readTable).toHaveBeenCalledTimes(2);
  });

  it('reads the trees on demand right after a normal tick, which read none', async () => {
    const { health, readTable } = harness(['normal']);
    await health.tick();
    expect((await health.sampleNow()).panes).toHaveLength(1);
    expect(readTable).toHaveBeenCalledTimes(1);
    expect(health.latest().panes).toEqual([]);
  });

  it('still broadcasts the eased sample after an on-demand read at normal', async () => {
    const { health, broadcast } = harness(['critical', 'normal', 'normal']);
    await health.tick();
    await health.sampleNow(); // reuses the fresh critical sample
    await health.tick();
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ pressure: 'normal', panes: [] }));
    expect(broadcast.mock.calls.every(([s]) => !('treesReadAt' in s))).toBe(true);
  });

  it('sends the eased sample after an unknown one in between', async () => {
    const { health, broadcast } = harness(['critical', 'unknown', 'normal', 'normal']);
    await health.tick();
    await health.tick();
    await health.tick();
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ pressure: 'normal', panes: [] }));
    await health.tick();
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it('falls back to the last tick\'s trees when an on-demand read cannot read the table', async () => {
    const { health, readTable, advance } = harness(['critical', 'critical']);
    await health.tick();
    advance(10_000);
    readTable.mockResolvedValueOnce(null as never);
    expect((await health.sampleNow()).panes).toHaveLength(1);
  });

  it('reads an unknown pressure as not raised', async () => {
    const { health, readTable } = harness(['unknown']);
    await health.tick();
    expect(readTable).not.toHaveBeenCalled();
  });
});
