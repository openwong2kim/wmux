// The prompt-ready table's schema: what every row must be for the readers to
// use it safely.

import { describe, expect, it } from 'vitest';
import { isAgentSlug } from '../../agentIdentity';
import { PROMPT_READY_RULES, promptPattern, type PromptReadyRule, type PromptReadyRuleId } from '../promptReady';

const rows = Object.entries(PROMPT_READY_RULES) as [PromptReadyRuleId, PromptReadyRule][];

describe('prompt-ready rules', () => {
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

  it('give every <slug>> prompt line its own agent, anchored to the whole row', () => {
    for (const [id, rule] of rows.filter(([, r]) => r.reader === 'line')) {
      expect(rule.pattern.source, id).toBe(`^${rule.agents[0]}>\\s*$`);
    }
  });

  it('look patterns up by id', () => {
    expect(promptPattern('codex.composer.footer')).toBe(PROMPT_READY_RULES['codex.composer.footer'].pattern);
  });
});
