// The Grok gate's prefilter: checkGates asks mayDrawGrokChrome before it
// splits and normalizes every line, so it must never say no to text whose
// lines drawsGrokChrome would match.
import { describe, it, expect } from 'vitest';
import { drawsGrokChrome, mayDrawGrokChrome } from '../AgentDetector';

const CHROME = [
  'Grok 4.6 is here!',
  'Help improve Grok [Opt out]',
  "Select 'Grok 4.6' under /model.",
  '╰──── Grok 4.6 (high) · always-approve ─╯',
];
const PIECES = [
  ...CHROME, 'G', 'r', 'o', 'k', 'GROK', 'grok', 'Gr', 'ok', ' ', '\r\n', '\n', '\r', '\x1b[12;3H', '\x1b[H', '\x1b[1m',
  '\x1b[38;2;1;2;3m', '\x1b[?2026h', '\x1b]0;✳ Claude Code\x07', '\x1b]0;x', '\x07', '\x1b(B', '\x1b(b', '\x1b', '\x1b[',
  'm', '1m', '\x1b[\x1b[1m1m', '\x1b]0;\x1b[1m', ']', '[', '│', '·', '✳', '─', '╰', 'Help improve ', '[Opt in]', ' is here', '4.6', '(high)', 'always-approve', 'Claude Code', '⏵⏵',
];

describe('mayDrawGrokChrome', () => {
  it('says yes to the chrome, with escapes inside the name, and no to text without the letters', () => {
    for (const line of CHROME) expect(mayDrawGrokChrome(line)).toBe(true);
    expect(mayDrawGrokChrome('G\x1b[1mr\x1b]0;t\x07o\x1b(Bk 4.6 is here')).toBe(true);
    expect(drawsGrokChrome('G\x1b[1mrok 4.6 is here')).toBe(true);
    expect(mayDrawGrokChrome('\x1b[2K\x1b[1A✻ Thinking… (esc to interrupt)\r\n')).toBe(false);
    expect(mayDrawGrokChrome('Gr ok 4.6 is here')).toBe(false);
    expect(mayDrawGrokChrome('Gr\x1b[1m\nok 4.6 is here')).toBe(false);
  });

  it('says yes to a name only the second strip uncovers', () => {
    // isGrokChrome strips the line, then visibleChrome strips it again.
    const nested = 'G\x1b[\x1b[1m1mrok 4.6 is here!';
    expect(drawsGrokChrome(nested)).toBe(true);
    expect(mayDrawGrokChrome(nested)).toBe(true);
  });

  it('reads an unterminated OSC once, not once per letter before it', () => {
    const text = 'g\x1b]\n'.repeat(200_000);
    const started = performance.now();
    expect(mayDrawGrokChrome(text)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('never says no where a line is Grok chrome', () => {
    let seed = 0x9e3779b9;
    const next = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    let matched = 0;
    for (let i = 0; i < 100_000; i++) {
      let text = '';
      for (let n = 1 + next(10); n > 0; n--) text += PIECES[next(PIECES.length)];
      if (drawsGrokChrome(text)) {
        matched++;
        expect(mayDrawGrokChrome(text), JSON.stringify(text)).toBe(true);
      }
    }
    // The random texts reach the gate's matches, not only its misses.
    expect(matched).toBeGreaterThan(1_000);
  });
});
