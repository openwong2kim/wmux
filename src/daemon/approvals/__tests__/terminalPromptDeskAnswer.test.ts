// A permission dialog answered by a key typed into the pane: the record says
// it was answered there (`settledBy: 'desk'`) and, only when it can be known,
// which option the key picked (deskAnswer.ts). The screen is a live capture
// (Claude Code 2.1.289, fixtures/terminal-prompts/claude-bash-boxed-01.json):
//
//    Do you want to proceed?
//    ❯ 1. Yes
//      2. Yes, and don’t ask again for: node *
//      3. No
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ApprovalRegistry } from '../ApprovalRegistry';
import type { ApprovalRequest } from '../types';
import type { DeskAnswer } from '../deskAnswer';

type Fixture = { cols: number; rows: number; screen: string[] };
const FX = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'fixtures', 'terminal-prompts', 'claude-bash-boxed-01.json'), 'utf8',
)) as Fixture;
/** The same dialog with the cursor moved to option 2 (what Down draws). */
const ON_TWO = FX.screen.map((row) => row
  .replace(/^ ❯ 1\. Yes$/, '   1. Yes')
  .replace(/^ {3}2\. Yes, and don’t ask again for: node \*$/, ' ❯ 2. Yes, and don’t ask again for: node *'));

const SESSION = '5b880788-e88b-4375-ae35-c13432324e5e';
const COMMAND = "node -e \"import('./math.js').then(m => { const result = m.subtract(5, 3); "
  + "console.log('subtract(5, 3) =', result, '✓'); console.log('Test passed:', result === 2); })\"";
const HOOK = {
  source: 'hook' as const,
  toolName: 'Bash',
  toolInput: { command: COMMAND, description: 'Verify subtract function works' } as Record<string, unknown>,
  hookSessionId: SESSION,
  promptId: '03a9b14a-3dd3-48ee-a87d-99a1172f3e11',
  ruleSuggestion: { rule: 'Bash(node *)', sessionOnly: false } as { rule: string; sessionOnly: boolean } | undefined,
};
const MARK = { bytes: 4_096, keyInputRevision: 3, incarnation: 'inc-1' };
/** The key, as daemon/index.ts builds it: the revision right after it, the bytes at it. */
const key = (k: DeskAnswer['key'], over: Partial<DeskAnswer> = {}): DeskAnswer => ({
  ...(k ? { key: k } : {}),
  keyRevision: MARK.keyInputRevision + 1,
  bytes: MARK.bytes,
  incarnation: MARK.incarnation,
  ...over,
});

let tmpDir: string;
beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-desk-answer-test-')); });
afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function makeRegistry(screen: readonly string[] = FX.screen) {
  let next = 1;
  return new ApprovalRegistry({
    wmuxDir: tmpDir,
    readScreenTail: async () => null,
    writeToSession: () => true,
    readPromptScreen: async () => ({ rows: screen, cols: FX.cols, mark: MARK }),
    promptScreenMark: () => MARK,
    pendingToolUse: () => null,
    agentSessionId: () => SESSION,
    promptReadDelay: async () => undefined,
    now: () => 10_000,
    newId: () => `req-${next++}`,
  });
}

/** A record for the dialog, then the key that answered it; the settled record. */
async function answeredWith(
  desk: DeskAnswer | undefined,
  opts: { screen?: readonly string[]; note?: Partial<typeof HOOK> } = {},
): Promise<ApprovalRequest> {
  const registry = makeRegistry(opts.screen);
  await registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', ...HOOK, ...opts.note });
  const [record] = registry.list().pending;
  if (!record) throw new Error('no record');
  await registry.expireForSession('pty-a', 'answered-locally', 'terminal_prompt', undefined, desk);
  const settled = registry.list().recentlyResolved.find((r) => r.id === record.id);
  if (!settled) throw new Error('not settled');
  return settled;
}

