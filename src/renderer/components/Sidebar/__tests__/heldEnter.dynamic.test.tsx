// @vitest-environment jsdom
//
// Two rows in the sidebar destroy something with one button that first arms
// and then confirms. It keeps the focus in between, so a held Enter must stop
// at the armed step.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import { pressEnter } from '../../ui/__tests__/heldEnter';
import ArchivedWorkspaces from '../ArchivedWorkspaces';
import OrphanSessions from '../OrphanSessions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const before = useStore.getState();

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useStore.setState(before, true);
});

const focus = (selector: string) => act(() => (container.querySelector(selector) as HTMLButtonElement).focus());

describe('a held Enter in the sidebar', () => {
  it('arms the permanent delete of an archived workspace; a fresh Enter deletes it', () => {
    const remove = vi.fn();
    useStore.setState({
      archivedWorkspaces: [{ id: 'a1', name: 'Old', archivedAt: 1 }] as never,
      deleteArchivedWorkspace: remove,
    });
    act(() => root.render(createElement(ArchivedWorkspaces)));
    act(() => (container.querySelector('[aria-expanded]') as HTMLButtonElement).click());
    focus('[title="Delete permanently"]');
    pressEnter();
    pressEnter(true);
    pressEnter(true);
    expect(remove).not.toHaveBeenCalled();
    pressEnter();
    expect(remove).toHaveBeenCalledWith('a1');
  });

  it('arms the end of a session without a pane; a fresh Enter ends it', () => {
    const dispose = vi.fn(async () => undefined);
    useStore.setState({
      orphanSessions: [{ id: 's1', cwd: '/r' }] as never,
      disposeOrphanSession: dispose as never,
      refreshOrphanSessions: (async () => undefined) as never,
      recomputeOrphanSessions: (() => undefined) as never,
    });
    act(() => root.render(createElement(OrphanSessions)));
    focus('[data-orphan-sessions] button:last-of-type');
    pressEnter();
    expect(document.activeElement?.hasAttribute('data-orphan-kill-confirm')).toBe(true);
    pressEnter(true);
    pressEnter(true);
    expect(dispose).not.toHaveBeenCalled();
    pressEnter();
    expect(dispose).toHaveBeenCalledWith('s1');
  });
});
