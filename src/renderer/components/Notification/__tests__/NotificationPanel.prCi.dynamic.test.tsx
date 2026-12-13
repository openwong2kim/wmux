// @vitest-environment jsdom
//
// A failing required check on a pane's PR in the Inbox: a to-do under Needs
// you with the PR number and the failing checks, Go to pane and the PR's link,
// listed again when main says the list changed, gone when main drops it.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import NotificationPanel from '../NotificationPanel';
import { useStore } from '../../../stores';
import type { PrCiTodo } from '../../../../shared/prCiTodo';
import type { Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const URL_A = 'https://github.com/o/r/pull/7';
const todo = (over: Partial<PrCiTodo> = {}): PrCiTodo => ({
  key: `${URL_A}@aaaaaaa`, prNumber: 7, url: URL_A, headSha: 'aaaaaaa',
  failing: ['test (macos)', 'lint'], ptyId: 'pty-1', at: 1_000, ...over,
});

const workspace = {
  id: 'ws-1', name: 'Build', activePaneId: 'pane-1',
  rootPane: { type: 'leaf', id: 'pane-1', activeSurfaceId: 'surf-1', surfaces: [{ id: 'surf-1', ptyId: 'pty-1', title: 'zsh', shell: 'zsh', cwd: '/r' }] },
} as unknown as Workspace;

let host: HTMLDivElement;
let root: Root;
let todos: PrCiTodo[];
let changed: (() => void) | null;
const openExternal = vi.fn(async () => undefined);
const metadata = {
  prCiTodos: vi.fn(async () => todos),
  prCiTodoResume: vi.fn(async () => true),
  prCiTodoDismiss: vi.fn(async () => true),
  onPrCiTodosChanged: vi.fn((cb: () => void) => { changed = cb; return () => { changed = null; }; }),
};
const factory = {
  inboxList: vi.fn(async () => ({ ok: true as const, items: [], marks: {} })),
  inboxMark: vi.fn(async () => ({ ok: true as const, results: [] })),
  onBotEvent: vi.fn(() => () => undefined),
};

const KEY = `ci:${URL_A}@aaaaaaa`;
const item = (): HTMLElement | null => host.querySelector(`[data-inbox-key="${KEY}"]`);
const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

beforeEach(async () => {
  todos = [todo()];
  changed = null;
  openExternal.mockClear();
  metadata.prCiTodoResume.mockClear();
  metadata.prCiTodoDismiss.mockClear();
  vi.stubGlobal('electronAPI', { factory, metadata, shell: { openExternal }, rooms: { onEvent: () => () => undefined } });
  useStore.setState((s) => {
    s.locale = 'en';
    s.notifications = [];
    s.securityNotices = [];
    s.a2aTasks = {};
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
  useStore.setState((s) => { s.notificationPanelVisible = false; });
});

describe('a failing required check in the Inbox', () => {
  it('is a to-do naming the workspace, the PR and the failing checks', () => {
    const row = item()?.querySelector<HTMLElement>('[data-inbox-row]');
    expect(row?.getAttribute('data-inbox-source')).toBe('ci');
    expect(host.querySelector('[data-inbox-group="todo"]')?.contains(row ?? null)).toBe(true);
    expect(row?.textContent).toContain('Build · CI failing');
    expect(row?.textContent).toContain('#7 · test (macos), lint');
  });

  it('opens the pull request from its link', () => {
    act(() => { item()?.querySelector<HTMLElement>('[data-inbox-ci-pr]')?.click(); });
    expect(openExternal).toHaveBeenCalledWith(URL_A);
  });

  it('goes to the pane that shows the PR', () => {
    useStore.setState((s) => { s.activeWorkspaceId = 'other'; });
    act(() => { item()?.querySelector<HTMLElement>('[data-inbox-ci-pane]')?.click(); });
    expect(useStore.getState().activeWorkspaceId).toBe('ws-1');
  });

  it('leaves when main drops it (checks green, PR closed, or the switch off)', async () => {
    todos = [];
    await act(async () => { changed?.(); });
    await settle();
    expect(item()).toBeNull();
  });

  describe('past the fix-cycle cap', () => {
    const showPaused = async (over: Partial<PrCiTodo> = {}) => {
      todos = [todo({ cycles: 3, nudgesPaused: true, ...over })];
      await act(async () => { changed?.(); });
      await settle();
    };

    it('says the agent is no longer nudged, and offers Resume nudges and Dismiss', async () => {
      await showPaused();
      expect(item()?.textContent).toContain('#7 · Failing pushes in a row: 3 · the agent is no longer nudged · test (macos), lint');
      expect(item()?.querySelector('[data-inbox-ci-resume]')?.getAttribute('title')).toContain('only starts the count over');
      act(() => { item()?.querySelector<HTMLElement>('[data-inbox-ci-resume]')?.click(); });
      expect(metadata.prCiTodoResume).toHaveBeenCalledWith(URL_A);
      act(() => { item()?.querySelector<HTMLElement>('[data-inbox-ci-dismiss]')?.click(); });
      expect(metadata.prCiTodoDismiss).toHaveBeenCalledWith(URL_A);
    });

    it('with no pane showing the PR: no Go to pane, and opening the row opens the pull request', async () => {
      await showPaused({ ptyId: '', failing: [] });
      expect(item()?.querySelector('[data-inbox-ci-pane]')).toBeNull();
      expect(item()?.textContent).toContain('#7 · Failing pushes in a row: 3');
      act(() => { item()?.querySelector<HTMLElement>('[data-inbox-row]')?.click(); });
      expect(openExternal).toHaveBeenCalledWith(URL_A);
    });

    it('with no pane, names no workspace, even one with a browser surface (an empty pty id)', async () => {
      const browserWs = {
        id: 'ws-2', name: 'Docs', activePaneId: 'pane-2',
        rootPane: { type: 'leaf', id: 'pane-2', activeSurfaceId: 'surf-2', surfaces: [{ id: 'surf-2', ptyId: '', title: 'web', shell: '', cwd: '' }] },
      } as unknown as Workspace;
      useStore.setState((s) => { s.workspaces = [browserWs, workspace]; });
      await showPaused({ ptyId: '' });
      expect(item()?.querySelector('[data-inbox-row]')?.textContent).toContain('pane · CI failing');
      expect(item()?.querySelector('[data-inbox-row]')?.textContent).not.toContain('Docs');
    });

    it('Dismiss: once the row leaves, focus goes to Close (no other row), not the page', async () => {
      await showPaused();
      act(() => { item()?.querySelector<HTMLElement>('[data-inbox-ci-dismiss]')?.focus(); });
      act(() => { item()?.querySelector<HTMLElement>('[data-inbox-ci-dismiss]')?.click(); });
      todos = [];
      await act(async () => { changed?.(); });
      await settle();
      await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });
      expect(item()).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.closest('[data-inbox-key]')).toBeNull();
    });

    it('a to-do under the cap has neither button', () => {
      expect(item()?.querySelector('[data-inbox-ci-resume]')).toBeNull();
      expect(item()?.querySelector('[data-inbox-ci-dismiss]')).toBeNull();
    });
  });
});
