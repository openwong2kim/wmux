// The identity table's schema: what every row must be for the detector's gates
// to use it safely, and for the native prefilter to keep seeing them.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isAgentSlug } from '../../agentIdentity';
import { IDENTITY_RULES, identityPattern, type IdentityRule, type IdentityRuleId } from '../identity';

const rows = Object.entries(IDENTITY_RULES) as [IdentityRuleId, IdentityRule][];

/** A banner each gate row opens on (the corpus owner feeds). */
const GATE_POSITIVES: Partial<Record<IdentityRuleId, string>> = {
  'claude.gate.banner': 'Claude Code v2.1.172',
  'claude.gate.prompt': '⏵⏵ bypass permissions on (shift+tab to cycle)',
  'openclaude.gate.banner': 'OpenClaude',
  'aider.gate.banner': 'aider v0.86.1',
  'codex.gate.banner': '│ >_ OpenAI Codex (v0.149.1) │',
  'qwen.gate.banner': '│ >_ Qwen Code (v0.26.1) │',
  'gemini.gate.banner': '│ >   Type your message or @path/to/file │',
  'agy.gate.banner': '  ▄▀▀▄        Antigravity CLI 1.2.13',
  'kiro.gate.banner': 'Kiro CLI v0.9.3',
  'kiro.gate.prompt': '▸ ask a question or describe a task ↵',
  'opencode.gate.banner': '\u001b]0;OpenCode\u0007',
  'pi.gate.banner': '\u001b]0;π - proj\u0007',
  'copilot.gate.banner': 'Welcome to GitHub Copilot CLI!',
  'grok.gate.banner': 'Grok 4.6 is here!',
};

/** GATE_HINTS as AgentDetector hands it to the native line scanner. Read from
 *  the source, not imported: the list is not exported and must stay byte for
 *  byte as it is. */
function gateHints(): string[] {
  const source = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'main', 'pty', 'AgentDetector.ts'), 'utf8');
  const list = /const GATE_HINTS: readonly string\[\] = \[([\s\S]*?)\];/.exec(source);
  if (!list) throw new Error('GATE_HINTS not found in AgentDetector.ts');
  return [...list[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

describe('identity rules', () => {
  it('use only the i, m, s and u flags', () => {
    // A g or y flag makes test() stateful (lastIndex), so one shared pattern
    // would answer differently on each call.
    for (const [id, rule] of rows) expect(rule.pattern.flags, id).toMatch(/^[imsu]*$/);
  });

  it('name only registry agents, and an id that starts with one of them and names the reader', () => {
    for (const [id, rule] of rows) {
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

  it('give every gate row a banner it opens on that holds a GATE_HINTS literal, so the native prefilter still sees it', () => {
    const hints = gateHints();
    expect(hints.length).toBeGreaterThan(0);
    const gates = rows.filter(([, rule]) => rule.reader === 'gate').map(([id]) => id);
    expect(Object.keys(GATE_POSITIVES).sort()).toEqual([...gates].sort());
    for (const id of gates) {
      const positive = GATE_POSITIVES[id] as string;
      expect(identityPattern(id).test(positive), id).toBe(true);
      expect(hints.some((hint) => positive.toLowerCase().includes(hint)), id).toBe(true);
    }
  });

  it('look patterns up by id', () => {
    expect(identityPattern('grok.gate.banner')).toBe(IDENTITY_RULES['grok.gate.banner'].pattern);
  });
});