describe('a permission dialog answered by a key in the pane', () => {
  it('digit 2 on "don\'t ask again": option 2, its label, a saved rule and the hook\'s rule text', async () => {
    const record = await answeredWith(key('2'));
    expect(record).toMatchObject({
      state: 'expired',
      settledBy: 'desk',
      selectedChoiceKey: '2',
      choiceLabel: 'Yes, and don’t ask again for: node *',
      choiceScope: 'rule',
      savedRule: 'Bash(node *)',
    });
  });

  it('a rule Claude offered for the session only: scope session, no saved rule, whatever the label says', async () => {
    const record = await answeredWith(key('2'), { note: { ruleSuggestion: { rule: 'Bash(node *)', sessionOnly: true } } });
    expect(record).toMatchObject({ selectedChoiceKey: '2', choiceLabel: 'Yes, and don’t ask again for: node *', choiceScope: 'session' });
    expect(record).not.toHaveProperty('savedRule');
  });

  it('no suggestion from the hook: the label\'s own words', async () => {
    const record = await answeredWith(key('2'), { note: { ruleSuggestion: undefined } });
    expect(record).toMatchObject({ choiceScope: 'rule', savedRule: 'node *' });
  });

  it('the hook\'s rule only for the call it was offered for; else the label\'s own words', async () => {
    const record = await answeredWith(key('2'), {
      note: { toolInput: { command: `${COMMAND}; echo other`, description: 'Verify subtract function works' } },
    });
    expect(record).toMatchObject({ selectedChoiceKey: '2', choiceScope: 'rule', savedRule: 'node *' });
  });

  it('digit 1: once; digit 3: declined', async () => {
    expect(await answeredWith(key('1'))).toMatchObject({ selectedChoiceKey: '1', choiceLabel: 'Yes', choiceScope: 'once' });
    expect(await answeredWith(key('3'))).toMatchObject({ selectedChoiceKey: '3', choiceLabel: 'No', choiceScope: 'deny' });
  });

  it('Enter with nothing printed and no key since the read: the row the cursor was on', async () => {
    expect(await answeredWith(key('enter'))).toMatchObject({ selectedChoiceKey: '1', choiceScope: 'once' });
    expect(await answeredWith(key('enter'), { screen: ON_TWO }))
      .toMatchObject({ selectedChoiceKey: '2', choiceScope: 'rule', savedRule: 'Bash(node *)' });
  });

  it.each([
    ['output since the read', key('enter', { bytes: MARK.bytes + 1 })],
    ['another key since the read (an arrow the read did not see)', key('enter', { keyRevision: MARK.keyInputRevision + 2 })],
    ['another PTY incarnation', key('enter', { incarnation: 'inc-2' })],
    ['a digit with no such option', key('7')],
    ['a digit in another PTY incarnation', key('2', { incarnation: 'inc-2' })],
    ['a digit after output since the read (another dialog may be up)', key('2', { bytes: MARK.bytes + 1 })],
    ['a digit after another key since the read', key('2', { keyRevision: MARK.keyInputRevision + 2 })],
    ['input that was not one lone key (glued, a click)', key(undefined)],
  ])('%s: answered in the pane, no option', async (_label, desk) => {
    const record = await answeredWith(desk);
    expect(record.settledBy).toBe('desk');
    for (const field of ['selectedChoiceKey', 'choiceLabel', 'choiceScope', 'savedRule']) {
      expect(record).not.toHaveProperty(field);
    }
  });

  it('Esc: declined, with no option named', async () => {
    const record = await answeredWith(key('esc'));
    expect(record).toMatchObject({ settledBy: 'desk', choiceScope: 'deny' });
    expect(record).not.toHaveProperty('selectedChoiceKey');
    expect(record).not.toHaveProperty('choiceLabel');
  });

  it('a release that was not input (no key at all) is not a desk answer', async () => {
    const record = await answeredWith(undefined);
    expect(record.state).toBe('expired');
    expect(record).not.toHaveProperty('settledBy');
  });

  it('the turn ending is not a desk answer, whatever key is passed', async () => {
    const registry = makeRegistry();
    await registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', ...HOOK });
    await registry.expireForSession('pty-a', 'turn-ended', undefined, undefined, key('2'));
    const [record] = registry.list().recentlyResolved;
    expect(record).not.toHaveProperty('settledBy');
    expect(record).not.toHaveProperty('selectedChoiceKey');
  });

  it('survives a restart', async () => {
    const registry = makeRegistry();
    await registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', ...HOOK });
    await registry.expireForSession('pty-a', 'answered-locally', 'terminal_prompt', undefined, key('2'));
    const reloaded = makeRegistry();
    const [record] = reloaded.list().recentlyResolved;
    expect(record).toMatchObject({ settledBy: 'desk', selectedChoiceKey: '2', choiceScope: 'rule', savedRule: 'Bash(node *)' });
  });
});

describe('a plan dialog answered by a key in the pane', () => {
  // Claude Code's ExitPlanMode dialog (fixtures/terminal-prompts/claude-plan-01-initial.json).
  const PLAN = JSON.parse(fs.readFileSync(
    path.join(__dirname, 'fixtures', 'terminal-prompts', 'claude-plan-01-initial.json'), 'utf8',
  )) as Fixture;
  const PLAN_HOOK = { source: 'hook' as const, toolName: 'ExitPlanMode', toolInput: { plan: '# Plan\n\n1. Write hello.txt' }, hookSessionId: SESSION };

  async function planAnsweredWith(desk: DeskAnswer): Promise<ApprovalRequest> {
    let next = 1;
    const registry = new ApprovalRegistry({
      wmuxDir: tmpDir,
      readScreenTail: async () => null,
      writeToSession: () => true,
      readPromptScreen: async () => ({ rows: PLAN.screen, cols: PLAN.cols, mark: MARK }),
      promptScreenMark: () => MARK,
      pendingToolUse: () => null,
      agentSessionId: () => SESSION,
      promptReadDelay: async () => undefined,
      now: () => 10_000,
      newId: () => `plan-${next++}`,
    });
    await registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', ...PLAN_HOOK });
    const [record] = registry.list().pending;
    if (!record) throw new Error('no record');
    expect(record.toolName).toBe('ExitPlanMode');
    await registry.expireForSession('pty-a', 'answered-locally', 'terminal_prompt', undefined, desk);
    return registry.list().recentlyResolved.find((r) => r.id === record.id)!;
  }

  it('a digit, or Enter on the cursor row, names the plan option', async () => {
    expect(await planAnsweredWith(key('2'))).toMatchObject({ settledBy: 'desk', selectedChoiceKey: '2', choiceLabel: 'Yes, manually approve edits' });
    expect(await planAnsweredWith(key('enter'))).toMatchObject({ selectedChoiceKey: '1', choiceLabel: 'Yes, and use auto mode', choiceScope: 'mode' });
  });
});
