// rules.json as a whole: every row is one its reader can use, and what a program
// prints cannot make one cost more than a few times a plain search.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isAgentSlug } from '../../agentIdentity';
import { patternProblem, worstRows, ROW_MAX_LENGTH } from '../patternCost';
import { SCREEN_RULES_FILE, type ScreenRuleData, type ScreenRuleTable } from '../table';

/** Each table's readers and kinds: the unions of its own module. */
const ALLOWED: Record<ScreenRuleTable, { readers: string[]; kinds: string[] }> = {
  approval: { readers: ['line', 'screen', 'onScreen', 'screenReader'], kinds: ['question', 'end', 'rule', 'prompt', 'option', 'key', 'transcript'] },
  identity: { readers: ['gate', 'chrome'], kinds: ['banner', 'prompt', 'title', 'footer', 'hint'] },
  promptReady: { readers: ['line', 'composer', 'watch'], kinds: ['prompt', 'empty', 'rule', 'continuation', 'footer', 'hint', 'composer'] },
  spinner: { readers: ['line', 'gate', 'wait'], kinds: ['running', 'ending'] },
  trustPrompt: { readers: ['ready', 'line', 'chrome', 'screen', 'headline'], kinds: ['question', 'end', 'footer', 'headline'] },
};
/** The file's revision, with a digest of what the readers get from it. */
const REVISION = { revision: 1, digest: '6902937362091dcf' };

const rows = (Object.entries(SCREEN_RULES_FILE.tables) as [ScreenRuleTable, Record<string, ScreenRuleData>][])
  .flatMap(([table, rules]) => Object.entries(rules).map(([id, rule]) => ({ table, id, rule })));

describe('screen rules file', () => {
  it('holds rows their readers can use', () => {
    expect(SCREEN_RULES_FILE.schema).toBe(1);
    expect(Object.keys(SCREEN_RULES_FILE.tables).sort()).toEqual(Object.keys(ALLOWED).sort());
    for (const { table, id, rule } of rows) {
      const name = `${table}/${id}`;
      expect(Object.keys(rule).filter((key) => !['agents', 'reader', 'kind', 'pattern', 'flags', 'note'].includes(key)), name).toEqual([]);
      expect(ALLOWED[table].readers, name).toContain(rule.reader);
      expect(ALLOWED[table].kinds, name).toContain(rule.kind);
      expect(rule.agents.length, name).toBeGreaterThan(0);
      for (const agent of rule.agents) expect(isAgentSlug(agent), `${name}: ${agent}`).toBe(true);
      expect(rule.agents, name).toContain(id.split('.')[0]);
    }
  });

  it('raises its revision with every change to a rule', () => {
    const digest = createHash('sha256')
      .update(JSON.stringify(rows.map(({ table, id, rule }) => [table, id, rule.agents, rule.reader, rule.kind, rule.pattern, rule.flags ?? ''])))
      .digest('hex').slice(0, 16);
    // A rule changed: raise `revision` in rules.json, then record both here.
    expect({ revision: SCREEN_RULES_FILE.revision, digest }).toEqual(REVISION);
  });

  it('holds only patterns of a bounded shape', () => {
    for (const { table, id, rule } of rows) expect(patternProblem(rule.pattern, rule.flags), `${table}/${id}`).toBeNull();
  });

  it('reads the slowest rows it can be given about as fast as a plain unanchored run', () => {
    // The quickest of three: a busy machine is not a slow pattern.
    const time = (re: RegExp, row: string): number => Math.min(...[0, 1, 2].map(() => {
      const from = performance.now();
      re.test(row);
      return performance.now() - from;
    }));
    // Retried from every character of a full-length row: what a rule with one such run costs, on this machine.
    const plain = time(/[ab]+c/, `${'a'.repeat(ROW_MAX_LENGTH - 1)}\u0000`);
    const slow: string[] = [];
    for (const { table, id, rule } of rows) {
      const re = new RegExp(rule.pattern, rule.flags);
      for (const row of worstRows(rule.pattern)) {
        expect(row.length).toBeLessThanOrEqual(ROW_MAX_LENGTH);
        const took = time(re, row);
        if (took > 3 * plain) slow.push(`${table}/${id}: ${(took / plain).toFixed(1)}x on ${JSON.stringify(row.slice(0, 40))}`);
      }
    }
    expect(slow).toEqual([]);
  });
});

describe('patternProblem', () => {
  it.each([
    ['(?:a+)+b', 'repeats a group'],
    ['(?:a|a)*b', 'repeats a group'],
    ['(?:\\s*x){2,}', 'repeats a group'],
    ['^(foo)$', 'has a capture group'],
    ['(?<name>foo)', 'uses a named group or modifier'],
    ['x\\1', 'uses a backreference'],
    ['x\\p{L}', 'uses a Unicode property'],
    ['a{1,5000}', 'repeats more than 1000 times'],
    ['x' + 'a*'.repeat(40), 'has more than 32 open repeats'],
    ['x'.repeat(600), 'must be 1 to 512 characters'],
    ['', 'must be 1 to 512 characters'],
    ['a(', 'is not a valid pattern'],
    ['\\s*', 'matches an empty row'],
  ])('refuses %s', (source, problem) => {
    expect(patternProblem(source)).toBe(problem);
  });

  it('refuses a flag that keeps state between calls', () => {
    for (const flags of ['g', 'y', 'ig', 'ii', 'd']) expect(patternProblem('foo', flags)).toBe('may only use the i, m and s flags');
    for (const flags of ['', 'i', 'im', 'ims']) expect(patternProblem('foo', flags)).toBeNull();
  });

  it('allows the shapes the readers need', () => {
    for (const source of ['^[\\s│]*Do\\s*you\\?$', '(?<=\\(\\d+[smh]\\b[^()]*)·', '^─{8,}$', '(?:a+|b{2,10})?c', '[\\](*+]x', '\\x1b\\]0;[^\\x07]*x']) {
      expect(patternProblem(source), source).toBeNull();
    }
  });

  it('builds rows that make an allowed but slow pattern show it', () => {
    const slow = 'x\\s*\\s*\\s*y';
    expect(patternProblem(slow)).toBeNull();
    const time = (source: string): number => Math.max(...worstRows(source, 1_500).map((row) => {
      const from = performance.now();
      new RegExp(source).test(row);
      return performance.now() - from;
    }));
    expect(time(slow)).toBeGreaterThan(20 * time('x\\s*y'));
  });
});
