// The pure rules behind a desk answer's record (deskAnswer.ts): which option
// a key picked, what the option does, and what rule it saves.
import { describe, it, expect } from 'vitest';
import { deskPick, optionScope, ruleFromLabel, ruleFromSuggestions, type DeskDialogRead } from '../deskAnswer';

const READ: DeskDialogRead = {
  options: [
    { key: '1', label: 'Yes', selected: false },
    { key: '2', label: 'Yes, and don’t ask again for: node *', selected: true },
    { key: '3', label: 'No', selected: false },
  ],
  mark: { bytes: 100, keyInputRevision: 7, incarnation: 'inc' },
};
const at = { keyRevision: 8, bytes: 100, incarnation: 'inc' };

describe('deskPick', () => {
  it('a digit picks its option; Enter the cursor row, only at the read\'s exact mark; Esc declines', () => {
    expect(deskPick({ ...at, key: '3' }, READ)).toEqual({ key: '3', label: 'No' });
    expect(deskPick({ ...at, key: 'enter' }, READ)).toEqual({ key: '2', label: 'Yes, and don’t ask again for: node *' });
    expect(deskPick({ ...at, key: 'esc' }, undefined)).toEqual({ declined: true });
  });

  it('never guesses', () => {
    expect(deskPick({ ...at }, READ)).toBeNull();
    expect(deskPick({ ...at, key: '2' }, undefined)).toBeNull();
    expect(deskPick({ ...at, key: '9' }, READ)).toBeNull();
    expect(deskPick({ ...at, key: '2', incarnation: 'other' }, READ)).toBeNull();
    expect(deskPick({ ...at, key: 'enter', bytes: 101 }, READ)).toBeNull();
    expect(deskPick({ ...at, key: 'enter', keyRevision: 9 }, READ)).toBeNull();
    expect(deskPick({ ...at, key: '2', bytes: 101 }, READ)).toBeNull();
    expect(deskPick({ ...at, key: '2', keyRevision: 9 }, READ)).toBeNull();
    const noCursor = { ...READ, options: READ.options.map((o) => ({ ...o, selected: false })) };
    expect(deskPick({ ...at, key: 'enter' }, noCursor)).toBeNull();
  });
});

describe('optionScope over the measured labels (fixtures/terminal-prompts)', () => {
  it.each([
    ['Yes', 'claude', 'once'],
    ['No', 'claude', 'deny'],
    ['No, and tell Claude what to do differently (esc)', 'claude', 'deny'],
    ['Yes, and don’t ask again for: node *', 'claude', 'rule'],
    ["Yes, and don't ask again for Web Search commands in /Users/demo/repo", 'claude', 'rule'],
    ["Yes, and don't ask again for example.com", 'claude', 'rule'],
    ['Yes, and always allow access to /tmp/work from this project', 'claude', 'rule'],
    ['Yes, allow all edits during this session (shift+tab)', 'claude', 'session'],
    ['Yes, and switch to accept edits (auto-approve file edits and common file commands) for this', 'claude', 'mode'],
    ['Yes, and switch to auto mode · auto mode handles these prompts for you', 'claude', 'mode'],
    ['Yes, and use auto mode', 'claude', 'mode'],
    ['Yes, proceed (y)', 'codex', 'once'],
    ['No, and tell Codex what to do differently (esc)', 'codex', 'deny'],
  ])('%s (%s) → %s', (label, agent, scope) => {
    expect(optionScope(label, agent)).toBe(scope);
  });

  it.each([
    ['Yes, and always allow access to C:\\Users\\demo\\AppData\\Local\\Temp\\fx15work', 'claude', false],
    ['Yes, and always allow access to C:\\Users\\demo\\AppData\\Local\\Temp\\fx36work from this pro…', 'claude', false],
    ["Yes, and don't ask again for git commands in /very/long/pa…", 'claude', false],
    ["Yes, and don't ask again for git commands", 'claude', true],
    ["Yes, and don't ask again for these files (a)", 'codex', false],
    ["Yes, and don't ask again for commands that start with `touch out.txt` (p)", 'codex', false],
    ['Yes, manually approve edits', 'claude', false],
    ['Maybe later', 'claude', false],
  ])('%s (%s): no scope unless whole and measured', (label, agent, cut) => {
    expect(optionScope(label, agent, cut)).toBeUndefined();
  });
});

