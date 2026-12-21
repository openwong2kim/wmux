// @vitest-environment jsdom
//
// The Inbox's Catch up view: read once a visit and held across a switch back
// to Inbox, the marker saved on that read, the first row focused, J/K moving,
// Enter going to an open pane, and a closed pane's row going nowhere.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import NotificationPanel from '../NotificationPanel';
import { useStore } from '../../../stores';
import type { Workspace } from '../../../../shared/types';
import type { CatchUpListResult, CatchUpTurn } from '../../../../shared/inboxCatchUp';
import * as notificationListener from '../../../hooks/useNotificationListener';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspace = {
  id: 'ws-1', name: 'Build', activePaneId: 'pane-1',
  rootPane: { type: 'leaf', id: 'pane-1', activeSurfaceId: 'surf-1', surfaces: [{ id: 'surf-1', ptyId: 'pty-1', title: 'zsh', shell: 'zsh', cwd: '/r' }] },
} as unknown as Workspace;

const turn = (id: string, sessionId: string, text: string | null, over: Partial<CatchUpTurn> = {}): CatchUpTurn => ({
  id, sessionId, workspace: 'Build', agent: 'Claude Code', outcome: 'completed', at: Date.now() - 60_000, text, earlier: 0, ...over,
});

let result: CatchUpListResult;
const factory = {
  inboxList: vi.fn(async () => ({ ok: true as const, items: [], marks: {} })),
  inboxMark: vi.fn(async () => ({ ok: true as const, results: [] })),
  onBotEvent: vi.fn(() => () => undefined),
  catchUpList: vi.fn(async () => result),
  catchUpMarkSeen: vi.fn(async () => ({ ok: true as const })),
};

let host: HTMLDivElement;
let root: Root;
const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const radio = (name: string): HTMLButtonElement =>
  [...host.querySelectorAll<HTMLButtonElement>('[role=radio]')].find((b) => b.textContent === name) as HTMLButtonElement;
const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[data-catchup-row]')];
const press = (target: Element, init: KeyboardEventInit): void => {
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); });
};
const show = async (name: string): Promise<void> => { act(() => radio(name).click()); await settle(); };

beforeEach(async () => {
  result = {
    ok: true,
    turns: [
      turn('e2', 'gone', 'Spike done: not worth it.', { earlier: 1 }),
      turn('e1', 'pty-1', 'Tests pass on macOS.'),
    ],
    more: 0,
    seen: { id: 'e0', at: 1 },
    lookedAt: 1,
    newest: { id: 'e2', at: 2 },
  };
  for (const f of Object.values(factory)) f.mockClear();
  vi.stubGlobal('electronAPI', { factory, rooms: { onEvent: () => () => undefined } });
  useStore.setState((s) => {
    s.locale = 'en';
    s.notifications = [];
    s.securityNotices = [];
    s.workspaces = [workspace];
    s.notificationPanelVisible = true;
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(NotificationPanel)));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useStore.setState((s) => { s.workspaces = []; s.notificationPanelVisible = false; });
});

describe('Catch up', () => {
  it('reads once a visit, saves the marker, and keeps the rows across a switch back to Inbox', async () => {
    expect(factory.catchUpList).not.toHaveBeenCalled();
    await show('Catch up');
    expect(factory.catchUpList).toHaveBeenCalledTimes(1);
    expect(factory.catchUpMarkSeen).toHaveBeenCalledWith({ id: 'e2', at: 2 });
    expect(rows()).toHaveLength(2);
    expect(rows()[0].hasAttribute('data-catchup-closed')).toBe(true);
    expect(rows()[0].textContent).toContain('+1 earlier turn');
    expect(rows()[1].getAttribute('aria-label')).toContain('Tests pass on macOS.');

    await show('Inbox');
    expect(rows()).toHaveLength(0);
    await show('Catch up');
    expect(factory.catchUpList).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(2);
  });

  it('focuses the first row, moves with J, and goes only to an open pane', async () => {
    const focus = vi.spyOn(notificationListener, 'focusNotificationTarget').mockReturnValue(true);
    await show('Catch up');
    expect(document.activeElement).toBe(rows()[0]);

    press(rows()[0], { key: 'Enter' });
    expect(focus).not.toHaveBeenCalled();
    expect(host.querySelector('[data-inbox-note]')?.textContent).toContain('closed');

    press(rows()[0], { key: 'j', code: 'KeyJ' });
    expect(document.activeElement).toBe(rows()[1]);
    press(rows()[1], { key: 'Enter' });
    expect(focus).toHaveBeenCalledWith(expect.any(Function), { ptyId: 'pty-1' });
    expect(useStore.getState().notificationPanelVisible).toBe(false);
  });

  it('says when the owner last looked when nothing is new', async () => {
    result = { ok: true, turns: [], more: 0, seen: { id: 'e2', at: 2 }, lookedAt: Date.now() - 5 * 60_000, newest: { id: 'e2', at: 2 } };
    await show('Catch up');
    expect(host.querySelector('[data-catchup-state="empty"]')?.textContent).toBe('Nothing new since you looked 5m ago.');
  });
});
