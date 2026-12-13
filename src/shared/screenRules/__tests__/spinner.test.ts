// The spinner table's schema: what every row must be for the readers to use
// it safely.

import { describe, expect, it } from 'vitest';
import { isAgentSlug } from '../../agentIdentity';
import { SPINNER_RULES, spinnerPattern, type SpinnerRule, type SpinnerRuleId } from '../spinner';

const rows = Object.entries(SPINNER_RULES) as [SpinnerRuleId, SpinnerRule][];

describe('spinner rules', () => {
  it('use only the i, m, s and u flags', () => {
    // A g or y flag makes test() stateful (lastIndex), so one shared pattern
    // would answer differently on each call.
    for (const [id, rule] of rows) expect(rule.pattern.flags, id).toMatch(/^[imsu]*$/);
  });

  it('name only registry agents, and an id that starts with one of them and names the reader', () => {
    for (const [id, rule] of rows) {
      expect(rule.agents.length, id).toBeGreaterThan(0);
      for (const agent of rule.agents) expect(isAgentSlug(agent), `${id}: ${agent}`).toBe(true);
      const [agent, reader] = id.split('.');
      expect(rule.agents, id).toContain(agent);
      expect(reader, id).toBe(rule.reader);
    }
  });

  it('hold no pattern twice, for any agent or reader', () => {
    const seen = new Set<string>();
    for (const [id, rule] of rows) {
      const key = `${rule.pattern.source} ${rule.pattern.flags}`;
      expect(seen.has(key), id).toBe(false);
      seen.add(key);
    }
  });

  it('look patterns up by id', () => {
    expect(spinnerPattern('codex.gate.running')).toBe(SPINNER_RULES['codex.gate.running'].pattern);
  });
});
