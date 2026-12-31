// @vitest-environment jsdom
//
// The Chat view is opt-in while experimental (PR #1440). Off means the
// Terminal / Chat switch is not offered at all; on restores it, and a
// surface that was left in Chat comes back as Chat rather than being reset.
import { describe, it, expect, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// Whether the pane shows a chat-only view is the chat's own answer (ChatSurface); here the test gives it.
const chat = vi.hoisted(() => ({ shown: false }));
vi.mock('../../ChatV2/ChatSurface', async (original) => ({ ...(await original<object>()), useShowsChatV2: () => chat.shown }));

import SurfaceTabs, { PANE_ACTIONS_CLUSTER_WIDTH } from '../SurfaceTabs';
import { useStore } from '../../../stores';
import type { Surface, Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function activeWs(): Workspace {
  return useStore.getState().workspaces.find((w) => w.id === useStore.getState().activeWorkspaceId)!;
}

function mount(surfaces: Surface[]): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ws = activeWs();
  act(() => {
    root.render(React.createElement(SurfaceTabs, {
      surfaces, activeSurfaceId: surfaces[0]!.id, workspace: ws, paneId: ws.rootPane.id, paneActive: true,
      onSelect: () => undefined, onClose: () => undefined, onSplitHorizontal: () => undefined,
      onSplitVertical: () => undefined, onAddTerminal: () => undefined, onAddBrowser: () => undefined,
    }));
  });
}

const terminal = (viewMode?: 'terminal' | 'chat'): Surface =>
  ({ id: 's1', ptyId: 'pty-s1', title: 'shell', shell: 'bash', cwd: '/tmp', ...(viewMode ? { viewMode } : {}) });

describe('SurfaceTabs — Chat view is opt-in', () => {
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useStore.getState().setChatViewEnabled(false);
    chat.shown = false;
  });

  it('is off by default and offers no switch', () => {
    expect(useStore.getState().chatViewEnabled).toBe(false);
    mount([terminal()]);
    expect(container.querySelector('.wmux-chat-toggle')).toBeNull();
  });

  it('offers the switch once enabled, and keeps a surface that was in Chat', () => {
    act(() => useStore.getState().setChatViewEnabled(true));
    mount([terminal('chat')]);
    const pressed = [...container.querySelectorAll('[data-surface-view]')]
      .map((b) => `${(b as HTMLElement).dataset.surfaceView}:${b.getAttribute('aria-pressed')}`);
    expect(pressed).toEqual(['terminal:false', 'chat:true']);
  });

  it('withdraws the switch again when disabled, without touching the stored view', () => {
    act(() => useStore.getState().setChatViewEnabled(true));
    mount([terminal('chat')]);
    act(() => useStore.getState().setChatViewEnabled(false));
    expect(container.querySelector('.wmux-chat-toggle')).toBeNull();
  });

  it('keeps a chat pane\u2019s header to the switch and one menu, and a terminal pane\u2019s as it was', () => {
    act(() => useStore.getState().setChatViewEnabled(true));
    mount([terminal()]);
    const header = () => ({ toggle: container.querySelector('.wmux-chat-toggle') as HTMLElement, actions: container.querySelector('[data-pane-actions]') as HTMLElement });
    expect(header().actions.getAttribute('data-pane-actions')).not.toBe('overflow');
    expect(header().toggle.hasAttribute('data-chatv2')).toBe(false);
    expect(header().toggle.getAttribute('aria-label')).toBe('Show as chat');
    act(() => root.unmount());
    container.remove();
    chat.shown = true;
    mount([terminal('chat')]);
    expect(header().actions.getAttribute('data-pane-actions')).toBe('overflow');
    // It keeps the room of the actions it folds, so the switch does not move between the two views.
    expect(header().actions.style.width).toBe(`${PANE_ACTIONS_CLUSTER_WIDTH}px`);
    // The kind of chat is said by the switch, not by a label.
    expect(container.textContent).not.toContain('Chat only');
    expect(header().toggle.getAttribute('aria-label')).toBe('Show as chat \u00b7 Chat only');
    expect(header().toggle.title).toContain('nothing is typed into the terminal');
  });
});
