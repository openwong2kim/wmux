// Claude's first question in bypassPermissions: a pane that stands there waits for
// its person (recorded 2.1.283; 2.1.358 writes the key row in small letters).
import { describe, expect, it, vi } from 'vitest';
import warning from '../../../daemon/approvals/__tests__/fixtures/terminal-prompts/claude-bypass-warning-menu.json';
import { AgentDetector } from '../AgentDetector';
import { UNATTENDED_QUESTION } from '../../../shared/screenRules/unattended';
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
});
