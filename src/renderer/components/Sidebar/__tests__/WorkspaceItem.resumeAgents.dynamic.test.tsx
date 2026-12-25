// @vitest-environment jsdom
//
// The row menu's "Resume agents after a restart": it shows the state that
// counts, writes the workspace's own choice, and says once that the agents wait
// for wmux when wmux does not start at login.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import WorkspaceItem from '../WorkspaceItem';
import { useStore } from '../../../stores';
import { createWorkspace, type Workspace } from '../../../../shared/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let ws: Workspace;
const other = createWorkspace('other');
const get = vi.fn();
const noop = () => undefined;

async function openMenu(): Promise<void> {
  await act(async () => {
    root.render(createElement(WorkspaceItem, {
      workspaceId: ws.id, isActive: false, isMultiview: false, index: 0,
      onSelect: noop, onCtrlSelect: noop, onRename: noop, onClose: noop, onArchive: noop,
      onCopyInfo: noop, onDuplicate: noop, onReorder: noop,
    }));
  });
  act(() => {
    container.querySelector('[role="treeitem"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
}
const item = () => container.querySelector<HTMLButtonElement>('[data-workspace-action="resume-agents"]');
const click = () => act(async () => { item()!.click(); });
const choiceOf = (id: string) => useStore.getState().workspaces.find((w) => w.id === id)?.resumeAgentsOnStart;
const toasts = () => useStore.getState().toasts;

beforeEach(() => {
  ws = createWorkspace('app');
  get.mockReset().mockResolvedValue({ enabled: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = { platform: 'darwin', autostart: { get } };
  useStore.setState({ ...useStore.getInitialState(), locale: 'en', workspaces: [ws, other], activeWorkspaceId: other.id });
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('workspace row — Resume agents after a restart', () => {
  it('marks this workspace only, and taking it back leaves no choice behind', async () => {
    await openMenu();
    expect(item()?.getAttribute('aria-checked')).toBe('false');
    expect(item()?.title).toContain('goes on when you open it');
    await click();
    expect(item()).toBeNull(); // the menu closed
    expect(choiceOf(ws.id)).toBe(true);
    expect(choiceOf(other.id)).toBeUndefined();

    await openMenu();
    expect(item()?.getAttribute('aria-checked')).toBe('true');
    await click();
    expect(choiceOf(ws.id)).toBeUndefined();
  });

  it('shows the app setting while there is no own choice, and can leave the workspace out', async () => {
    act(() => useStore.setState({ claudeResumeOnStart: true }));
    await openMenu();
    expect(item()?.getAttribute('aria-checked')).toBe('true');
    expect(item()?.title).toContain('On for all workspaces');
    await click();
    expect(choiceOf(ws.id)).toBe(false);
    await openMenu();
    expect(item()?.getAttribute('aria-checked')).toBe('false');
    expect(get).not.toHaveBeenCalled(); // switching off says nothing
    // On again is this workspace's own choice, and the tooltip tells the two apart.
    await click();
    expect(choiceOf(ws.id)).toBe(true);
    await openMenu();
    expect(item()?.title).toContain('Turned on here');
  });

  it('says once that the agents wait for wmux when it does not start at login, with the way there', async () => {
    get.mockResolvedValue({ enabled: false });
    await openMenu();
    await click();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].message).toContain('does not start at login');
    act(() => toasts()[0].action!.onClick());
    expect(useStore.getState().settingsInitialTab).toBe('general');
    expect(useStore.getState().appRoute).toBe('settings');
  });

  it('says nothing when wmux starts at login, or where there is no such setting', async () => {
    await openMenu();
    await click();
    expect(get).toHaveBeenCalledTimes(1);
    (window as unknown as { electronAPI: unknown }).electronAPI = { platform: 'linux', autostart: { get } };
    await openMenu();
    await click();
    await openMenu();
    await click();
    expect(get).toHaveBeenCalledTimes(1);
    expect(toasts()).toHaveLength(0);
  });
});
