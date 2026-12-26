// Updating screen rules: only a whole, signed, newer and harmless update gets
// in, and everything else leaves the rules in force as they were.
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentDetector } from '../../../main/pty/AgentDetector';
import type { AgentSlug } from '../../agentIdentity';
import { CodexProviderWaitScanner } from '../../providerWait';
import { APPROVAL_RULES, approvalPattern } from '../approval';
import { IDENTITY_RULES } from '../identity';
import { SCREEN_RULES_KEYS, SCREEN_RULES_URL } from '../remote';
import {
  fetchScreenRules, followScreenRules, loadScreenRules, patternsAreFast, SCREEN_RULES_FILE_NAME, SIGNED_MAX_BYTES, signedBytes, startScreenRulesFetch, verifySignedScreenRules,
} from '../signedUpdate';
import { SPINNER_RULES } from '../spinner';
import { SCREEN_RULES_FILE, type ScreenRuleData } from '../table';
import { TRUST_PROMPT_RULES } from '../trustPrompt';
import { applyScreenRules, parseScreenRulesUpdate, SCREEN_RULE_SAMPLES, screenRulesRevision, screenRulesUpdated, updatable, type ScreenRulesUpdate } from '../update';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const KEYS = { test: (publicKey.export({ format: 'jwk' }) as { x: string }).x };
const BUNDLED = SCREEN_RULES_FILE.revision;
const RULE = 'approval/codex.line.runCommand';
const NEW_ROW = 'Shall I run the following command?';
const OLD_ROW = 'Would you like to run the following command?';
const NEW_RULE = { add: '^\\s*Shall I run the following command\\?\\s*$', match: [NEW_ROW], skip: ['Shall I run it?'] };
const updateOf = (revision = BUNDLED + 1, rules: ScreenRulesUpdate['rules'] = { [RULE]: NEW_RULE }): ScreenRulesUpdate => ({ schema: 1, revision, rules });
const signedText = (update: unknown, key: KeyObject = privateKey, id = 'test'): string => {
  const payload = JSON.stringify(update);
  return JSON.stringify({ key: id, signature: sign(null, signedBytes(payload), key).toString('base64'), payload });
};

let dir: string;
const file = () => path.join(dir, SCREEN_RULES_FILE_NAME);
const log = vi.fn();
const options = () => ({ dir, log, keys: KEYS });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-rules-')); log.mockClear(); });
afterEach(() => { applyScreenRules(null); fs.rmSync(dir, { recursive: true, force: true }); });

