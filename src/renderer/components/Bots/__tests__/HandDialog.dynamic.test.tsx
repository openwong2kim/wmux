// @vitest-environment jsdom
// Hand to bot…: lists the workspace's terminal panes, offers Drive only
// where main says the pane can take a typed message, shortens the default
// end time when Drive is picked, says what Drive means, and
// sends the grant with each pane's level and tag.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '../../../../shared/types';
import type { HandPaneCheck } from '../../../../shared/botHand';
import { useStore } from '../../../stores';
import { setBotHandPort, type BotHandPort } from '../botHands';
import { setFactoryBotPort, type FactoryBotPort } from '../../Room/factoryPorts';
import { HandDialog, defaultHandDuration } from '../HandDialog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT = { id: 'bot-0000000a', name: 'Release helper', role: 'lead', enabled: true, workspaceId: 'ws-bot' };
const leaf = (n: number, ptyId: string) => ({ id: `leaf-${n}`, type: 'leaf', ordinal: n, activeSurfaceId: `s-${n}`, surfaces: [{ id: `s-${n}`, ptyId, title: 'zsh', shell: 'zsh', cwd: '/repo', surfaceType: 'terminal' }] });
const WS = {
  id: 'ws-dev', name: 'Dev', wsOrdinal: 1, activePaneId: 'leaf-1',
  rootPane: { id: 'split', type: 'branch', direction: 'horizontal', children: [leaf(1, 'pty-api'), leaf(2, 'pty-sh')], sizes: [50, 50] },
} as unknown as Workspace;

let checks: HandPaneCheck[] = [];
let held: unknown[] = [];
const grant = vi.fn(async () => ({ ok: true as const, grant: {} as never }));
let container: HTMLDivElement;
let root: Root;
const NOW = new Date(2026, 11, 9, 12, 0).getTime();
let clockNow = NOW;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  held = [];
  clockNow = NOW;
  checks = [
    { ptyId: 'pty-api', live: true, canDrive: true },
    { ptyId: 'pty-sh', live: true, canDrive: false, noDrive: 'no_agent' },
  ];
  useStore.setState({ workspaces: [WS], paneLabel: {}, surfaceAgent: {} } as never);
  setFactoryBotPort({ available: true, list: async () => [{ bot: BOT, status: null }], subscribe: () => () => undefined } as unknown as FactoryBotPort);
  setBotHandPort({ available: true, list: async () => ({ ok: true, grants: held }), grant, extend: vi.fn(), takeBack: vi.fn(), check: async () => ({ ok: true, panes: checks }) } as unknown as BotHandPort);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setBotHandPort(null);
  setFactoryBotPort(null);
  grant.mockClear();
});

const q = <T extends Element>(sel: string) => document.body.querySelector(sel) as T | null;

async function open(ptyId?: string) {
  await act(async () => {
    root.render(<HandDialog target={{ workspaceId: 'ws-dev', ...(ptyId ? { ptyId } : {}) }} onClose={() => undefined} now={() => clockNow} />);
    await new Promise((r) => setTimeout(r, 0));
  });
}