describe('a rule\'s own words are never read as scope or key hint', () => {
  it('session words inside a rule\'s command: still a saved rule', () => {
    expect(optionScope('Yes, and don’t ask again for: echo during this session', 'claude')).toBe('rule');
    expect(optionScope('Yes, allow all edits during this session (shift+tab)', 'claude')).toBe('session');
    expect(optionScope('Yes, allow all edits during this session in /repo', 'claude')).toBeUndefined();
  });

  it('parentheses in a rule\'s command are kept; only measured key hints go', () => {
    expect(ruleFromLabel("Yes, and don't ask again for: echo $(pwd)")).toBe('echo $(pwd)');
    expect(ruleFromLabel("Yes, and don't ask again for: node *  (esc)")).toBe('node *');
    expect(optionScope("Yes, and don't ask again for: ls (a)", 'claude')).toBe('rule');
    expect(ruleFromLabel("Yes, and don't ask again for: ls (a)")).toBe('ls (a)');
  });
});

describe('ruleFromLabel', () => {
  it('reads the words after the measured phrases, only from a whole label', () => {
    expect(ruleFromLabel('Yes, and don’t ask again for: node *')).toBe('node *');
    expect(ruleFromLabel("Yes, and don't ask again for git commands in /repo")).toBe('git commands in /repo');
    expect(ruleFromLabel('Yes, and always allow access to /tmp/work from this project')).toBe('access to /tmp/work');
    expect(ruleFromLabel("Yes, and don't ask again for git commands in /repo", true)).toBeUndefined();
    expect(ruleFromLabel('Yes')).toBeUndefined();
  });
});

describe('ruleFromSuggestions (PermissionRequest permission_suggestions)', () => {
  const add = (over: Record<string, unknown> = {}) => ({
    type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings', ...over,
  });

  it('exactly one addRules allow: Tool(content), and whether Claude holds it for the session only', () => {
    expect(ruleFromSuggestions([add()])).toEqual({ rule: 'Bash(npm test:*)', sessionOnly: false });
    expect(ruleFromSuggestions([add({ rules: [{ toolName: 'WebFetch' }] })])).toEqual({ rule: 'WebFetch', sessionOnly: false });
    expect(ruleFromSuggestions([add(), { type: 'setMode', mode: 'acceptEdits', destination: 'session' }]))
      .toEqual({ rule: 'Bash(npm test:*)', sessionOnly: false });
    expect(ruleFromSuggestions([add({ destination: 'session', rules: [{ toolName: 'mcp__x__y' }] })]))
      .toEqual({ rule: 'mcp__x__y', sessionOnly: true });
  });

  it.each([
    ['not an array', { type: 'addRules' }],
    ['two addRules entries', [add(), add({ destination: 'projectSettings' })]],
    ['an unknown destination', [add({ destination: 'cliArg' })]],
    ['a deny rule', [add({ behavior: 'deny' })]],
    ['no rules', [add({ rules: [] })]],
    ['a malformed rule', [add({ rules: [{ toolName: 3 }] })]],
    ['a non-string content', [add({ rules: [{ toolName: 'Bash', ruleContent: { x: 1 } }] })]],
  ])('%s: no rule', (_label, raw) => {
    expect(ruleFromSuggestions(raw)).toBeUndefined();
  });

  it('caps and cleans the text', () => {
    const rule = ruleFromSuggestions([add({ rules: [{ toolName: 'Bash', ruleContent: `a\u0007${'x'.repeat(400)}` }] })]);
    expect(rule!.rule).not.toContain('\u0007');
    expect(rule!.rule.length).toBeLessThanOrEqual(201);
  });
});