describe('remote updates', () => {
  it('are off: no key, no address, and so nothing read, watched or asked for', async () => {
    expect(SCREEN_RULES_KEYS).toEqual({});
    expect(SCREEN_RULES_URL).toBeNull();
    fs.writeFileSync(file(), signedText(updateOf()));
    const watch = vi.spyOn(fs, 'watchFile');
    const read = vi.spyOn(fs, 'readFileSync');
    const ask = vi.fn();
    vi.useFakeTimers();
    try {
      followScreenRules({ dir, log })();
      startScreenRulesFetch({ dir, log, fetch: ask })();
      startScreenRulesFetch({ dir, log, fetch: ask, url: 'https://example.test/rules' });
      startScreenRulesFetch({ ...options(), fetch: ask });
      await vi.advanceTimersByTimeAsync(24 * 3_600_000);
      expect(watch).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
      expect(screenRulesUpdated()).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});

describe('a signed update', () => {
  it('is taken from a listed key only, and only as it was signed', () => {
    const good = signedText(updateOf());
    expect(verifySignedScreenRules(good, KEYS)).toMatchObject({ ok: true });
    const other = generateKeyPairSync('ed25519').privateKey;
    const parts = JSON.parse(good) as { key: string; signature: string; payload: string };
    const cases: Array<[string, string]> = [
      [signedText(updateOf(), other), 'has a signature that does not hold'],
      [signedText(updateOf(), privateKey, 'someone'), 'is signed by an unknown key'],
      [signedText(updateOf(), privateKey, 'toString'), 'is signed by an unknown key'],
      [JSON.stringify({ ...parts, payload: parts.payload.replace('Shall', 'Could') }), 'has a signature that does not hold'],
      [JSON.stringify({ ...parts, signature: '' }), 'has a signature that does not hold'],
      // The same key over the bare text: signed for something else.
      [JSON.stringify({ ...parts, signature: sign(null, Buffer.from(parts.payload), privateKey).toString('base64') }), 'has a signature that does not hold'],
      [JSON.stringify(updateOf()), 'is not a signed update'],
      ['null', 'is not a signed update'],
      ['{', 'is not JSON'],
      [' '.repeat(SIGNED_MAX_BYTES + 1), 'is too large'],
    ];
    for (const [text, reason] of cases) expect(verifySignedScreenRules(text, KEYS), reason).toEqual({ ok: false, reason });
  });

  it('is refused whole for one bad rule', () => {
    const one = (rule: unknown, key = RULE) => parseScreenRulesUpdate({ schema: 1, revision: 9, rules: { 'approval/codex.line.makeEdits': { add: '^New edits\\?$', match: ['New edits?'] }, [key]: rule } });
    const cases: Array<[ReturnType<typeof one>, RegExp]> = [
      [one({ ...NEW_RULE, add: '(?:a+)+b' }), /repeats a group/],
      [one({ ...NEW_RULE, add: '(' }), /not a valid pattern/],
      [one({ ...NEW_RULE, add: `${NEW_RULE.add}|X(?<=Qa*a*X)Y` }), /repeats inside a lookbehind/],
      [one({ ...NEW_RULE, add: `${NEW_RULE.add}|X(?<!Qa+X)Y` }), /repeats inside a lookbehind/],
      [one({ ...NEW_RULE, flags: 'i' }), /unknown field/],
      [one({ pattern: NEW_RULE.add, match: [NEW_ROW] }), /unknown field/],
      [one({ match: [NEW_ROW] }), /adds no pattern/],
      [one({ ...NEW_RULE, match: ['something else'] }), /does not match its own example/],
      [one({ ...NEW_RULE, match: [] }), /example rows/],
      [one({ ...NEW_RULE, skip: [NEW_ROW] }), /matches a row it must not/],
      [one({ add: '\\S', match: ['x'] }), /matches a row it must not/],
      // A running row taken for a question.
      [one({ ...NEW_RULE, add: `${NEW_RULE.add}|^• ` }), /matches a row of another rule: "• Working/],
      [one({ ...NEW_RULE, run: 'x' }), /unknown field/],
      [one(NEW_RULE, 'approval/none.such'), /unknown rule/],
      [one(NEW_RULE, 'approval/__proto__'), /unknown rule/],
      [one(NEW_RULE, 'constructor/name'), /unknown rule/],
      [parseScreenRulesUpdate({ ...updateOf(), schema: 2 }), /schema/],
      [parseScreenRulesUpdate({ ...updateOf(), extra: 1 }), /unknown field/],
      [parseScreenRulesUpdate({ schema: 1, revision: 1.5, rules: {} }), /revision/],
    ];
    for (const [result, reason] of cases) {
      expect(result.ok, String(reason)).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(reason);
    }
  });

  it.each([
    ['takes part in when wmux types or presses a key', [
      'promptReady/claude.composer.empty', 'promptReady/codex.composer.prompt', 'promptReady/gemini.watch.composer', 'approval/claude.onScreen.choiceRow',
      'approval/claude.screenReader.yesNoRow', 'approval/codex.screen.question', 'trustPrompt/claude.screen.footer', 'trustPrompt/codex.headline',
      // Stop and Rewind.
      'spinner/claude.gate.running', 'spinner/claude.gate.stopHook', 'spinner/codex.gate.running',
      // Read as `waiting`, on which a queued prompt is typed.
      'promptReady/codex.line.prompt', 'promptReady/gemini.line.prompt', 'promptReady/aider.line.prompt', 'promptReady/opencode.line.prompt', 'promptReady/copilot.line.prompt',
    ]],
    ['an update alone would not repair', [
      'identity/claude.gate.prompt', 'identity/kiro.gate.banner', 'identity/grok.chrome.release',
      'approval/claude.line.proceed', 'approval/claude.line.editQuestion', 'approval/claude.line.editVerb',
      'trustPrompt/claude.ready.question', 'trustPrompt/codex.ready.end', 'trustPrompt/qwen.ready.question', 'trustPrompt/gemini.ready.end', 'trustPrompt/pi.ready.question',
    ]],
  ])('cannot change a rule that %s', (_name, keys) => {
    for (const key of keys) {
      expect(updatable(key), key).toBe(false);
      expect(parseScreenRulesUpdate(updateOf(9, { [key]: { add: '^zq$', match: ['zq'] } })), key).toMatchObject({ ok: false, reason: `${key} is changed only by a release` });
    }
  });

  it('is stopped when its patterns are slow, though their shape is allowed', () => {
    const slow = updateOf(9, { [RULE]: { add: `${NEW_RULE.add}|^(?:${Array.from({ length: 14 }, (_, i) => `[ax]*[bx]*${i}!`).join('|')})`, match: [NEW_ROW] } });
    expect(parseScreenRulesUpdate(slow)).toMatchObject({ ok: true });
    const from = performance.now();
    expect(patternsAreFast(slow)).toBe(false);
    expect(performance.now() - from).toBeLessThan(10_000);
    expect(verifySignedScreenRules(signedText(slow), KEYS)).toEqual({ ok: false, reason: 'has a pattern that is too slow' });
    expect(patternsAreFast(updateOf())).toBe(true);
  });
});

describe('the rules in force', () => {
  it('follow the file, and go back to the bundled ones without it', () => {
    const was = { source: APPROVAL_RULES['codex.line.runCommand'].pattern.source, flags: APPROVAL_RULES['codex.line.runCommand'].pattern.flags };
    const held = approvalPattern('codex.line.runCommand');
    fs.writeFileSync(file(), signedText(updateOf()));
    loadScreenRules(options());
    expect(screenRulesRevision()).toBe(BUNDLED + 1);
    // The object a reader took at startup has the new pattern.
    expect(held.test(NEW_ROW)).toBe(true);
    expect(held.test(OLD_ROW)).toBe(true);
    expect(held.source).toBe(`${was.source}|${NEW_RULE.add}`);
    // A higher revision replaces all of it, not only what it names.
    fs.writeFileSync(file(), signedText(updateOf(BUNDLED + 2, {})));
    loadScreenRules(options());
    expect(screenRulesRevision()).toBe(BUNDLED + 2);
    expect({ source: held.source, flags: held.flags }).toEqual(was);
    fs.rmSync(file());
    loadScreenRules(options());
    expect(screenRulesRevision()).toBe(BUNDLED);
    expect(screenRulesUpdated()).toBe(false);
  });

  it('stay when the file turns bad or older, and are the bundled ones when it starts bad', () => {
    fs.writeFileSync(file(), 'junk');
    loadScreenRules(options());
    expect(screenRulesRevision()).toBe(BUNDLED);
    fs.writeFileSync(file(), signedText(updateOf(BUNDLED + 2)));
    loadScreenRules(options());
    for (const text of ['junk', signedText(updateOf(BUNDLED + 1, {})), signedText({ schema: 1, revision: BUNDLED + 3, rules: { x: 1 } })]) {
      fs.writeFileSync(file(), text);
      loadScreenRules(options());
      expect(screenRulesRevision()).toBe(BUNDLED + 2);
      expect(approvalPattern('codex.line.runCommand').test(NEW_ROW)).toBe(true);
    }
  });

  it('stay when the file cannot be read for now, and a fetch does not replace it then', async () => {
    fs.writeFileSync(file(), signedText(updateOf()));
    loadScreenRules(options());
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }); });
    try {
      loadScreenRules(options());
      expect(screenRulesRevision()).toBe(BUNDLED + 1);
      expect(log).toHaveBeenLastCalledWith('warn', expect.stringContaining('cannot be read'));
      const newer = async () => new Response(signedText(updateOf(BUNDLED + 2)));
      expect(await fetchScreenRules({ ...options(), url: 'https://example.com/r.json', fetch: newer })).toBe('failed');
    } finally {
      read.mockRestore();
    }
    loadScreenRules(options());
    expect(screenRulesRevision()).toBe(BUNDLED + 1);
  });

  it('are the bundled ones when the app is as new as the update', () => {
    expect(applyScreenRules(updateOf(BUNDLED))).toBe(BUNDLED);
    expect(approvalPattern('codex.line.runCommand').test(NEW_ROW)).toBe(false);
  });

  it('leave a question that was being drawn when they changed to be found', () => {
    const det = new AgentDetector();
    det.seedTrustedIdentity('pi', det.getIdentityEpoch());
    det.feed('Trust project fol');
    // As a detector with the native row scan stands: the scan has the hint tail, the detector the unfinished row.
    Object.assign(det, { hintTail: { tail: '', open: '', openLength: 0 }, lineScan: { scanner: {}, failed: () => undefined } });
    applyScreenRules(updateOf());
    det.feed('der?\r\nescape/ctrl+c cancel\r\n');
    expect(det.takeApprovalRecheckRequest()).toBe(true);
  });

  it('reach a detector that was already running, and one made after', () => {
    const statuses = (det: AgentDetector) => {
      const seen: string[] = [];
      det.onEvent((event) => seen.push(event.status));
      return seen;
    };
    const codex = () => {
      const det = new AgentDetector();
      det.seedTrustedIdentity('codex', det.getIdentityEpoch());
      return det;
    };
    const running = codex();
    const before = statuses(running);
    running.feed(`${NEW_ROW}\r\n`);
    expect(before).toEqual([]);
    applyScreenRules(updateOf());
    running.feed(`${NEW_ROW}\r\n`);
    expect(before).toEqual(['awaiting_input']);
    const later = codex();
    const after = statuses(later);
    later.feed(`${NEW_ROW}\r\n`);
    expect(after).toEqual(['awaiting_input']);
  });
});

