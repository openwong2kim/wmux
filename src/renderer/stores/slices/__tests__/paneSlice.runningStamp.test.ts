import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { createPaneSlice, RUNNING_STAMP_RESOLUTION_MS, type PaneSlice } from '../paneSlice';
import { createWorkspace, type Workspace } from '../../../../shared/types';
import { fleetIdleForMs, HOOK_RUNNING_TTL_MS, isHookRunning } from '../../selectors/fleet';

// A busy pane's byte-'running' broadcasts arrive several times a second, and
// each store write notifies every subscriber. markSurfaceRunning writes the
// stamp at most once per RUNNING_STAMP_RESOLUTION_MS; these tests pin that
// nothing reading the stamp sees a difference that matters.

type TestState = PaneSlice & { workspaces: Workspace[]; activeWorkspaceId: string; pushToast: ReturnType<typeof vi.fn>; zoomedPaneId: string | null };

function createTestStore() {
  const ws = createWorkspace('Test');
  return create<TestState>()(
    immer((...args) => ({
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      pushToast: vi.fn(),
      zoomedPaneId: null,
      // @ts-expect-error — minimal test store doesn't match full StoreState
      ...createPaneSlice(...args),
    })),
  );
}

describe('markSurfaceRunning coalescing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes the first stamp, skips one within the resolution, and writes again after it', () => {
    const store = createTestStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState().surfaceActivityAt['pty-1']).toBe(1_000_000);
    expect(listener).toHaveBeenCalledTimes(1);

    const before = store.getState();
    vi.advanceTimersByTime(RUNNING_STAMP_RESOLUTION_MS - 1);
    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState()).toBe(before);
    expect(listener).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState().surfaceActivityAt['pty-1']).toBe(1_000_000 + RUNNING_STAMP_RESOLUTION_MS);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('keeps panes apart: a fresh stamp on one pane does not hold back another', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1');
    vi.advanceTimersByTime(10);
    store.getState().markSurfaceRunning('pty-2');
    expect(store.getState().surfaceActivityAt['pty-2']).toBe(1_000_010);
  });

  it('still clears a pending question inside the resolution window', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1');
    store.getState().setSurfacePendingQuestion('pty-1', 'Shall I merge?');
    vi.advanceTimersByTime(100);
    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState().surfacePendingQuestion['pty-1']).toBeUndefined();
    expect(store.getState().surfaceActivityAt['pty-1']).toBe(1_000_100);
  });

  it('writes when the clock went back, rather than waiting for it to catch up', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1');
    vi.setSystemTime(1_000_000 - 60_000);
    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState().surfaceActivityAt['pty-1']).toBe(1_000_000 - 60_000);
  });

  it('writes again after the stamp was dropped (a settle or the agent leaving)', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1');
    store.getState().clearSurfaceAgent('pty-1', 1_000_000);
    expect(store.getState().surfaceActivityAt['pty-1']).toBeUndefined();
    vi.advanceTimersByTime(100);
    store.getState().markSurfaceRunning('pty-1');
    expect(store.getState().surfaceActivityAt['pty-1']).toBe(1_000_100);
  });
});

