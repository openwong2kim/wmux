// @vitest-environment jsdom
//
// A tab a chat-v2 chat holds in chat view reads as its agent, not as the
// anchor shell ("Zsh"). The label is derived, never written to the title, so
// it ends with the chat.
import { describe, it, expect, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import SurfaceTabs from '../SurfaceTabs';
import { useStore } from '../../../stores';
import { agentRow } from '../../../../shared/agentIdentity';
import type { Surface, Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PTY = 'pty-chat-title';
let container: HTMLDivElement;
let root: Root;

function mount(surfaces: Surface[]): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ws: Workspace = useStore.getState().workspaces.find((w) => w.id === useStore.getState().activeWorkspaceId)!;
  act(() => {
    root.render(React.createElement(SurfaceTabs, {
      surfaces, activeSurfaceId: surfaces[0]!.id, workspace: ws, paneId: ws.rootPane.id, paneActive: true,
      onSelect: () => undefined, onClose: () => undefined, onSplitHorizontal: () => undefined,
      onSplitVertical: () => undefined, onAddTerminal: () => undefined, onAddBrowser: () => undefined,
    }));
  });
}

const tabText = () => container.querySelector('.wmux-surface-tab .truncate')?.textContent;
const chatSurface = (): Surface => ({ id: 's1', ptyId: PTY, title: 'Zsh', shell: 'zsh', cwd: '/tmp', viewMode: 'chat' });
/** A chat holds the pane (`agent`) or let go of it (null), as the daemon's chat host publishes it. */
const holds = (agent: 'claude' | 'codex' | null) => useStore.getState().setSurfaceChatHolds(PTY, agent);

describe('SurfaceTabs — a chat tab is named after its agent', () => {
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    act(() => holds(null));
    useStore.getState().setChatViewEnabled(false);
  });

  it('follows the chat: agent name while it holds the pane, the shell title once it hands off', () => {
    act(() => useStore.getState().setChatViewEnabled(true));
    mount([chatSurface()]);
    expect(tabText()).toBe('Zsh');
    act(() => holds('codex'));
    expect(tabText()).toBe(agentRow('codex')!.display);
    act(() => holds(null));
    expect(tabText()).toBe('Zsh');
  });

  it('a rename starts from the name the tab shows: the agent while a chat holds it, else its title', () => {
    act(() => useStore.getState().setChatViewEnabled(true));
    mount([chatSurface()]);
    const renameField = (): HTMLInputElement | null => {
      act(() => { container.querySelector('.wmux-surface-tab')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
      return container.querySelector('input');
    };
    act(() => holds('codex'));
    // Left unchanged, the agent's name is not written as the tab's own (it would stop following the chat);
    // an edited name is.
    const renamed: string[] = [];
    const realRename = useStore.getState().renameSurface;
    act(() => useStore.setState({ renameSurface: (_id: string, name: string) => { renamed.push(name); } }));
    try {
      const field = renameField()!;
      expect(field.value).toBe(agentRow('codex')!.display);
      act(() => { field.blur(); });
      expect(container.querySelector('input')).toBeNull();
      expect(renamed).toEqual([]);
      const edited = renameField()!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(edited, 'my chat');
        edited.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => { edited.blur(); });
      expect(renamed).toEqual(['my chat']);
    } finally {
      act(() => useStore.setState({ renameSurface: realRename }));
    }
    act(() => { root.unmount(); });
    container.remove();
    act(() => holds(null));
    mount([chatSurface()]);
    expect(renameField()?.value).toBe('Zsh');
  });
});
