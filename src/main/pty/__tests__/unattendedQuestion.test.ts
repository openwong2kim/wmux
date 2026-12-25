// Claude's first question in bypassPermissions: a pane that stands there waits for
// its person (recorded 2.1.283; 2.1.358 writes the key row in small letters).
import { describe, expect, it, vi } from 'vitest';
import warning from '../../../daemon/approvals/__tests__/fixtures/terminal-prompts/claude-bypass-warning-menu.json';
import { AgentDetector } from '../AgentDetector';
import { readFolderTrustScreen } from '../../../daemon/approvals/approvalKeystrokes';
import { screenQuestionOf } from '../../../daemon/approvals/screenQuestion';
import { classifyLaunchScreen, detectFirstRunPrompt } from '../../../shared/agentFirstRun';
import { ownerLaneRefusalMessage, ownerLaneVerdict } from '../../pipe/handlers/ownerLane';
import { UNATTENDED_QUESTION, unattendedQuestionOnScreen } from '../../../shared/screenRules/unattended';
import { claudeScreenApproval } from '../approvalScreen';

const older = warning.screen;
const newer = older.map((row) => row.replace('Enter to confirm · Esc to cancel', 'enter to confirm · esc to cancel'));

describe('claude\'s first question in bypassPermissions', () => {
  it.each([['2.1.283', older], ['2.1.358', newer]])('makes the pane wait for its person (%s)', async (_v, rows) => {
    expect(claudeScreenApproval(rows)?.message).toBe(UNATTENDED_QUESTION);
    const det = new AgentDetector();
    const events = vi.fn();
    det.onEvent(events);
    det.seedTrustedIdentity('claude', det.getIdentityEpoch());
    det.feed(rows.join('\r\n'));
    expect(det.takeApprovalRecheckRequest()).toBe(true);
    expect(await det.revalidateApprovalScreen(async () => ({ rows, isCurrent: () => true }))).toBe(true);
    expect(events.mock.calls.at(-1)?.[0]).toMatchObject({ agent: 'Claude Code', status: 'awaiting_input', message: UNATTENDED_QUESTION });
  });

  it('is not seen in text that quotes it, nor once it was answered', () => {
    const end = newer.findIndex((row) => row.includes('enter to confirm'));
    expect(claudeScreenApproval([...newer.slice(0, end + 1), '> ', '  bypass permissions on'])).toBeNull();
    expect(claudeScreenApproval(newer.filter((row) => !/No, exit|Yes, I accept/.test(row)))).toBeNull();
  });

  // 2.1.358 with --ax-screen-reader.
  const readOut = ['WARNING: Claude Code running in Bypass Permissions mode', 'https://code.claude.com/docs/en/security', 'y. Yes, I accept', 'n. No, exit', 'Enter y/n:', 'enter to confirm · esc to cancel'];

  it('is read in a narrow or short pane, on either choice, and in the screen-reader layout', () => {
    for (const rows of [
      newer, readOut, readOut.map((r) => (r === 'Enter y/n:' ? 'Enter y/n: y' : r)), readOut.slice(0, -1),
      ['  ❯ No, exit', '    Yes, I accept', '', '  enter to confirm · esc to cancel'],
      ['    No, exit', '  ❯ Yes, I accept', '', '  enter to confirm · esc to', '  cancel'],
      ['  ❯ No, exit', '    Yes, I', '    accept'],
      ['  ❯ No, exit', '    Yes, I a…', '  enter to…'],
    ]) expect(unattendedQuestionOnScreen(rows), rows.join('|')).toBe(true);
    for (const rows of [
      ['  ❯ No, exit', '    Yes, I trust this folder', '  Enter to confirm · Esc to cancel'],
      ['  ❯ No, exit', '    Yes, I accept', '  enter to confirm · esc to cancel', '', '> '],
      ['    No, exit', '    Yes, I accept'],
      ['The choices are No, exit and Yes, I accept.'],
      [''],
    ]) expect(unattendedQuestionOnScreen(rows), rows.join('|')).toBe(false);
  });

  it('is answered by its person only: every guard of the folder-trust question holds it, and the owner lane refuses it under every setting', () => {
    for (const rows of [older, newer, readOut]) {
      expect(readFolderTrustScreen(rows)).toBe('trust');
      // Not noted on the task (nothing would take it back); an automation still sees a menu.
      expect(detectFirstRunPrompt(rows.join('\n'))).toBeNull();
      expect(classifyLaunchScreen(rows.join('\n'))).toMatchObject({ kind: 'blocking' });
      expect(screenQuestionOf({ trust: 'trust', recordKind: null, screen: rows.join('\n'), usageLimited: false })).toBe('unattended');
    }
    // Read by the daemon, with no screen in the window.
    expect(screenQuestionOf({ trust: 'trust', trustReason: 'unattended', recordKind: null, screen: null, usageLimited: false })).toBe('unattended');
    for (const setting of ['all', 'menus', 'off'] as const) expect(ownerLaneVerdict(setting, 'unattended', { claudePane: true, stopKey: false })).toBe('refuse');
    expect(ownerLaneRefusalMessage('input.send', 'p', 'unattended')).toContain('Only its person');
  });
});
