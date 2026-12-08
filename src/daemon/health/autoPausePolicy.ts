// Auto-pause of the one pane tree about to freeze the machine (opt-in:
// machine-health.json `autoPause: 'pause-top'`; the default 'off' only
// warns). Pure: the samples, the clock and the exemptions are passed in.
//
// A pane is picked only when every one of these holds:
//   1. pressure has been critical on every sample for DWELL_MS (an unknown
//      or lower reading starts the count again);
//   2. its tree is the largest pane tree, at least `minBytes`, and at least
//      DOMINANCE times the next pane's;
//   3. it grew by at least GROWTH_BYTES since the dwell began (a big but
//      steady tree is not what freezes a machine);
//   4. it is not exempt (typed into lately, unverified, already paused).
// The caller then checks it against everything else on the machine (same
// measure on both sides; no answer means no pause) before pausing it.
//
// One pause per episode: once a pane is paused nothing else is, even if
// pressure stays critical (a pause frees nothing at once, and pausing one
// agent after another would freeze them all). The episode ends after
// pressure stays below critical for EPISODE_END_MS. Nothing here ever
// resumes a pane: resuming would bring the pressure back.

import type { MemoryPressureLevel } from '../../shared/daemon/daemonProgress';

export const DWELL_MS = 30_000;
export const DOMINANCE = 2;
export const GROWTH_BYTES = 256 * 1024 ** 2;
export const AUTO_PAUSE_MIN_BYTES = 4 * 1024 ** 3;
export const EPISODE_END_MS = 5 * 60_000;

export interface AutoPauseSample {
  at: number;
  pressure: MemoryPressureLevel;
  /** Pane trees, largest first. */
  panes: ReadonlyArray<{ sessionId: string; bytes: number }>;
}

export interface AutoPauseState {
  /** When the current unbroken run of critical samples began. */
  criticalSince: number | null;
  /** Each pane's bytes at the first sample of that run. */
  bytesAtDwellStart: ReadonlyMap<string, number>;
  /** A pane was paused in this episode (set by markPaused). */
  pausedInEpisode: string | null;
  /** Since when pressure has read below critical, while an episode lasts. */
  belowCriticalSince: number | null;
}

export const INITIAL_AUTO_PAUSE_STATE: AutoPauseState = {
  criticalSince: null, bytesAtDwellStart: new Map(), pausedInEpisode: null, belowCriticalSince: null,
};

export interface AutoPauseOptions {
  enabled: boolean;
  minBytes: number;
  exempt: (sessionId: string) => boolean;
  /** Panes already paused: left out of the ranking (a pause frees nothing, so
   *  they would otherwise stay on top, or block the dominance check). */
  paused?: (sessionId: string) => boolean;
}

export interface AutoPauseDecision {
  state: AutoPauseState;
  /** The pane to check against the rest of the machine, then pause. */
  candidate: { sessionId: string; bytes: number } | null;
}

export function evaluateAutoPause(state: AutoPauseState, sample: AutoPauseSample, opts: AutoPauseOptions): AutoPauseDecision {
  const critical = sample.pressure === 'critical';
  let next: AutoPauseState = state;

  // Episode end: below critical (a known lower reading) for long enough.
  if (next.pausedInEpisode !== null) {
    if (critical || sample.pressure === 'unknown') {
      next = { ...next, belowCriticalSince: null };
    } else {
      const since = next.belowCriticalSince ?? sample.at;
      next = sample.at - since >= EPISODE_END_MS
        ? { ...next, pausedInEpisode: null, belowCriticalSince: null }
        : { ...next, belowCriticalSince: since };
    }
  }

  if (!critical) {
    return { state: { ...next, criticalSince: null, bytesAtDwellStart: new Map() }, candidate: null };
  }
  if (next.criticalSince === null) {
    next = { ...next, criticalSince: sample.at, bytesAtDwellStart: new Map(sample.panes.map((p) => [p.sessionId, p.bytes])) };
  } else if (sample.panes.some((p) => !next.bytesAtDwellStart.has(p.sessionId))) {
    // A pane first seen during the run grows from its first reading.
    const seen = new Map(next.bytesAtDwellStart);
    for (const p of sample.panes) if (!seen.has(p.sessionId)) seen.set(p.sessionId, p.bytes);
    next = { ...next, bytesAtDwellStart: seen };
  }

  const dwellStart = next.criticalSince ?? sample.at;
  if (!opts.enabled || next.pausedInEpisode !== null || sample.at - dwellStart < DWELL_MS) return { state: next, candidate: null };
  const [top, second] = opts.paused ? sample.panes.filter((p) => !opts.paused?.(p.sessionId)) : sample.panes;
  if (!top || top.bytes < opts.minBytes) return { state: next, candidate: null };
  if (second && top.bytes < DOMINANCE * second.bytes) return { state: next, candidate: null };
  const start = next.bytesAtDwellStart.get(top.sessionId);
  if (start === undefined || top.bytes - start < GROWTH_BYTES) return { state: next, candidate: null };
  if (opts.exempt(top.sessionId)) return { state: next, candidate: null };
  return { state: next, candidate: { sessionId: top.sessionId, bytes: top.bytes } };
}

/** The candidate was paused: no other pane is, until the episode ends. */
export function markPaused(state: AutoPauseState, sessionId: string): AutoPauseState {
  return { ...state, pausedInEpisode: sessionId, belowCriticalSince: null };
}

/** The rest of the machine, in one measure (resident size) for both sides. */
export interface MachineComparison {
  /** The candidate tree's resident bytes. */
  paneBytes: number;
  /** The largest same-user process-name group outside every pane tree. */
  largestOtherBytes: number;
  /** A known OS daemon over the hog size (fseventsd at 24 GB): never pause then. */
  systemDaemonHog: boolean;
}

/** Whether the candidate is the largest holder on the machine; a missing comparison is no. */
export function confirmCandidate(cmp: MachineComparison | null): boolean {
  return !!cmp && !cmp.systemDaemonHog && cmp.paneBytes > cmp.largestOtherBytes;
}
