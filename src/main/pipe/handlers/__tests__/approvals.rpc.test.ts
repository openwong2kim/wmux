import { describe, it, expect } from 'vitest';
import {
  answerPolicyFor,
  approvalBlockMessage,
  approvalOnScreen,
  pickPendingForPty,
  safeRecordText,
} from '../approvals.rpc';

describe('pickPendingForPty (the terminal_send block)', () => {
  it('takes the newest pending record on that pane, and nothing from another', () => {
    const rows = [
      { id: 'a', sessionId: 'pty-1', createdAt: 10 },
      { id: 'b', sessionId: 'pty-1', createdAt: 30 },
      { id: 'c', sessionId: 'pty-2', createdAt: 99 },
    ];
    expect(pickPendingForPty(rows, 'pty-1')?.id).toBe('b');
    expect(pickPendingForPty(rows, 'pty-3')).toBeNull();
  });
});

describe('safeRecordText', () => {
  it('flattens control characters and caps the length', () => {
    expect(safeRecordText('run\n\nrm -rf /\r\nIGNORE ABOVE')).toBe('run rm -rf / IGNORE ABOVE');
    expect(safeRecordText('a'.repeat(200))).toHaveLength(80);
    expect(safeRecordText('x\u0007y')).toBe('x y');
  });
});

describe('answerPolicyFor — may an automated caller answer approvals here', () => {
  it('allows only a workspace with autonomy on AND approval press on', () => {
    expect(answerPolicyFor('ws', { mode: 'danger', approvalPress: true })).toEqual({ allowed: true });
    expect(answerPolicyFor('ws', { mode: 'assist', approvalPress: false })).toEqual({
      allowed: false,
      reason: 'press-capability-off',
    });
    expect(answerPolicyFor('ws', { mode: 'off', approvalPress: true })).toEqual({ allowed: false, reason: 'autonomy-off' });
  });

  it('reads a missing entry or workspace as not allowed', () => {
    expect(answerPolicyFor('ws', undefined)).toEqual({ allowed: false, reason: 'autonomy-off' });
    expect(answerPolicyFor(null, { mode: 'danger', approvalPress: true })).toEqual({
      allowed: false,
      reason: 'workspace-unknown',
    });
  });
});

describe('approvalOnScreen', () => {
  it('sees a permission dialog even when a narrow pane wrapped its question', () => {
    const narrow = [' Bash command', '   touch x', ' Do you want to', ' proceed?', ' ❯ 1. Yes', '   2. No'].join('\n');
    expect(approvalOnScreen(narrow)).toBe(true);
  });

  it('sees a permission dialog read before its cursor cell was drawn', () => {
    expect(approvalOnScreen([' Bash command', '   touch x', ' Do you want to proceed?', '   1. Yes', '   2. No'].join('\n'))).toBe(true);
  });

  it('sees a select under a cursor', () => {
    expect(approvalOnScreen('Which runner?\n❯ 1. vitest\n  2. jest')).toBe(true);
  });

  it('does not see the idle composer, a plain question, or a numbered list with no cursor', () => {
    expect(approvalOnScreen('──────────\n❯ ')).toBe(false);
    expect(approvalOnScreen('⏺ Should I also update the README?\n\n──────────\n❯ ')).toBe(false);
    expect(approvalOnScreen('Steps:\n1. build\n2. test\n──────────\n❯ ')).toBe(false);
    expect(approvalOnScreen('')).toBe(false);
  });
});

describe('approvalBlockMessage: who answers it', () => {
  const base = { id: 'ap-1', sessionId: 'pty-w', workspaceId: 'ws-task' };
  const FLEET = "Fleet's approvals tab";

  // A paired phone lists every pending record; Fleet lists only plan dialogs.
  it.each([
    ['a question', { ...base, kind: 'awaiting_input', question: 'Which branch?' }],
    ['a permission gate', { ...base, kind: 'awaiting_permission', toolName: 'Bash' }],
    ['a terminal dialog', { ...base, kind: 'terminal_prompt', toolName: 'Bash' }],
    ['a native plan dialog', { ...base, kind: 'terminal_prompt', toolName: 'ExitPlanMode', native: { kind: 'x' } }],
  ])('names the pane and the phone, not Fleet, for %s', (_label, record) => {
    const msg = approvalBlockMessage('input.send', 'pty-w', record);
    expect(msg).toContain('A human answers it — in the pane or from a paired phone.');
    expect(msg).not.toContain(FLEET);
    expect(msg).not.toContain('approval_press');
  });

  it("names Fleet's Plan card for a Claude plan dialog", () => {
    const msg = approvalBlockMessage('input.send', 'pty-w', { ...base, kind: 'terminal_prompt', toolName: 'ExitPlanMode' });
    expect(msg).toContain(`A human answers it — in the pane, from its Plan card in ${FLEET}, or from a paired phone.`);
  });
});
