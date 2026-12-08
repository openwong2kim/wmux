// @vitest-environment jsdom
// The who-drives markers: the tab chip shows the bot and "Typing" (in the
// Drive colour) or "Watching" only while main lists a grant on the pane; its
// card's Take back and Extend reach main; the roster and Fleet show the same.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandGrant } from '../../../../shared/botHand';
import { setBotHandPort, type BotHandPort } from '../../Bots/botHands';
import { setFactoryBotPort, type FactoryBotPort } from '../../Room/factoryPorts';
import HandChip, { FleetHandLine, HandRowMarker, HAND_DRIVE_COLOR, extendedUntil, lastSendTo } from '../HandChip';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT = { id: 'bot-0000000a', name: 'Release helper', role: 'lead', avatar: undefined, enabled: true, workspaceId: 'ws-bot' };
let grants: HandGrant[] = [];
let botSubs: Array<() => void> = [];
const takeBack = vi.fn(async () => ({ ok: true as const, ended: 1 }));
const extend = vi.fn(async () => ({ ok: true as const, grant: grants[0] }));

function grant(level: 'watch' | 'drive', log: HandGrant['log'] = []): HandGrant {
  return { grantId: 'g-1', botId: BOT.id, workspaceId: 'ws-dev', createdAt: 0, until: new Date(2026, 11, 9, 15, 0).getTime(), log, panes: [{ ptyId: 'pty-1', level, tag: 'w1-1', incarnationId: 'inc-1' }] };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  grants = [];
  botSubs = [];
  setFactoryBotPort({
    available: true,
    list: async () => [{ bot: BOT, status: null }],
    subscribe: (fn: () => void) => { botSubs.push(fn); return () => undefined; },
  } as unknown as FactoryBotPort);
  setBotHandPort({
    available: true,
    list: async () => ({ ok: true, grants }),
    grant: vi.fn(),
    extend,
    takeBack,
    check: vi.fn(),
  } as unknown as BotHandPort);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setBotHandPort(null);
  setFactoryBotPort(null);
  takeBack.mockClear();
  extend.mockClear();
});

/** Main pushed hands-changed: every subscriber reads the grants again. */
async function pushed(next: HandGrant[]) {
  grants = next;
  await act(async () => { for (const fn of botSubs) fn(); await new Promise((r) => setTimeout(r, 0)); });
}

const chip = () => container.querySelector('[data-hand-action="card"]') as HTMLButtonElement | null;
const action = (name: string) => document.body.querySelector(`[data-hand-action="${name}"]`) as HTMLButtonElement | null;

describe('HandChip', () => {
  it('shows only while the pane is handed, with the state word and the bot in its title', async () => {
    await act(async () => { root.render(<HandChip ptyId="pty-1" />); });
    expect(chip()).toBeNull();
    await pushed([grant('drive')]);
    const word = container.querySelector('[data-hand-word]') as HTMLElement;
    expect(word.textContent).toBe('Typing');
    expect(word.style.color).toBe(HAND_DRIVE_COLOR);
    expect(chip()?.title).toBe('Release helper can type here until 15:00');
    await pushed([grant('watch')]);
    expect(container.querySelector('[data-hand-word]')?.textContent).toBe('Watching');
    await pushed([]);
    expect(chip()).toBeNull();
  });

  it('its card shows the last message and takes the pane back or extends it', async () => {
    await act(async () => { root.render(<HandChip ptyId="pty-1" />); });
    await pushed([grant('drive', [{ at: new Date(2026, 11, 9, 14, 5).getTime(), ptyId: 'pty-1', text: 'Run the tests', ok: true }])]);
    act(() => chip()!.click());
    expect(document.body.querySelector('[data-hand-last-send]')?.textContent).toContain('Run the tests');
    await act(async () => { action('extend')!.click(); });
    expect(extend).toHaveBeenCalledWith({ grantId: 'g-1', until: expect.any(Number) });
    await act(async () => { action('take-back')!.click(); });
    expect(takeBack).toHaveBeenCalledWith({ ptyId: 'pty-1' });
  });

  it('a read-only pane shows the marker with no card', async () => {
    await act(async () => { root.render(<HandChip ptyId="pty-1" readOnly />); });
    await pushed([grant('watch')]);
    expect(chip()).toBeNull();
    expect(container.querySelector('[data-hand-chip="watch"]')).not.toBeNull();
  });
});

describe('the roster and Fleet markers', () => {
  it('show the same state for the pane, and nothing for another', async () => {
    await act(async () => { root.render(<><HandRowMarker ptyId="pty-1" /><FleetHandLine ptyIds={['pty-x', 'pty-1']} /><HandRowMarker ptyId="pty-2" /></>); });
    await pushed([grant('drive')]);
    expect(container.querySelectorAll('[data-hand-row="drive"]')).toHaveLength(1);
    expect(container.querySelector('[data-fleet-hand="drive"]')?.textContent).toContain('Release helper');
  });
});

describe('pure parts', () => {
  it('extends by 30 minutes, never past a day from now', () => {
    expect(extendedUntil(1_000, 0)).toBe(1_000 + 30 * 60_000);
    expect(extendedUntil(24 * 3_600_000, 0)).toBe(24 * 3_600_000);
  });
  it('finds the newest send to a pane', () => {
    const g = grant('drive', [{ at: 1, ptyId: 'pty-1', text: 'a', ok: true }, { at: 2, ptyId: 'pty-2', text: 'b', ok: true }, { at: 3, ptyId: 'pty-1', text: 'c', ok: false }]);
    expect(lastSendTo(g, 'pty-1')?.text).toBe('c');
    expect(lastSendTo(g, 'pty-3')).toBeNull();
  });
});
