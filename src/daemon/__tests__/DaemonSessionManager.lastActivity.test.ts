// lastActivity is stamped as a number on every output pump; readers still see
// the ISO string they always did (session list spread, JSON, the state file).
import { describe, expect, it, vi, afterEach } from 'vitest';
import { trackLastActivity } from '../DaemonSessionManager';
import type { DaemonSession } from '../types';

afterEach(() => { vi.useRealTimers(); });

describe('trackLastActivity', () => {
  it('formats the stamp as the ISO string readers parse, in spreads, JSON and persistence', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00.000Z') });
    const meta = { id: 's', lastActivity: '2026-11-30T00:00:00.000Z' } as DaemonSession;
    const mark = trackLastActivity(meta);
    expect(meta.lastActivity).toBe('2026-11-30T00:00:00.000Z');
    vi.advanceTimersByTime(1500);
    mark();
    expect(meta.lastActivity).toBe('2026-12-01T00:00:01.500Z');
    expect({ ...meta }.lastActivity).toBe('2026-12-01T00:00:01.500Z');
    const persisted = JSON.parse(JSON.stringify({ sessions: [meta] })) as { sessions: DaemonSession[] };
    expect(persisted.sessions[0].lastActivity).toBe('2026-12-01T00:00:01.500Z');
    expect(Object.keys(meta)).toContain('lastActivity');
  });

  it('a string assigned later wins until the next stamp', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T00:00:00.000Z') });
    const meta = { id: 's', lastActivity: '2026-11-30T00:00:00.000Z' } as DaemonSession;
    const mark = trackLastActivity(meta);
    meta.lastActivity = '2026-01-01T00:00:00.000Z';
    expect(meta.lastActivity).toBe('2026-01-01T00:00:00.000Z');
    mark();
    expect(meta.lastActivity).toBe('2026-12-01T00:00:00.000Z');
  });
});
