// The native row scan where AgentDetector.nativeParity.test.ts cannot mirror
// it: a callback that calls back into the detector in the middle of a read.
// Runs where the terminal core is built (WMUX_TERMINAL_CORE_MODULE).
import { describe, expect, it } from 'vitest';
import { AgentDetector, type AgentEvent } from '../AgentDetector';
import { nativeLineScanCritical } from '../agentDetectorNative';

function detector(path: 'native' | 'ts'): AgentDetector {
  const previous = process.env.WMUX_DETECTOR_SCAN;
  if (path === 'ts') process.env.WMUX_DETECTOR_SCAN = 'ts';
  else delete process.env.WMUX_DETECTOR_SCAN;
  try {
    const d = new AgentDetector();
    expect((d as unknown as { lineScan: unknown }).lineScan !== null).toBe(path === 'native');
    return d;
  } finally {
    if (previous === undefined) delete process.env.WMUX_DETECTOR_SCAN;
    else process.env.WMUX_DETECTOR_SCAN = previous;
  }
}

const SPLASH = '\u001b]0;✳ Claude Code\u0007 ▐▛███▜▌   Claude Code v2.1.323\r\n';
const READ = `${SPLASH}  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n│ Allow tool use for Bash? │\r\nplain row\r\n`
  + '\u001b]0;✳ Claude Code\u0007\r\ntail without a row end';

interface Outcome { log: string[]; lineBuffer: string; trusted: unknown }

/** Each path's emissions and what is left of its line buffer, with `react` run on every event. */
function run(react: (d: AgentDetector, e: AgentEvent) => void): { native: Outcome; ts: Outcome; scanning: boolean } {
  let scanning = false;
  const [native, ts] = (['native', 'ts'] as const).map((path) => {
    const d = detector(path);
    const log: string[] = [];
    d.onEvent((e) => { log.push(JSON.stringify(e)); react(d, e); });
    d.feed(READ);
    d.feed('\r\nmore\r\n│ Allow tool use for Edit? │\r\n');
    const s = d as unknown as { lineBuffer: string; lineScan: unknown };
    if (path === 'native') scanning = s.lineScan !== null;
    return { log, lineBuffer: s.lineBuffer, trusted: d.getTrustedAgent() };
  });
  return { native, ts, scanning };
}

describe.skipIf(!nativeLineScanCritical())('the native row scan, called back into mid-read', () => {
  it('goes on over the read when a callback ends the launch, as the TS split does', () => {
    const { native, ts } = run((d, e) => { if (e.status === 'running') d.clearTrustedIdentity(); });
    expect(native).toEqual(ts);
    expect(native.log.length).toBeGreaterThan(1);
  });

  it('goes on when a callback seeds another owner mid-read', () => {
    const { native, ts } = run((d, e) => { if (e.status === 'waiting') d.seedTrustedIdentity('codex', d.getIdentityEpoch()); });
    expect(native).toEqual(ts);
  });

  it('reads a feed made from a callback the TS way, and keeps the scan in step', () => {
    const fed = new WeakSet<AgentDetector>();
    const { native, ts, scanning } = run((d, e) => {
      if (e.status !== 'running' || fed.has(d)) return;
      fed.add(d);
      d.feed('nested row\r\n│ Allow tool use for Read? │\r\n');
    });
    expect(native).toEqual(ts);
    // The scanner stayed: the outer loop kept the read it took.
    expect(scanning).toBe(true);
  });
});

describe.skipIf(!nativeLineScanCritical())('the native row scan and a throwing callback', () => {
  it('lets the error out of feed, once, as the TS split does', () => {
    const outcomes = (['native', 'ts'] as const).map((path) => {
      const d = detector(path);
      const log: string[] = [];
      d.onEvent((e) => {
        log.push(e.status);
        if (e.status === 'waiting') throw new Error('listener failed');
      });
      expect(() => d.feed(READ)).toThrow('listener failed');
      // The next read reads the unfinished one again, as the TS split does.
      d.feed('\r\n│ Allow tool use for Edit? │\r\n');
      return { log, scanning: (d as unknown as { lineScan: unknown }).lineScan !== null };
    });
    expect(outcomes[0].log).toEqual(outcomes[1].log);
    // A listener's error is no fault of the scan: it stays on.
    expect(outcomes[0].scanning).toBe(true);
  });
});
