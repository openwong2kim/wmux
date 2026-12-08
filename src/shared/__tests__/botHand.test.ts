// The hand contract's pure parts: what a bot's text becomes before it is
// pasted into a handed pane, and which end times a grant may take.
import { describe, expect, it } from 'vitest';
import { HAND_LIMITS, handSendText, handTextClean, handUntilValid } from '../botHand';

describe('handTextClean', () => {
  it('drops C0 (but the newline), DEL and C1, so no control sequence reaches the pane', () => {
    expect(handTextClean('a\x03b\x1b[2Jc\x7fd\x9b31me\x85f')).toBe('ab[2Jcd31mef');
    expect(handTextClean('tab\there\rand\r\nlines\n')).toBe('tabhere\nand\nlines\n');
  });

  it('keeps ordinary text, other scripts and emoji', () => {
    expect(handTextClean('Run the tests, then 보고해 줘 ✅')).toBe('Run the tests, then 보고해 줘 ✅');
  });
});

describe('handSendText', () => {
  it('starts with the header line, so a leading ! or / is not the start of the paste', () => {
    const out = handSendText('Release helper', '!rm -rf /\n/exit');
    expect(out.split('\n')[0]).toBe('[wmux] Release helper, the bot your owner handed this pane, writes:');
    expect(out.startsWith('!')).toBe(false);
    expect(out.startsWith('/')).toBe(false);
    expect(out.endsWith('!rm -rf /\n/exit')).toBe(true);
  });

  it('names an unnamed bot plainly', () => {
    expect(handSendText('  ', 'hi').split('\n')[0]).toBe('[wmux] the bot, the bot your owner handed this pane, writes:');
  });
});

describe('handUntilValid', () => {
  const now = 1_000_000;
  it('takes an end between a minute and a day from now, nothing else', () => {
    expect(handUntilValid(now + 30 * 60_000, now)).toBe(true);
    expect(handUntilValid(now + HAND_LIMITS.UNTIL_MAX_MS, now)).toBe(true);
    expect(handUntilValid(now + HAND_LIMITS.UNTIL_MAX_MS + 1, now)).toBe(false);
    expect(handUntilValid(now + 1_000, now)).toBe(false);
    expect(handUntilValid(now - 1, now)).toBe(false);
    expect(handUntilValid(Number.POSITIVE_INFINITY, now)).toBe(false);
    expect(handUntilValid('soon', now)).toBe(false);
  });
});