describe('a rule an update may change', () => {
  const open = (Object.entries(SCREEN_RULES_FILE.tables) as [string, Record<string, ScreenRuleData>][])
    .flatMap(([table, rules]) => Object.entries(rules).map(([id, rule]) => ({ key: `${table}/${id}`, table, slug: rule.agents[0] as AgentSlug, rule })))
    .filter(({ key }) => updatable(key));
  const NOVEL = 'Zanzibar quokkas are here';
  /** The rule with one more wording, as an update would have it. */
  const widened = (keys: string[]) => updateOf(9, Object.fromEntries(open.filter(({ key }) => keys.includes(key))
      .map(({ key }) => [key, { add: `^\\s*${NOVEL}$`, match: [NOVEL] }])));

  it('has rows of its own, and each reads as it did before', () => {
    expect(open.map(({ key }) => key).sort()).toEqual(Object.keys(SCREEN_RULE_SAMPLES).sort());
    for (const { key, rule } of open) {
      expect(SCREEN_RULE_SAMPLES[key].length, key).toBeGreaterThan(0);
      for (const row of SCREEN_RULE_SAMPLES[key]) expect(new RegExp(rule.pattern, rule.flags).test(row), `${key}: ${row}`).toBe(true);
    }
  });

  it('keeps everything it read, whatever an update adds', () => {
    for (const { key, rule } of open) {
      const id = key.slice(key.indexOf('/') + 1);
      applyScreenRules(updateOf(9, { [key]: { add: '^never$', match: ['never'] } }));
      const { pattern } = { ...APPROVAL_RULES, ...IDENTITY_RULES, ...SPINNER_RULES, ...TRUST_PROMPT_RULES }[id as keyof typeof APPROVAL_RULES];
      expect(pattern.source, key).toBe(`${rule.pattern}|^never$`);
      expect(pattern.flags, key).toBe(rule.flags ?? '');
      for (const row of SCREEN_RULE_SAMPLES[key]) expect(pattern.test(row), `${key}: ${row}`).toBe(true);
    }
  });

  // An update that is taken and does nothing would leave its author sure of a fix.
  it.each(open)('is followed by its reader: $key', ({ key, slug, rule }) => {
    const feed = (det: AgentDetector) => {
      const seen: string[] = [];
      det.onEvent((event) => seen.push(`${event.agent} ${event.status}`));
      det.feed(`\r\n${NOVEL}\r\n\u001b[?2026l`);
      return seen;
    };
    /** What a new wording does, before and after the update. */
    const read = (): unknown => {
      if (rule.reader === 'wait') {
        const scanner = new CodexProviderWaitScanner();
        for (const row of ['• Reconnecting... 2/5 (12s • esc to interrupt)', '└ stream disconnected before completion']) scanner.feed(row);
        return scanner.feed(NOVEL);
      }
      const det = new AgentDetector();
      if (rule.reader === 'line') det.seedTrustedIdentity(slug, det.getIdentityEpoch());
      return feed(det);
    };
    const before = read();
    // The banner gate and the closer look behind it are two rules: a new banner needs both.
    const others = key.endsWith('.gate.banner') ? open.filter((o) => o.slug === slug && o.rule.reader === 'chrome').map((o) => o.key) : [`identity/${slug}.gate.banner`];
    const update = widened(rule.reader === 'line' || rule.reader === 'wait' ? [key] : [key, ...others]);
    expect(parseScreenRulesUpdate(update)).toMatchObject({ ok: true });
    applyScreenRules(update);
    expect(read()).not.toEqual(before);
  });
});