describe('clearSurfaceAgent with coalesced stamps', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the running evidence when unwritten activity came after the liveness snapshot', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1'); // written: 1_000_000
    vi.advanceTimersByTime(500);
    store.getState().markSurfaceRunning('pty-1'); // not written: 1_000_500
    expect(store.getState().surfaceActivityAt['pty-1']).toBe(1_000_000);
    // Snapshot taken between the written stamp and the unwritten one.
    store.getState().clearSurfaceAgent('pty-1', 1_000_200);
    expect(store.getState().surfaceActivityAt['pty-1']).toBe(1_000_500);
  });

  it('drops the evidence, as before, when all activity predates the snapshot', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1');
    vi.advanceTimersByTime(500);
    store.getState().markSurfaceRunning('pty-1');
    store.getState().clearSurfaceAgent('pty-1', 1_000_600);
    expect(store.getState().surfaceActivityAt['pty-1']).toBeUndefined();
  });

  it('never writes a time ahead of now after the clock stepped back', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1'); // written: 1_000_000
    vi.advanceTimersByTime(500);
    store.getState().markSurfaceRunning('pty-1'); // not written: 1_000_500
    vi.setSystemTime(1_000_000 - 60_000);
    store.getState().clearSurfaceAgent('pty-1', 1_000_200);
    expect(store.getState().surfaceActivityAt['pty-1']).toBeUndefined();
  });

  it('never brings back a settled stamp, even through an older stamp written after a clock rollback', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1'); // written: 1_000_000
    vi.advanceTimersByTime(500);
    store.getState().markSurfaceRunning('pty-1'); // not written: 1_000_500
    store.getState().settleSurfaceTurn('pty-1'); // the turn withdrew the evidence
    expect(store.getState().surfaceActivityAt['pty-1']).toBeUndefined();
    vi.setSystemTime(1_000_100); // clock stepped back 400 ms
    store.getState().setSurfaceActivity('pty-1', 'Read'); // stamps 1_000_100
    vi.setSystemTime(1_000_600);
    store.getState().clearSurfaceAgent('pty-1', 1_000_200);
    expect(store.getState().surfaceActivityAt['pty-1']).toBeUndefined();
  });

  it('never brings back a stamp something else dropped', () => {
    const store = createTestStore();
    store.getState().markSurfaceRunning('pty-1');
    vi.advanceTimersByTime(500);
    store.getState().markSurfaceRunning('pty-1');
    store.getState().clearSurfaceAgent('pty-1', 1_000_600); // dropped
    store.getState().clearSurfaceAgent('pty-1', 999_000); // an older snapshot afterwards
    expect(store.getState().surfaceActivityAt['pty-1']).toBeUndefined();
  });
});

describe('the stamp readers during a burst', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('see the stamp within the resolution of the true last activity, and the pane running', () => {
    const store = createTestStore();
    let writes = 0;
    store.subscribe(() => { writes++; });
    // 5 s of broadcasts every 100 ms, the way a busy pane's arrive.
    for (let t = 0; t < 5_000; t += 100) {
      store.getState().markSurfaceRunning('pty-1');
      const now = Date.now();
      const activityAt = store.getState().surfaceActivityAt['pty-1'];
      expect(now - activityAt).toBeLessThan(RUNNING_STAMP_RESOLUTION_MS);
      // The running TTL (Fleet, roster, sidebar dot).
      expect(isHookRunning({ activityAt, turnOpenAt: undefined, agentClockMs: now })).toBe(true);
      // Fleet idle-ms reads the same stamp: never more than the resolution behind.
      expect(fleetIdleForMs('pty-1', { now, surfaceActivityAt: store.getState().surfaceActivityAt } as Parameters<typeof fleetIdleForMs>[1])).toBeLessThan(RUNNING_STAMP_RESOLUTION_MS);
      vi.advanceTimersByTime(100);
    }
    // 50 broadcasts, one write a second.
    expect(writes).toBe(5);
  });

  it('decay to idle at the same TTL, give or take the resolution', () => {
    const store = createTestStore();
    for (let t = 0; t < 2_000; t += 100) {
      store.getState().markSurfaceRunning('pty-1');
      vi.advanceTimersByTime(100);
    }
    const lastActivity = Date.now() - 100;
    const activityAt = store.getState().surfaceActivityAt['pty-1'];
    expect(lastActivity - activityAt).toBeLessThan(RUNNING_STAMP_RESOLUTION_MS);
    expect(isHookRunning({ activityAt, turnOpenAt: undefined, agentClockMs: lastActivity + HOOK_RUNNING_TTL_MS - RUNNING_STAMP_RESOLUTION_MS })).toBe(true);
    expect(isHookRunning({ activityAt, turnOpenAt: undefined, agentClockMs: lastActivity + HOOK_RUNNING_TTL_MS + 1 })).toBe(false);
  });
});
