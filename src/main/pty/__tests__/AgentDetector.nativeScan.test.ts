// The native row scan where AgentDetector.nativeParity.test.ts cannot mirror
// it: a callback that calls back into the detector in the middle of a read.
// Runs where the terminal core is built (WMUX_TERMINAL_CORE_MODULE).
import { describe, expect, it } from 'vitest';
import { AgentDetector, advanceHintTail, EMPTY_HINT_TAIL, type AgentEvent, type HintTail } from '../AgentDetector';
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

/** mulberry32: seeded, so a failure replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Hint and readiness phrases, the escapes around them, and plain filler.
const PIECES = [
  'Do you want to proceed?', 'Do│you│trust this folder?', 'Would you like', 'Allow tool use', 'Allow execution of:',
  'Apply this change?', 'Trust project folder?', 'Is this a project you created or one you trust?', 'Select with numbers',
  'Escape to cancel: 1,2 Enter to confirm · Esc to cancel', 'Enter y/n:', 'Enter to confirm · Esc to cancel',
  'Trust this folder? Codex can', 'enter continue · esc back', 'Waiting for user confirmation...', '3. Don', 'escape/ctrl+c cancel',
  '\u001b[1m', '\u001b[38;2;1;2;3m', '\u001b]0;✳ Claude Code\u0007', '\u001b]0;t', '\u0007', '\u001b[?20', '26l', '\u001b',
  '\r\n', ' ', 'plain text ', '😀', 'x'.repeat(300),
];

/**
 * `s` with each lone surrogate as U+FFFD. A cut can leave half a pair in the
 * TS tail; the scan holds UTF-8, where that half is the U+FFFD it reaches the
 * scan as (one unit, so the positions agree).
 */
function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

describe.skipIf(!nativeLineScanCritical())('the native hint tail', () => {
  it('reads what advanceHintTail reads, and flags every read the hints could act on', () => {
    for (let trial = 0; trial < 40; trial++) {
      const next = rng(0x417 + trial);
      const native = detector('native');
      const ts = detector('ts');
      for (const d of [native, ts]) d.seedTrustedIdentity(trial % 2 ? 'claude' : 'qwen', d.getIdentityEpoch());
      const scanner = (native as unknown as { lineScan: { scanner: { hintProbe(): { probe: string; previousLength: number } } } }).lineScan.scanner;
      let tail: HintTail = EMPTY_HINT_TAIL;
      // feedChunk holds back a trailing ESC (it may start an OSC 133 mark) for the next read.
      let held = '';
      for (let read = 0; read < 120; read++) {
        let data = '';
        const n = 1 + Math.floor(next() * 6);
        for (let i = 0; i < n; i++) data += PIECES[Math.floor(next() * PIECES.length)];
        if (next() < 0.3) data = data.slice(Math.floor(next() * data.length));
        native.feed(data, 0);
        ts.feed(data, 0);
        const reached = held + data;
        held = reached.endsWith('\u001b') ? '\u001b' : '';
        const step = advanceHintTail(tail, reached.slice(0, reached.length - held.length));
        if (reached.length === held.length) continue;
        tail = step.next;
        expect(scanner.hintProbe(), JSON.stringify(data)).toEqual({ probe: wellFormed(step.probe), previousLength: step.previousLength });
        expect(native.takeApprovalRecheckRequest()).toBe(ts.takeApprovalRecheckRequest());
        const state = (d: AgentDetector) => {
          const s = d as unknown as { approvalHintAt: number | null; approvalArmed: Set<string>; approvalReadySlugs: Set<string> };
          return [s.approvalHintAt, [...s.approvalArmed], [...s.approvalReadySlugs]];
        };
        expect(state(native), JSON.stringify(data)).toEqual(state(ts));
      }
    }
  });
});

describe.skipIf(!nativeLineScanCritical())('the native gate prefilter and hint tail, at their edges', () => {
  it('reads a gate a cursor move splits after an OSC the BEL rule leaves open, as the TS split does', () => {
    // Stripped whole, the OSC runs on to the BEL and takes the banner with it;
    // the detector's gates read each piece the CUP splits the row into.
    const row = '\u001b]8;;https://example.test\u001b\\\u001b[HGr\u001b[31mok 4.6 is here\u0007';
    for (const ending of ['\n', '']) {
      const [native, ts] = (['native', 'ts'] as const).map((path) => {
        const d = detector(path);
        const log: string[] = [];
        d.onEvent((e) => log.push(JSON.stringify(e)));
        d.feed(row + ending);
        return log;
      });
      expect(native).toEqual(ts);
      expect(ts.join('\n'), JSON.stringify(ending)).toContain('Grok');
    }
  });

  it('cuts a long open escape\'s hint text before a CSI the cut would split, not through it', () => {
    // The cut at APPROVAL_HINT_TAIL from the end lands inside `ESC[31m`.
    const data = `\u001b]0;${'x'.repeat(50)}Allow\u001b[31mtool use${'y'.repeat(4085)}`;
    const step = advanceHintTail(EMPTY_HINT_TAIL, data);
    expect(step.probe).toContain('Allowtool use');
    const native = detector('native');
    native.feed(data, 0);
    const scanner = (native as unknown as { lineScan: { scanner: { hintProbe(): { probe: string; previousLength: number } } } }).lineScan.scanner;
    expect(scanner.hintProbe()).toEqual({ probe: step.probe, previousLength: step.previousLength });
  });
});

describe.skipIf(!nativeLineScanCritical())('the native row scan and the long-row cut', () => {
  it('stays on, in step, when a callback in the cut resets the launch', () => {
    // One read past MAX_BUFFER with no row end: the cut's gate check opens
    // Grok's gate, and the listener ends the launch, emptying the buffer.
    const read = `Grok 4.6 is here ${'x'.repeat(20000)}`;
    const [native, ts] = (['native', 'ts'] as const).map((path) => {
      const d = detector(path);
      const log: string[] = [];
      d.onEvent((e) => { log.push(JSON.stringify(e)); d.clearTrustedIdentity(); });
      d.feed(read);
      d.feed('\r\nHelp improve Grok\r\n');
      return { log, scanning: (d as unknown as { lineScan: unknown }).lineScan !== null };
    });
    expect(native.log).toEqual(ts.log);
    expect(native.log.length).toBeGreaterThan(0);
    expect(native.scanning).toBe(true);
  });
});
