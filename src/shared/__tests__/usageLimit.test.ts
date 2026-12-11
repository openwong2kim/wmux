import { describe, expect, it } from 'vitest';
import {
  claudeUsageLimitFromStopFailure,
  CodexUsageLimitLineScanner,
  exhaustedWindowResetAt,
  formatResetDuration,
  geminiUsageLimitDialogOnScreen,
  isAgyUsageLimitLine,
  isCodexUsageLimitLine,
  isGeminiUsageLimitLine,
  parseUsageLimitReset,
  usageLimitHolds,
  usageLimitResumeDue,
  USAGE_LIMIT_RESUME_GRACE_MS,
  USAGE_LIMIT_UNKNOWN_HOLD_MS,
  UsageLimitHeadScanner,
} from '../usageLimit';

// 2026-10-03T10:00:00Z = 19:00 in Asia/Seoul (UTC+9, no DST).
const NOW = Date.UTC(2026, 9, 3, 10, 0);

describe('parseUsageLimitReset', () => {
  it('reads a bare time in a named zone as its next occurrence', () => {
    // 3pm Seoul already passed today (19:00 there) → tomorrow 15:00 KST = 06:00Z.
    expect(parseUsageLimitReset("You've hit your limit · resets 3pm (Asia/Seoul)", NOW)).toBe(Date.UTC(2026, 9, 4, 6, 0));
    // 11:30pm Seoul is still ahead today → 14:30Z.
    expect(parseUsageLimitReset('5-hour limit reached ∙ resets 11:30pm (Asia/Seoul)', NOW)).toBe(Date.UTC(2026, 9, 3, 14, 30));
  });

  it('reads a dated reset, the epoch suffix and a relative duration', () => {
    expect(parseUsageLimitReset("You've hit your weekly limit · resets Oct 7, 9am (Asia/Seoul)", NOW)).toBe(Date.UTC(2026, 9, 7, 0, 0));
    expect(parseUsageLimitReset('Claude AI usage limit reached|1791000000', NOW)).toBe(1_791_000_000_000);
    expect(parseUsageLimitReset("You've hit your usage limit. Try again in 2 hours 13 minutes.", NOW)).toBe(NOW + (2 * 60 + 13) * 60_000);
    expect(parseUsageLimitReset('or try again at Oct 5th, 2026 3:05 PM.', NOW)).not.toBeNull();
  });

  it('reads a 24-hour clock, and a bare number is never a time', () => {
    // 15:30 Berlin (UTC+2 in October) = 13:30Z, still ahead of 10:00Z.
    expect(parseUsageLimitReset("You've hit your limit · resets 15:30 (Europe/Berlin)", NOW)).toBe(Date.UTC(2026, 9, 3, 13, 30));
    expect(parseUsageLimitReset('resets 15 (Europe/Berlin)', NOW)).toBeNull();
  });

  it('picks the nearest future instance of a repeated DST hour', () => {
    // 2026-11-01 1:30am New York happens at 05:30Z (EDT) and again at 06:30Z (EST).
    const before = Date.UTC(2026, 10, 1, 5, 0);
    expect(parseUsageLimitReset('resets Nov 1, 1:30am (America/New_York)', before)).toBe(Date.UTC(2026, 10, 1, 5, 30));
    const between = Date.UTC(2026, 10, 1, 5, 45);
    expect(parseUsageLimitReset('resets Nov 1, 1:30am (America/New_York)', between)).toBe(Date.UTC(2026, 10, 1, 6, 30));
  });

  it('returns null when nothing names a reset', () => {
    expect(parseUsageLimitReset("You've hit your limit", NOW)).toBeNull();
    expect(parseUsageLimitReset('resets 25pm', NOW)).toBeNull();
  });
});

describe('claudeUsageLimitFromStopFailure', () => {
  it('promotes a rate_limit StopFailure only when the text names a usage cap', () => {
    const hit = claudeUsageLimitFromStopFailure({ error: 'rate_limit', last_assistant_message: "You've hit your limit\n· resets 3pm (Asia/Seoul)" }, NOW);
    expect(hit).toEqual({ resetsAt: Date.UTC(2026, 9, 4, 6, 0), message: "You've hit your limit · resets 3pm (Asia/Seoul)" });
    // A plain 429 that exhausted retries is not a usage cap.
    expect(claudeUsageLimitFromStopFailure({ error: 'rate_limit', last_assistant_message: 'API Error: 429 rate_limit_error' }, NOW)).toBeNull();
    expect(claudeUsageLimitFromStopFailure({ error: 'billing_error', last_assistant_message: "You've hit your limit" }, NOW)).toBeNull();
    // An earlier answer that quotes the wording, a fence or a sentence mentioning it, is not the notice.
    for (const quoted of [
      'The docs say "You\'ve hit your limit · resets 3pm" appears when capped.\nAPI Error: 429',
      '> You\'ve hit your limit · resets 3pm\nAPI Error: 429',
      '```\nYou\'ve hit your limit · resets 3pm\n```\nAPI Error: 429',
      'If the usage limit reached message shows, wait. API Error: 429',
    ]) {
      expect(claudeUsageLimitFromStopFailure({ error: 'rate_limit', last_assistant_message: quoted }, NOW)).toBeNull();
    }
    expect(claudeUsageLimitFromStopFailure({ error: 'rate_limit', last_assistant_message: 'Claude AI usage limit reached|1791000000' }, NOW)?.resetsAt).toBe(1_791_000_000_000);
  });
});

