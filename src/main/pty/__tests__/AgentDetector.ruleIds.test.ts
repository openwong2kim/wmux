// Every detector pattern row carries a stable rule id, and each event reports
// the id of the row (or the fixed emit site) that produced it (#1904).
import { describe, it, expect } from 'vitest';
import { AgentDetector, DETECTOR_PATTERN_RULES, type AgentEvent, type AgentEventMeta } from '../AgentDetector';
import { APPROVAL_RULES } from '../../../shared/screenRules/approval';
import { IDENTITY_RULES } from '../../../shared/screenRules/identity';
import { PROMPT_READY_RULES } from '../../../shared/screenRules/promptReady';
import { SPINNER_RULES } from '../../../shared/screenRules/spinner';
import { TRUST_PROMPT_RULES } from '../../../shared/screenRules/trustPrompt';

const TABLES: Record<string, { pattern: RegExp }> = {
  ...APPROVAL_RULES, ...IDENTITY_RULES, ...PROMPT_READY_RULES, ...SPINNER_RULES, ...TRUST_PROMPT_RULES,
};

describe('detector rule ids', () => {
  it('covers every row once per profile', () => {
    expect(DETECTOR_PATTERN_RULES.length).toBe(32);
    const bySlug = new Map<string, string[]>();
    for (const row of DETECTOR_PATTERN_RULES) bySlug.set(row.slug, [...bySlug.get(row.slug) ?? [], row.rule]);
    for (const [, rules] of bySlug) expect(new Set(rules).size).toBe(rules.length);
  });

  it('names a table row by its table key, and any other row as its own', () => {
    for (const row of DETECTOR_PATTERN_RULES) {
      const table = TABLES[row.rule];
      if (table) expect(row.regex).toBe(table.pattern);
      else expect(row.rule.startsWith(`${row.slug}.detector.`)).toBe(true);
    }
    // And a table pattern used by a row is never relabelled with another id.
    for (const row of DETECTOR_PATTERN_RULES) {
      const key = Object.keys(TABLES).find((k) => TABLES[k].pattern === row.regex);
      if (key) expect(row.rule).toBe(key);
    }
  });

  it('passes the row id and its static message beside the event', () => {
    const det = new AgentDetector();
    const seen: [AgentEvent, AgentEventMeta][] = [];
    const plain: AgentEvent[] = [];
    det.onEvent((...args: unknown[]) => { expect(args).toHaveLength(1); plain.push(args[0] as AgentEvent); });
    det.onEventWithMeta((e, m) => { expect(m).toBeDefined(); if (m) seen.push([e, m]); });
    det.feed('Claude Code v2.1.172\n');
    det.feed('  bypass permissions on\n');
    det.feed('\r\n Allow tool use for Bash?\u001b[K\r\n');
    expect(seen.map(([e, m]) => [e.status, m.rule, m.label])).toEqual([
      ['running', 'detector.gateOpened', 'Agent started'],
      ['waiting', 'claude.detector.bypassFooter', 'Ready for input'],
      ['awaiting_input', 'claude.line.allowTool', 'Tool approval requested'],
    ]);
    // A plain listener gets the event alone, as before.
    expect(plain).toEqual(seen.map(([e]) => e));
  });

  it('a function unsubscribed from onEventWithMeta and registered again with onEvent gets the event alone', () => {
    const det = new AgentDetector();
    const args: number[] = [];
    const fn = (...a: unknown[]) => { args.push(a.length); };
    det.onEventWithMeta(fn)();
    det.onEvent(fn);
    det.feed('Claude Code v2.1.172\n');
    det.feed('  bypass permissions on\n');
    expect(args.length).toBeGreaterThan(0);
    expect(new Set(args)).toEqual(new Set([1]));
  });
});
