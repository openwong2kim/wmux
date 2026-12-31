import { afterEach, describe, expect, it } from 'vitest';
import { doneMeansMissing, doneMeansNote, parseDoneMeans, withDoneMeans } from '../doneMeans';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../secretRedaction';
import { sanitizeTaskCriteria } from '../../../shared/nonCodeTaskEvidence';
import { FANOUT_PROMPT_MAX_BYTES } from '../../../shared/workTask';
import { BOT_FANOUT_PRESETS } from '../../worktask/botFanoutPresets';

afterEach(() => __resetRedactedSecretsForTesting());

describe('parseDoneMeans', () => {
  it('reads one text per title, each line one check, bullets and blank lines dropped', () => {
    expect(parseDoneMeans(['- It  saves\r\n\n* It loads', 'The gate passes'], 2)).toEqual({ criteria: [['It saves', 'It loads'], ['The gate passes']] });
  });

  it('refuses what the ledger would cut, and says the limits with an example', () => {
    const long = parseDoneMeans(['x'.repeat(201)], 1);
    const many = parseDoneMeans([Array.from({ length: 9 }, (_, i) => `c${i}`).join('\n')], 1);
    for (const r of [long, many, parseDoneMeans('x', 1), parseDoneMeans([1], 1), parseDoneMeans(['a'], 2), parseDoneMeans([' \n'], 1)]) {
      expect((r as { error: string }).error).toMatch(/at most 8 lines of 200 characters\. For example: \["/);
    }
    // At the limits it is kept whole.
    const full = parseDoneMeans([Array.from({ length: 8 }, () => 'y'.repeat(200)).join('\n')], 1) as { criteria: string[][] };
    expect(sanitizeTaskCriteria(full.criteria[0])).toEqual(full.criteria[0]);
  });

  it('refuses a key and characters that do not show, and masks a stored secret', () => {
    expect((parseDoneMeans(['uses ghp_abcdefghijklmnopqrstuvwxyz0123456789'], 1) as { error: string }).error).toContain('holds a key');
    for (const bad of ['a\u202eb', 'a\u200bb', 'a\u0007b']) expect((parseDoneMeans([bad], 1) as { error: string }).error).toContain('do not show');
    setRedactedSecrets([{ name: 'SHOP', value: 'shop-value-123456' }]);
    expect(JSON.stringify(parseDoneMeans(['signs in with shop-value-123456'], 1))).not.toContain('shop-value-123456');
    expect(JSON.stringify(parseDoneMeans(['signs in with shop-value-\n123456'], 1))).not.toMatch(/shop-value-|123456/);
  });
});

it('the worker is told the outcomes its preset allows stay valid, and how much its summary keeps', () => {
  const note = doneMeansNote(['a']);
  expect(note).toContain('no-repro, no-drift, an answered question');
  expect(note).toContain('keeps 2048 bytes');
});

it('a missing one is asked for with exactly what to send', () => {
  const text = doneMeansMissing('repro', 2);
  expect(text).toContain('Send the same call again, with the same idempotency_key, and done_means, an array of 2: one text per title');
  expect(text).toContain('For example: ["A new test fails without the change and passes with it\\nThe settings page still saves"]');
});

it('the preset\'s own lines are left out of a prompt with no room for them; given ones never are', () => {
  const near = 'x'.repeat(FANOUT_PROMPT_MAX_BYTES - 40);
  expect(withDoneMeans('', ['short', near], [['a'], ['b']], true)).toEqual([`short\n\n${doneMeansNote(['a'])}`, near]);
  expect(withDoneMeans('', [near], [['b']])[0]).toContain('## Done means');
});

it('each code preset has lines the ledger keeps whole; verify and research have none', () => {
  for (const name of ['default', 'repro', 'maintain'] as const) expect(sanitizeTaskCriteria(BOT_FANOUT_PRESETS[name].criteria)).toEqual(BOT_FANOUT_PRESETS[name].criteria);
  expect(BOT_FANOUT_PRESETS.verify.criteria ?? BOT_FANOUT_PRESETS.research.criteria).toBeUndefined();
});