describe('Codex screen rows', () => {
  it('anchors the head at the row start so quoted text does not trigger', () => {
    expect(isCodexUsageLimitLine("■ You've hit your usage limit. Upgrade to Pro")).toBe(true);
    expect(isCodexUsageLimitLine("const CODEX = /You've hit your usage limit/;")).toBe(false);
    // `•` opens Codex's own message rows and `>` a quote: neither is the error cell.
    expect(isCodexUsageLimitLine("• You've hit your usage limit. Try again in 2 hours.")).toBe(false);
    expect(isCodexUsageLimitLine("> You've hit your usage limit.")).toBe(false);
    expect(isCodexUsageLimitLine("  You've hit your usage limit.")).toBe(false);
  });

  it('picks the reset clause up from a wrapped following row', () => {
    const scanner = new CodexUsageLimitLineScanner(() => NOW);
    expect(scanner.feed("■ You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or")).toEqual({
      message: "■ You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or",
    });
    const update = scanner.feed('try again in 45 minutes.');
    expect(update?.resetsAt).toBe(NOW + 45 * 60_000);
    expect(scanner.feed('try again in 10 minutes.')).toBeNull();
  });
});

// Gemini CLI's dialog as its OverageMenuDialog snapshot draws it (google-gemini/gemini-cli@3b93d2ad).
const GEMINI_DIALOG = [
  '╭──────────────────────────────────────────────────╮',
  '│                                                  │',
  '│ Usage limit reached for gemini-2.5-pro.          │',
  '│ Access resets at 2:00 PM.                        │',
  '│ /stats model for usage details                   │',
  '│ /model to switch models.                         │',
  '│                                                  │',
  '│ ● 1. Switch to gemini-2.5-flash                  │',
  '│   2. Stop                                        │',
  '╰──────────────────────────────────────────────────╯',
];

describe('Gemini CLI screen rows', () => {
  it('matches its notice row, boxed or not, and nothing that only mentions it', () => {
    expect(isGeminiUsageLimitLine(GEMINI_DIALOG[2])).toBe(true);
    expect(isGeminiUsageLimitLine('Usage limit reached for all Pro models.')).toBe(true);
    // Its capacity dialog is a transient wait, and a reply (`✦`) or a quote is not the notice.
    expect(isGeminiUsageLimitLine('│ We are currently experiencing high demand for gemini-2.5-pro. │')).toBe(false);
    expect(isGeminiUsageLimitLine('✦ Usage limit reached for gemini-2.5-pro.')).toBe(false);
    expect(isGeminiUsageLimitLine('> Usage limit reached for gemini-2.5-pro.')).toBe(false);
    expect(isGeminiUsageLimitLine('The dialog says Usage limit reached for gemini-2.5-pro.')).toBe(false);
    // The error row left once the dialog is answered with Stop; a plain 429 row is not a cap.
    expect(isGeminiUsageLimitLine('✕ [API Error: You have exhausted your daily quota on this model.]')).toBe(true);
    expect(isGeminiUsageLimitLine('✕ [API Error: Resource has been exhausted (e.g. check quota).]')).toBe(false);
    expect(isGeminiUsageLimitLine('[API Error: You have exhausted your daily quota on this model.]')).toBe(false);
  });

  it('reads the reset clock with the short zone name Gemini prints', () => {
    const scanner = new UsageLimitHeadScanner(isGeminiUsageLimitLine, () => NOW);
    scanner.feed('│ Usage limit reached for all Pro models. │');
    const at = new Date(scanner.feed('│ Access resets at 11:05 PM PST. │')?.resetsAt ?? 0);
    expect([at.getHours(), at.getMinutes()]).toEqual([23, 5]);
  });

  it('reads the reset from the row under the notice, keeping the notice as the message', () => {
    const scanner = new UsageLimitHeadScanner(isGeminiUsageLimitLine, () => NOW);
    expect(scanner.feed(GEMINI_DIALOG[2])).toEqual({ message: 'Usage limit reached for gemini-2.5-pro.' });
    const update = scanner.feed(GEMINI_DIALOG[3]);
    // "2:00 PM" in the local zone, the next one after now.
    const at = new Date(update?.resetsAt ?? 0);
    expect([at.getHours(), at.getMinutes()]).toEqual([14, 0]);
    expect(update?.resetsAt).toBeGreaterThan(NOW);
    expect(update?.resetsAt).toBeLessThanOrEqual(NOW + 86_400_000);
    expect(update?.message).toBe('Usage limit reached for gemini-2.5-pro.');
    expect(scanner.feed(GEMINI_DIALOG[3])).toBeNull();
  });

  it('knows its dialog is the live screen only with a highlighted choice under the notice', () => {
    expect(geminiUsageLimitDialogOnScreen(GEMINI_DIALOG)).toBe(true);
    expect(geminiUsageLimitDialogOnScreen(GEMINI_DIALOG.slice(0, 6))).toBe(false);
    expect(geminiUsageLimitDialogOnScreen(['│ ● 1. Switch to gemini-2.5-flash │'])).toBe(false);
  });
});

