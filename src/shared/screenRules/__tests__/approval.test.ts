// The approval table's schema: what every row must be for the readers on the
// keystroke path to use it safely.

import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AgentDetector, DETECTOR_PROFILE_SLUGS } from '../../../main/pty/AgentDetector';
import { isAgentSlug } from '../../agentIdentity';
import { APPROVAL_RULES, approvalPattern, type ApprovalRule, type ApprovalRuleId } from '../approval';
import { APPROVAL_ORIGINALS } from '../../../main/pty/__tests__/approvalOriginals';

const rows = Object.entries(APPROVAL_RULES) as [ApprovalRuleId, ApprovalRule][];

describe('approval rules', () => {
  it('use only the i, m, s and u flags', () => {
    // A g or y flag makes test() stateful (lastIndex), so one shared pattern
    // would answer differently on each call.
    for (const [id, rule] of rows) expect(rule.pattern.flags, id).toMatch(/^[imsu]*$/);
  });

  it('carry no capture group, so the detector reports each row\'s own message', () => {
    for (const [id, rule] of rows) expect(new RegExp(`${rule.pattern.source}|`).exec('')?.length, id).toBe(1);
  });

  it('name only registry agents, and an id that starts with one of them and names the reader', () => {
    for (const [id, rule] of rows) {
      for (const agent of rule.agents) expect(isAgentSlug(agent), `${id}: ${agent}`).toBe(true);
      const [agent, reader] = id.split('.');
      expect(rule.agents, id).toContain(agent);
      expect(reader, id).toBe(rule.reader);
    }
  });

  it('hold exactly the patterns the readers had, source and flags, no more and no fewer', () => {
    const table = rows.map(([id, rule]) => `${id} ${rule.pattern.source} ${rule.pattern.flags}`).sort();
    // Written another way since, to match the same rows in time linear in the row (rules.test.ts).
    const rewritten: Record<string, RegExp> = { 'qwen.line.waiting': /Waiting(?<=^[⠀-⣿]\s*Waiting)\s*for\s*user\s*confirmation\.\.\.$/ };
    const originals = APPROVAL_ORIGINALS.map((o) => ({ ...o, pattern: rewritten[o.id] ?? o.pattern })).map((o) => `${o.id} ${o.pattern.source} ${o.pattern.flags}`).sort();
    expect(table).toEqual(originals);
  });

  it('left none of the original literals behind in the readers they came from', () => {
    const root = path.resolve(__dirname, '..', '..', '..', '..');
    for (const o of APPROVAL_ORIGINALS) {
      const file = o.from.split(':')[0];
      expect(fs.readFileSync(path.join(root, file), 'utf8').includes(String(o.pattern)), o.id).toBe(false);
    }
  });

  it('is a frozen module that imports only the rule data, so it is in no import cycle', () => {
    expect(Object.isFrozen(APPROVAL_RULES)).toBe(true);
    const valueImports = (file: string): string[] => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8').split(/\r?\n/)
      .filter((l) => l.startsWith('import ') && !l.startsWith('import type ')).map((l) => l.replace(/^.* from /, ''));
    expect(valueImports('approval.ts')).toEqual(["'./table';"]);
    expect(valueImports('table.ts')).toEqual(["'./rules.json';"]);
    for (const [id, rule] of rows) expect(rule.pattern, id).toBeInstanceOf(RegExp);
  });

  it('leave no detector pattern undefined at load: a row that matches nothing reports nothing on any profile', () => {
    // `'x'.match(undefined)` matches, so an import cycle that left a profile's
    // regex undefined would report on every line.
    for (const slug of DETECTOR_PROFILE_SLUGS) {
      const det = new AgentDetector();
      const events = vi.fn();
      det.seedTrustedIdentity(slug, det.getIdentityEpoch());
      det.onEvent(events);
      det.feed('zq9 nothing here zq9\r\n');
      expect(events.mock.calls.map(([e]) => e), slug).toEqual([]);
    }
  });

  it('look patterns up by id', () => {
    expect(approvalPattern('claude.line.proceed')).toBe(APPROVAL_RULES['claude.line.proceed'].pattern);
  });
});
