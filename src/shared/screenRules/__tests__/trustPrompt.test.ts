// The trust-prompt table's schema: what every row must be for the readers to
// use it safely.

import { describe, expect, it } from 'vitest';
import { isAgentSlug } from '../../agentIdentity';
import { TRUST_PROMPT_RULES, trustPattern, type TrustPromptRule, type TrustPromptRuleId } from '../trustPrompt';

const rows = Object.entries(TRUST_PROMPT_RULES) as [TrustPromptRuleId, TrustPromptRule][];

describe('trust-prompt rules', () => {
  it('use only the i, m, s and u flags', () => {
    // A g or y flag makes test() stateful (lastIndex), so one shared pattern
    // would answer differently on each call.
    for (const [id, rule] of rows) expect(rule.pattern.flags, id).toMatch(/^[imsu]*$/);
  });

  it('name only registry agents, and an id that starts with one of them', () => {
    for (const [id, rule] of rows) {
      expect(rule.agents.length, id).toBeGreaterThan(0);
      for (const agent of rule.agents) expect(isAgentSlug(agent), `${id}: ${agent}`).toBe(true);
      expect(rule.agents, id).toContain(id.split('.')[0]);
    }
  });

  it('name the reader and kind in the id', () => {
    for (const [id, rule] of rows) {
      const [, reader, kind] = id.split('.');
      expect(reader, id).toBe(rule.reader);
      if (rule.reader === 'headline') expect(rule.kind, id).toBe('headline');
      else if (rule.reader === 'ready') expect(kind, id).toBe(rule.kind);
    }
  });

  it('hold no pattern twice for the same agent and reader', () => {
    const seen = new Set<string>();
    for (const [id, rule] of rows) {
      for (const agent of rule.agents) {
        const key = `${agent} ${rule.reader} ${rule.pattern.source} ${rule.pattern.flags}`;
        expect(seen.has(key), id).toBe(false);
        seen.add(key);
      }
    }
  });

  it('give a ready reader its question and its end', () => {
    const ready = rows.filter(([, rule]) => rule.reader === 'ready');
    for (const agent of new Set(ready.flatMap(([, rule]) => rule.agents))) {
      const kinds = ready.filter(([, rule]) => rule.agents.includes(agent)).map(([, rule]) => rule.kind).sort();
      expect(kinds, agent).toEqual(['end', 'question']);
    }
  });

  it('look patterns up by id', () => {
    expect(trustPattern('codex.screen.footer')).toBe(TRUST_PROMPT_RULES['codex.screen.footer'].pattern);
  });
});
