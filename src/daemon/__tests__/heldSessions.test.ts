import { describe, it, expect } from 'vitest';
import { applyLayoutHold, HOLD_RESTAMP_MS, stampHeld, storeCapSkipped, suspendedClockMs } from '../heldSessions';
import type { DaemonSession } from '../types';

function suspended(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    id: 'sess-held',
    state: 'suspended',
    createdAt: '2026-10-01T00:00:00.000Z',
    lastActivity: '2026-10-01T00:00:00.000Z',
    pid: 0,
    cmd: 'bash',
    cwd: '/tmp',
    env: {},
    cols: 80,
    rows: 24,
    deadTtlHours: 24,
    ...overrides,
  };
}

// #2398 — a hold renews a suspended record against the suspended TTL.
describe('held suspended sessions', () => {
  const now = Date.parse('2026-10-20T12:00:00.000Z');

  it('stamps a suspended record, and asks for a save', () => {
    const record = suspended();
    expect(stampHeld(record, now)).toBe(true);
    expect(record.heldAt).toBe(new Date(now).toISOString());
  });

  it('renews at most once per HOLD_RESTAMP_MS, so a boot of held panes writes once', () => {
    const record = suspended();
    stampHeld(record, now);
    expect(stampHeld(record, now + HOLD_RESTAMP_MS - 1)).toBe(false);
    expect(record.heldAt).toBe(new Date(now).toISOString());
    expect(stampHeld(record, now + HOLD_RESTAMP_MS)).toBe(true);
    expect(record.heldAt).toBe(new Date(now + HOLD_RESTAMP_MS).toISOString());
  });

  it('never stamps a missing or non-suspended record', () => {
    expect(stampHeld(undefined, now)).toBe(false);
    const live = suspended({ state: 'detached' });
    expect(stampHeld(live, now)).toBe(false);
    expect(live.heldAt).toBeUndefined();
  });

  it('measures the suspended TTL from the later of the last activity and the last hold', () => {
    const activity = Date.parse('2026-10-01T00:00:00.000Z');
    expect(suspendedClockMs(suspended())).toBe(activity);
    expect(suspendedClockMs(suspended({ heldAt: new Date(now).toISOString() }))).toBe(now);
    expect(suspendedClockMs(suspended({ heldAt: '2026-09-01T00:00:00.000Z' }))).toBe(activity);
    expect(suspendedClockMs(suspended({ heldAt: 'garbage' }))).toBe(activity);
  });
});

describe('applyLayoutHold', () => {
  const now = Date.parse('2026-10-01T00:00:00.000Z');
  const running = (id: string, extra: Partial<DaemonSession> = {}): DaemonSession => ({ ...suspended(extra), id, state: extra.state ?? 'detached' });

  it('marks the running sessions the layout holds and clears the others', () => {
    const shown = running('shown', { state: 'attached' });
    const stashed = running('stashed');
    const orphan = running('orphan', { heldAt: '2026-09-30T00:00:00.000Z' });
    expect(applyLayoutHold([shown, stashed, orphan], new Set(['shown', 'stashed', 'unknown']), now)).toBe(true);
    expect([shown.heldAt, stashed.heldAt]).toEqual([new Date(now).toISOString(), new Date(now).toISOString()]);
    expect(orphan).not.toHaveProperty('heldAt');
  });

  it('can stamp listed sessions while preserving holds for unlisted ones', () => {
    const shown = running('shown', { state: 'attached' });
    const previouslyHeld = running('held', { heldAt: '2026-09-30T00:00:00.000Z' });
    expect(applyLayoutHold([shown, previouslyHeld], new Set(['shown']), now, { preserveUnlisted: true })).toBe(true);
    expect(shown.heldAt).toBe(new Date(now).toISOString());
    expect(previouslyHeld.heldAt).toBe('2026-09-30T00:00:00.000Z');
  });

  it('leaves suspended and ended records alone, and changes nothing for a fresh mark', () => {
    const heldAt = new Date(now - HOLD_RESTAMP_MS + 1).toISOString();
    const records = [suspended({ heldAt }), running('ended', { state: 'dead' }), running('fresh', { heldAt })];
    const before = structuredClone(records);
    expect(applyLayoutHold(records, new Set(['fresh', 'ended']), now)).toBe(false);
    expect(records).toEqual(before);
  });
});

describe('a session the recovery cap skipped', () => {
  const now = Date.parse('2026-10-20T12:00:00.000Z');

  it.each(['attached', 'detached'] as const)('one a crash left %s is stored, and its TTL starts now', (state) => {
    const record = suspended({ state });
    expect(storeCapSkipped(record, now)).toBe(true);
    expect(record.state).toBe('suspended');
    expect(suspendedClockMs(record)).toBe(now);
  });

  it('one stored already keeps its clock', () => {
    const record = suspended();
    expect(storeCapSkipped(record, now)).toBe(false);
    expect(record.heldAt).toBeUndefined();
  });
});
