import { describe, expect, it } from 'vitest';
import type { MemoryPressureLevel } from '../../../shared/daemon/daemonProgress';
import {
  AUTO_PAUSE_MIN_BYTES,
  DWELL_MS,
  EPISODE_END_MS,
  INITIAL_AUTO_PAUSE_STATE,
  confirmCandidate,
  evaluateAutoPause,
  markPaused,
  type AutoPauseOptions,
  type AutoPauseState,
} from '../autoPausePolicy';

const GB = 1024 ** 3;
const on: AutoPauseOptions = { enabled: true, minBytes: AUTO_PAUSE_MIN_BYTES, exempt: () => false };

/** Feeds samples every 5 s; `big` grows by 0.1 GB a sample from 5 GB, `small` stays at 1 GB. */
function run(levels: MemoryPressureLevel[], opts: AutoPauseOptions = on, start: AutoPauseState = INITIAL_AUTO_PAUSE_STATE, t0 = 0) {
  let state = start;
  const picks: Array<string | null> = [];
  levels.forEach((pressure, i) => {
    const d = evaluateAutoPause(state, {
      at: t0 + i * 5_000, pressure,
      panes: [{ sessionId: 'big', bytes: 5 * GB + i * 0.1 * GB }, { sessionId: 'small', bytes: 1 * GB }],
    }, opts);
    state = d.state;
    picks.push(d.candidate?.sessionId ?? null);
  });
  return { state, picks };
}
const critical = (n: number): MemoryPressureLevel[] => Array<MemoryPressureLevel>(n).fill('critical');

describe('evaluateAutoPause', () => {
  it('picks the top pane only after a full dwell of critical samples', () => {
    const { picks } = run(critical(DWELL_MS / 5_000 + 1));
    expect(picks.slice(0, -1).every((p) => p === null)).toBe(true);
    expect(picks.at(-1)).toBe('big');
  });

  it('starts the dwell again after an unknown or a lower reading', () => {
    expect(run([...critical(6), 'unknown', ...critical(6)]).picks.every((p) => p === null)).toBe(true);
    expect(run([...critical(6), 'warning', ...critical(6)]).picks.every((p) => p === null)).toBe(true);
  });

  it('never picks while off, below the size, or without dominance or growth', () => {
    expect(run(critical(10), { ...on, enabled: false }).picks.every((p) => p === null)).toBe(true);
    expect(run(critical(10), { ...on, minBytes: 100 * GB }).picks.every((p) => p === null)).toBe(true);
    const flat = evaluateAutoPause({ ...INITIAL_AUTO_PAUSE_STATE, criticalSince: 0, bytesAtDwellStart: new Map([['a', 5 * GB]]) },
      { at: DWELL_MS, pressure: 'critical', panes: [{ sessionId: 'a', bytes: 5 * GB }] }, on);
    expect(flat.candidate).toBeNull();
    const close = evaluateAutoPause({ ...INITIAL_AUTO_PAUSE_STATE, criticalSince: 0, bytesAtDwellStart: new Map([['a', 4 * GB]]) },
      { at: DWELL_MS, pressure: 'critical', panes: [{ sessionId: 'a', bytes: 6 * GB }, { sessionId: 'b', bytes: 3.5 * GB }] }, on);
    expect(close.candidate).toBeNull();
  });

  it('measures a pane first seen during the run from its first reading', () => {
    let state: AutoPauseState = { ...INITIAL_AUTO_PAUSE_STATE, criticalSince: 0, bytesAtDwellStart: new Map<string, number>() };
    state = evaluateAutoPause(state, { at: 5_000, pressure: 'critical', panes: [{ sessionId: 'late', bytes: 4.5 * GB }] }, on).state;
    const d = evaluateAutoPause(state, { at: DWELL_MS, pressure: 'critical', panes: [{ sessionId: 'late', bytes: 5 * GB }] }, on);
    expect(d.candidate?.sessionId).toBe('late');
  });

  it('ranks without panes already paused', () => {
    const state = { ...INITIAL_AUTO_PAUSE_STATE, criticalSince: 0, bytesAtDwellStart: new Map([['new', 4 * GB]]) };
    const d = evaluateAutoPause(state, { at: DWELL_MS, pressure: 'critical',
      panes: [{ sessionId: 'frozen', bytes: 9 * GB }, { sessionId: 'new', bytes: 5 * GB }] }, { ...on, paused: (id) => id === 'frozen' });
    expect(d.candidate?.sessionId).toBe('new');
  });

  it('respects an exempt pane', () => {
    expect(run(critical(10), { ...on, exempt: (id) => id === 'big' }).picks.every((p) => p === null)).toBe(true);
  });

  it('pauses once per episode, never again while it lasts, and never resumes', () => {
    const first = run(critical(8));
    const paused = markPaused(first.state, 'big');
    const later = run(critical(20), on, paused, 40_000);
    expect(later.picks.every((p) => p === null)).toBe(true);
    expect(later.state.pausedInEpisode).toBe('big');
  });

  it('pauses no second tree once a partial pause left the first paused', () => {
    // A at 12 GiB was paused partially (still recorded): the episode is spent; B grows from 5 GiB.
    let state = markPaused({ ...INITIAL_AUTO_PAUSE_STATE, criticalSince: 0, bytesAtDwellStart: new Map([['B', 5 * GB]]) }, 'A');
    for (let t = 5_000; t <= DWELL_MS * 3; t += 5_000) {
      const d = evaluateAutoPause(state, { at: t, pressure: 'critical', panes: [{ sessionId: 'A', bytes: 12 * GB }, { sessionId: 'B', bytes: 5 * GB + t * 1e5 }] },
        { ...on, paused: (id) => id === 'A' });
      expect(d.candidate).toBeNull();
      state = d.state;
    }
  });

  it('ends the episode after five minutes below critical, then may pick again', () => {
    const paused = markPaused(run(critical(8)).state, 'big');
    const calm = Array<MemoryPressureLevel>(EPISODE_END_MS / 5_000 + 1).fill('warning');
    const after = run(calm, on, paused, 40_000);
    expect(after.state.pausedInEpisode).toBeNull();
    const again = run(critical(8), on, after.state, 40_000 + calm.length * 5_000);
    expect(again.picks.at(-1)).toBe('big');
  });

  it('keeps the episode through an unknown reading', () => {
    const paused = markPaused(run(critical(8)).state, 'big');
    const mixed = run([...Array<MemoryPressureLevel>(30).fill('normal'), 'unknown', ...Array<MemoryPressureLevel>(30).fill('normal')], on, paused, 40_000);
    expect(mixed.state.pausedInEpisode).toBe('big');
  });
});

describe('confirmCandidate', () => {
  it('pauses only the largest holder, never with a system daemon hog, never without an answer', () => {
    expect(confirmCandidate({ paneBytes: 6 * GB, largestOtherBytes: 3 * GB, systemDaemonHog: false })).toBe(true);
    expect(confirmCandidate({ paneBytes: 6 * GB, largestOtherBytes: 9 * GB, systemDaemonHog: false })).toBe(false);
    expect(confirmCandidate({ paneBytes: 6 * GB, largestOtherBytes: 1 * GB, systemDaemonHog: true })).toBe(false);
    expect(confirmCandidate(null)).toBe(false);
  });
});