function change(el: HTMLSelectElement | HTMLInputElement, value?: string) {
  act(() => {
    if (value !== undefined) {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
  });
}

describe('HandDialog', () => {
  it('opens with the tab\'s pane ticked at Watch for 2 hours; Drive is offered only where the pane can type', async () => {
    await open('pty-api');
    expect(q<HTMLInputElement>('[data-hand-pane-pick="pty-api"]')?.checked).toBe(true);
    expect(q<HTMLSelectElement>('[data-hand-until]')?.value).toBe('2h');
    change(q<HTMLInputElement>('[data-hand-pane-pick="pty-sh"]')!);
    const shLevel = q<HTMLSelectElement>('[data-hand-pane-level="pty-sh"]')!;
    const drive = [...shLevel.options].find((o) => o.value === 'drive')!;
    expect(drive.disabled).toBe(true);
    expect(drive.textContent).toBe('Drive (no agent)');
  });

  it('Drive shortens the default to 30 minutes and shows the Drive line; the grant carries levels and tags', async () => {
    await open('pty-api');
    change(q<HTMLSelectElement>('[data-hand-pane-level="pty-api"]')!, 'drive');
    expect(q<HTMLSelectElement>('[data-hand-until]')?.value).toBe('30m');
    expect(q('[data-hand-drive-warning]')).not.toBeNull();
    await act(async () => { q<HTMLButtonElement>('[data-hand-submit]')!.click(); });
    expect(grant).toHaveBeenCalledWith({
      botId: BOT.id,
      workspaceId: 'ws-dev',
      until: NOW + 30 * 60_000,
      panes: [{ ptyId: 'pty-api', level: 'drive', tag: 'w1-1' }],
    });
  });

  it('nothing ticked: Hand over waits, and a refusal from main is shown', async () => {
    await open();
    expect(q<HTMLButtonElement>('[data-hand-submit]')?.disabled).toBe(true);
    grant.mockResolvedValueOnce({ ok: false, code: 'drive_refused', message: 'a pane runs no agent' } as never);
    change(q<HTMLInputElement>('[data-hand-pane-pick="pty-sh"]')!);
    await act(async () => { q<HTMLButtonElement>('[data-hand-submit]')!.click(); });
    expect(q('[data-hand-error]')?.textContent).toBe('a pane runs no agent');
  });
});

describe('HandDialog from a pane another bot holds', () => {
  it('leaves that pane unticked and out of the grant, so the other panes can still be handed', async () => {
    held = [{ grantId: 'g-0', botId: 'bot-0000000b', workspaceId: 'ws-dev', createdAt: 0, until: NOW + 3_600_000, log: [], panes: [{ ptyId: 'pty-api', level: 'watch', tag: 'w1-1', incarnationId: 'i' }] }];
    await open('pty-api');
    expect(q<HTMLInputElement>('[data-hand-pane-pick="pty-api"]')?.checked).toBe(false);
    expect(q<HTMLButtonElement>('[data-hand-submit]')?.disabled).toBe(true);
    change(q<HTMLInputElement>('[data-hand-pane-pick="pty-sh"]')!);
    await act(async () => { q<HTMLButtonElement>('[data-hand-submit]')!.click(); });
    expect(grant).toHaveBeenCalledWith(expect.objectContaining({ panes: [{ ptyId: 'pty-sh', level: 'watch', tag: 'w1-2' }] }));
  });
});

describe('HandDialog timing and tabs', () => {
  it('counts the end time from when Hand over is pressed', async () => {
    await open('pty-api');
    clockNow = NOW + 10 * 60_000;
    await act(async () => { q<HTMLButtonElement>('[data-hand-submit]')!.click(); });
    expect(grant).toHaveBeenCalledWith(expect.objectContaining({ until: NOW + 10 * 60_000 + 2 * 3_600_000 }));
  });

  it('opened from a background terminal tab of a split pane, it offers that tab', async () => {
    const split = { ...leaf(1, 'pty-api'), surfaces: [{ id: 's-1', ptyId: 'pty-api', title: 'zsh', shell: 'zsh', cwd: '/repo', surfaceType: 'terminal' }, { id: 's-1b', ptyId: 'pty-b', title: 'zsh', shell: 'zsh', cwd: '/repo', surfaceType: 'terminal' }] };
    useStore.setState({ workspaces: [{ ...WS, rootPane: split }] } as never);
    checks = [{ ptyId: 'pty-b', live: true, canDrive: true }];
    await open('pty-b');
    expect(q<HTMLInputElement>('[data-hand-pane-pick="pty-b"]')?.checked).toBe(true);
    expect(q('[data-hand-pane-pick="pty-api"]')).toBeNull();
  });
});

describe('defaultHandDuration', () => {
  it('is 2 hours for Watch, 30 minutes once any pane is at Drive', () => {
    expect(defaultHandDuration(['watch'])).toBe('2h');
    expect(defaultHandDuration(['watch', 'drive'])).toBe('30m');
  });

  it('names the app this bot does not have, and asks again for another bot', async () => {
    const check = vi.fn(async (r: { botId?: string }) => ({ ok: true as const, panes: [{ ptyId: 'pty-api', live: true, ...(r.botId === 'bot-0000000b' ? { canDrive: false, noDrive: 'app' as const, apps: ['Gmail'] } : { canDrive: true }) }] }));
    setBotHandPort({ available: true, list: async () => ({ ok: true, grants: [] }), grant, extend: vi.fn(), takeBack: vi.fn(), check } as unknown as BotHandPort);
    setFactoryBotPort({ available: true, list: async () => [{ bot: BOT, status: null }, { bot: { ...BOT, id: 'bot-0000000b', name: 'Other' }, status: null }], subscribe: () => () => undefined } as unknown as FactoryBotPort);
    await open('pty-api');
    const level = () => q<HTMLSelectElement>('[data-hand-pane-level="pty-api"]')!;
    change(level(), 'drive');
    expect(level().value).toBe('drive');
    change(q<HTMLSelectElement>('[data-hand-bot]')!, 'bot-0000000b');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect([level().value, [...level().options].find((o) => o.value === 'drive')?.disabled, q('[data-hand-pane-why]')?.textContent]).toEqual(['watch', true, 'Its agent can use Gmail, which this bot does not have.']);
    check.mockResolvedValue({ ok: true, panes: [{ ptyId: 'pty-api', live: true, canDrive: false, noDrive: 'key', keys: ['NPM_TOKEN'] }] } as never);
    change(q<HTMLSelectElement>('[data-hand-bot]')!, BOT.id);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(q('[data-hand-pane-why]')?.textContent).toBe('Its agent has NPM_TOKEN, which asks you before each use.');
  });
});
