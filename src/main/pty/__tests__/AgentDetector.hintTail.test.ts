import { describe, expect, it } from 'vitest';
import { AgentDetector, lastRowBreakEnd, openEscapeStart, unfinishedEscapeLength } from '../AgentDetector';

// The pattern feedOutput used to run over the whole 4 KB hint tail on every read.
// eslint-disable-next-line no-control-regex
const UNANCHORED = /\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*|\][^\x07\x1b]*|\()?$/;
const reference = (s: string): number => s.length - s.replace(UNANCHORED, '').length;

/** mulberry32: a seeded generator, so a failure names an input that reproduces. */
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

// feedOutput's ANSI strip.
// eslint-disable-next-line no-control-regex
const ANSI_STRIP = /\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[a-zA-Z@]|\][^\x07]*\x07|\([A-Z])/g;
const strip = (s: string): string => s.replace(ANSI_STRIP, '');

// Pieces that make escapes, finished and not, and the bytes that end or break them.
const PIECES = ['\u001b', '[', ']', '(', '?', '2', '5', ';', ' ', '!', 'h', 'm', 'A', 'B', '\u0007', '0', 'x', '✳', '\r', '\n', '\u001b\\'];

describe('unfinishedEscapeLength', () => {
  it('matches the unanchored pattern on seeded random tails', () => {
    const next = rng(0x5eed);
    for (let i = 0; i < 20000; i++) {
      let s = '';
      const n = Math.floor(next() * 24);
      for (let j = 0; j < n; j++) s += PIECES[Math.floor(next() * PIECES.length)];
      expect(unfinishedEscapeLength(s), JSON.stringify(s)).toBe(reference(s));
    }
  });

  it('reads the escapes a read can end in', () => {
    expect(unfinishedEscapeLength('text\u001b')).toBe(1);
    expect(unfinishedEscapeLength('text\u001b[?25')).toBe(5);
    expect(unfinishedEscapeLength('text\u001b]0;✳ Claude')).toBe(12);
    expect(unfinishedEscapeLength('text\u001b(')).toBe(2);
    expect(unfinishedEscapeLength('text\u001b[?25h')).toBe(0);
    expect(unfinishedEscapeLength('\u001b]0;title\u0007tail')).toBe(0);
    expect(unfinishedEscapeLength('')).toBe(0);
  });
});

describe('openEscapeStart', () => {
  it('splits where no strip match crosses: the part before strips the same whatever follows', () => {
    const next = rng(0xa115);
    const piece = (n: number): string => {
      let s = '';
      for (let j = 0; j < n; j++) s += PIECES[Math.floor(next() * PIECES.length)];
      return s;
    };
    for (let i = 0; i < 20000; i++) {
      const raw = piece(Math.floor(next() * 24));
      const later = piece(Math.floor(next() * 12));
      const at = openEscapeStart(raw);
      expect(strip(raw.slice(0, at)) + strip(raw.slice(at) + later), JSON.stringify([raw, later])).toBe(strip(raw + later));
    }
  });

  it('holds back an OSC until a BEL closes it, and an unfinished escape', () => {
    expect(openEscapeStart('a\u001b]0;title')).toBe(1);
    expect(openEscapeStart('a\u001b]0;ti\u001b[1mtle')).toBe(1);
    expect(openEscapeStart('\u001b]0;title\u0007text')).toBe(14);
    expect(openEscapeStart('text\u001b[?2')).toBe(4);
    expect(openEscapeStart('text\u001b[?25h')).toBe(10);
  });
});

describe('the approval hint tail', () => {
  it('reads a question after a title whose OSC spans reads as newly drawn, once', () => {
    const det = new AgentDetector();
    det.seedTrustedIdentity('claude', det.getIdentityEpoch());
    // The trust question finishes with its key footer; the title is split across three reads.
    const reads = ['\u001b]0;✳ Cla', 'ude Code\u001b[1m', '\u0007 Is this a project you created or one you trust?\r\n', 'Enter to confirm · Esc to cancel\r\n'];
    const asked = reads.map((read) => { det.feed(read); return det.takeApprovalRecheckRequest(); });
    expect(asked).toEqual([false, false, false, true]);
    // Drawn again later, after other output, it is new again; the same output repeated is not news.
    det.feed('other output\r\n'.repeat(400));
    expect(det.takeApprovalRecheckRequest()).toBe(false);
  });
});

describe('an escape left open', () => {
  it('is held to the last 4 KB however long it runs (an inline image streamed over many reads)', () => {
    // The TS tail (the native scan keeps its own: line_scan.rs tests it).
    const previous = process.env.WMUX_DETECTOR_SCAN;
    process.env.WMUX_DETECTOR_SCAN = 'ts';
    const det = new AgentDetector();
    if (previous === undefined) delete process.env.WMUX_DETECTOR_SCAN;
    else process.env.WMUX_DETECTOR_SCAN = previous;
    det.feed('\u001b]1337;File=inline=1:');
    const chunk = 'QUJD'.repeat(1024);
    for (let i = 0; i < 200; i++) det.feed(chunk);
    const held = (det as unknown as { hintTail: { open: string } }).hintTail.open;
    expect(held.length).toBeLessThanOrEqual(4096);
    // Its end still closes it, and a question after it is newly drawn.
    det.seedTrustedIdentity('claude', det.getIdentityEpoch());
    det.feed('\u0007 Is this a project you created or one you trust?\r\nEnter to confirm · Esc to cancel\r\n');
    expect(det.takeApprovalRecheckRequest()).toBe(true);
  });
});

describe('lastRowBreakEnd', () => {
  it("starts the last row where scanDialog's split does", () => {
    // eslint-disable-next-line no-control-regex
    const ROW_BREAK_G = /\r\n|\n|\r|\u001b\[[0-9]{0,4}(?:;[0-9]{0,4})?[Hf]/g;
    const parts = ['\r', '\n', '\u001b', '[', '1', '2', ';', 'H', 'f', '12345', 'a', ' ', 'want', '\u001b[3;4H', '\u001b[H'];
    const next = rng(0xd1a1);
    for (let i = 0; i < 20000; i++) {
      let text = '';
      const n = Math.floor(next() * 16);
      for (let j = 0; j < n; j++) text += parts[Math.floor(next() * parts.length)];
      expect(text.slice(lastRowBreakEnd(text)), JSON.stringify(text)).toBe(text.split(ROW_BREAK_G).pop());
    }
  });
});
