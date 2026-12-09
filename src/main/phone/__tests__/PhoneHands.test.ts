// Panes handed to a bot, on the phone: the sidebar shows only the bot's
// name, the level and the end time, and the phone's command only ends the
// hand-off of the pane it names.
import { describe, expect, it, vi } from 'vitest';
import type { HandGrant } from '../../../shared/botHand';
import { parsePhoneSidebarSnapshot, type PhoneSidebarSnapshot } from '../../../shared/phoneFleetSidebar';
import { PHONE_HAND_TAKE_BACK_COMMAND, isPhoneHandTakeBackBody, parsePhoneHandTakeBackReply } from '../../../shared/phoneHand';
import { handlePhoneHandCommand, withPhoneHands, type PhoneHandPorts } from '../PhoneHands';

const UNTIL = Date.UTC(2026, 11, 9, 6, 30);
const grant: HandGrant = {
  grantId: 'g-secret', botId: 'bot-0000000a', workspaceId: 'ws-1', createdAt: 1, until: UNTIL,
  log: [{ at: 2, ptyId: 'pty-1', text: 'run the release script', ok: true }],
  panes: [{ ptyId: 'pty-1', level: 'drive', tag: 'w1-1', incarnationId: 'inc-1' }],
};
const sidebar: PhoneSidebarSnapshot = {
  activeWorkspaceId: 'ws-1', workspaces: [],
  panes: [{ ptyId: 'pty-1', workspaceId: 'ws-1', paneName: 'w1-1' }, { ptyId: 'pty-2', workspaceId: 'ws-1' }],
};
const ports = (over: Partial<PhoneHandPorts> = {}): PhoneHandPorts => ({
  grants: () => [grant], botName: () => 'Release helper', takeBackPane: vi.fn(() => 1), ...over,
});

describe('the sidebar hand field', () => {
  it('holds the bot name, level and end time only, on the handed pane only', () => {
    const out = withPhoneHands(sidebar, ports());
    expect(out.panes[0].hand).toEqual({ botName: 'Release helper', level: 'drive', until: UNTIL });
    expect(out.panes[1].hand).toBeUndefined();
    const text = JSON.stringify(out);
    for (const secret of ['g-secret', 'run the release script', 'inc-1', 'bot-0000000a']) expect(text).not.toContain(secret);
  });

  it('survives the daemon\'s strict parse, and a malformed hand is dropped alone', () => {
    const drops: string[] = [];
    const parsed = parsePhoneSidebarSnapshot({ ...withPhoneHands(sidebar, ports()), panes: [
      { ptyId: 'pty-1', workspaceId: 'ws-1', hand: { botName: 'Release helper', level: 'drive', until: UNTIL, grantId: 'g-secret' } },
      { ptyId: 'pty-2', workspaceId: 'ws-1', hand: { botName: 'x', level: 'admin', until: UNTIL } },
    ] }, (r) => drops.push(r));
    expect(parsed?.panes[0]).toEqual({ ptyId: 'pty-1', workspaceId: 'ws-1', hand: { botName: 'Release helper', level: 'drive', until: UNTIL } });
    expect(parsed?.panes[1]).toEqual({ ptyId: 'pty-2', workspaceId: 'ws-1' });
    expect(drops).toContain('pane.hand');
  });

  it('shows only main\'s grants: a hand the renderer\'s snapshot carried is dropped, also when the grants cannot be read', () => {
    const spoofed: PhoneSidebarSnapshot = { ...sidebar, panes: [{ ptyId: 'pty-2', workspaceId: 'ws-1', hand: { botName: 'Fake', level: 'drive', until: UNTIL } }] };
    expect(withPhoneHands(spoofed, ports()).panes[0].hand).toBeUndefined();
    expect(withPhoneHands(spoofed, ports({ grants: () => [] })).panes[0].hand).toBeUndefined();
    expect(withPhoneHands(spoofed, ports({ grants: () => { throw new Error('x'); } })).panes[0].hand).toBeUndefined();
  });

  it('a bot with a blank name is shown as "a bot"; a name with a bidi mark keeps its marker through the strict parse', () => {
    expect(withPhoneHands(sidebar, ports({ botName: () => '  ' })).panes[0].hand?.botName).toBe('a bot');
    const out = withPhoneHands(sidebar, ports({ botName: () => 'Release\u200ehelper' }));
    expect(parsePhoneSidebarSnapshot(out)?.panes[0].hand).toEqual({ botName: 'Releasehelper', level: 'drive', until: UNTIL });
  });
});

describe('the phone\'s Take back command', () => {
  it('ends the named pane\'s hand-off', () => {
    const p = ports();
    expect(handlePhoneHandCommand(PHONE_HAND_TAKE_BACK_COMMAND, { ptyId: 'pty-1' }, p)).toEqual({ ended: 1 });
    expect(p.takeBackPane).toHaveBeenCalledWith('pty-1');
  });

  it('only ends: a payload asking for a grant, a time, a level or a bot is refused, and nothing is taken back', () => {
    const p = ports();
    for (const payload of [{}, { ptyId: 'pty-1', until: UNTIL + 1 }, { ptyId: 'pty-1', level: 'drive' }, { ptyId: 'pty-1', grantId: 'g-secret' }, { botId: 'bot-0000000a' }, { ptyId: 7 }]) {
      expect(handlePhoneHandCommand(PHONE_HAND_TAKE_BACK_COMMAND, payload as Record<string, unknown>, p), JSON.stringify(payload)).toEqual({ invalid: true });
    }
    expect(p.takeBackPane).not.toHaveBeenCalled();
    expect(handlePhoneHandCommand('workspaces.list', { ptyId: 'pty-1' }, p)).toBeNull();
    expect(handlePhoneHandCommand(PHONE_HAND_TAKE_BACK_COMMAND, null as never, p)).toEqual({ invalid: true });
  });

  it('the route body and main\'s reply are held to their shapes', () => {
    expect(isPhoneHandTakeBackBody({})).toBe(true);
    expect(isPhoneHandTakeBackBody({ until: 1 })).toBe(false);
    expect(isPhoneHandTakeBackBody(null)).toBe(false);
    expect(parsePhoneHandTakeBackReply({ ended: 0 })).toEqual({ ended: 0 });
    expect(parsePhoneHandTakeBackReply({ ended: 1, grant: {} })).toBeNull();
    expect(parsePhoneHandTakeBackReply({ ended: -1 })).toBeNull();
  });
});