describe('agy screen rows', () => {
  it('matches its quota refusal and not a mention or a quote of it', () => {
    expect(isAgyUsageLimitLine('You have exhausted your quota on this model.')).toBe(true);
    expect(isAgyUsageLimitLine('✕ You have exhausted your quota on this model.')).toBe(true);
    expect(isAgyUsageLimitLine('> You have exhausted your quota on this model.')).toBe(false);
    expect(isAgyUsageLimitLine('It said You have exhausted your quota on this model.')).toBe(false);
    // The model picker's label in normal use, and capacity, are not a refusal.
    expect(isAgyUsageLimitLine('Quota exhausted')).toBe(false);
    expect(isAgyUsageLimitLine('You have exhausted your capacity on this model.')).toBe(false);
  });

  it('reads "Your quota will reset after 19h14m47s." on the same row', () => {
    const scanner = new UsageLimitHeadScanner(isAgyUsageLimitLine, () => NOW);
    const row = 'You have exhausted your quota on this model. Your quota will reset after 19h14m47s.';
    expect(scanner.feed(row)).toEqual({ resetsAt: NOW + ((19 * 60 + 14) * 60 + 47) * 1000, message: row });
    expect(parseUsageLimitReset('Your quota will reset after 0s.', NOW)).toBeNull();
    // Fractional seconds count whole: "0.5s" is half a second, not nothing.
    expect(parseUsageLimitReset('Your quota will reset after 0.5s.', NOW)).toBe(NOW + 500);
    expect(parseUsageLimitReset('Your quota will reset after 1m2.25s.', NOW)).toBe(NOW + 62_250);
  });
});

describe('hold and resume', () => {
  it('holds until the reset plus grace, and caps an unknown reset', () => {
    const limit = { ptyId: 'p', provider: 'claude' as const, detectedAt: NOW, resetsAt: NOW + 60_000, source: 'hook' as const };
    expect(usageLimitHolds(limit, NOW + 60_000)).toBe(true);
    expect(usageLimitHolds(limit, NOW + 60_000 + USAGE_LIMIT_RESUME_GRACE_MS)).toBe(false);
    const unknown = { ...limit, resetsAt: undefined };
    expect(usageLimitHolds(unknown, NOW + USAGE_LIMIT_UNKNOWN_HOLD_MS - 1)).toBe(true);
    expect(usageLimitHolds(unknown, NOW + USAGE_LIMIT_UNKNOWN_HOLD_MS)).toBe(false);
  });

  it('never resumes unless armed explicitly', () => {
    const limit = { ptyId: 'p', provider: 'codex' as const, detectedAt: NOW, resetsAt: NOW, source: 'screen' as const };
    const later = NOW + USAGE_LIMIT_RESUME_GRACE_MS;
    expect(usageLimitResumeDue(limit, later)).toBe(false);
    expect(usageLimitResumeDue({ ...limit, autoResume: true }, later)).toBe(true);
    expect(usageLimitResumeDue({ ...limit, autoResume: true, resetsAt: undefined }, later)).toBe(false);
  });

  it('formats durations and finds the exhausted window', () => {
    expect(formatResetDuration(4 * 3_600_000 + 42 * 60_000)).toBe('4h 42m');
    expect(formatResetDuration(28 * 3_600_000)).toBe('1d 4h');
    expect(exhaustedWindowResetAt([{ pct: 100, resetsAt: 5 }, { pct: 40, resetsAt: 9 }, { pct: 101, resetsAt: 7 }])).toBe(7);
    expect(exhaustedWindowResetAt([{ pct: 99, resetsAt: 5 }])).toBeNull();
  });
});