describe('fetching', () => {
  const answer = (text: string, status = 200) => vi.fn(async () => new Response(text, { status }));
  const get = (fetch: ReturnType<typeof answer>, url = 'https://example.test/rules') => fetchScreenRules({ ...options(), url, fetch });

  it('keeps a newer signed update, and only that', async () => {
    const newer = signedText(updateOf(BUNDLED + 2));
    expect(await get(answer(newer))).toBe('kept');
    expect(fs.readFileSync(file(), 'utf8')).toBe(newer);
    // The same or an older one, still rightly signed, never replaces it.
    expect(await get(answer(newer))).toBe('current');
    expect(await get(answer(signedText(updateOf(BUNDLED + 1))))).toBe('current');
    expect(await get(answer(signedText(updateOf(BUNDLED + 3), generateKeyPairSync('ed25519').privateKey)))).toBe('refused');
    expect(await get(answer('x'.repeat(SIGNED_MAX_BYTES + 1)))).toBe('refused');
    expect(await get(answer('gone', 404))).toBe('failed');
    expect(await get(vi.fn(async () => { throw new Error('offline'); }))).toBe('failed');
    expect(fs.readFileSync(file(), 'utf8')).toBe(newer);
    expect(fs.readdirSync(dir)).toEqual([SCREEN_RULES_FILE_NAME]);
  });

  it('asks over https and follows no redirect', async () => {
    const ask = answer(signedText(updateOf()));
    expect(await get(ask, 'http://example.test/rules')).toBe('refused');
    expect(ask).not.toHaveBeenCalled();
    await get(ask);
    expect(ask).toHaveBeenCalledWith('https://example.test/rules', expect.objectContaining({ redirect: 'error' }));
  });
});
