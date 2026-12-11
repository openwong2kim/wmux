// @vitest-environment jsdom
//
// The link warning owns the keyboard while it is open. useKeyboard listens on
// window capture, ahead of the dialog, so without yielding a custom keybinding
// (F7 on Windows / Linux) types into the shell behind the dialog, and a binding
// on Enter runs instead of pressing the focused Cancel button.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createWorkspace } from '../../../shared/types';
import { getLeafPanes } from '../../../shared/paneUtils';
import { useStore } from '../../stores';
import { useKeyboard } from '../useKeyboard';
import { useComposeShortcut } from '../../components/AgentToolbar/useComposeShortcut';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const write = vi.fn();

beforeEach(() => {
  write.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'win32',
    window: { hide: vi.fn() },
    pty: { dispose: vi.fn(), create: vi.fn(), write },
  };
  const ws = createWorkspace('one');
  const leaf = getLeafPanes(ws.rootPane)[0];
  leaf.surfaces = [{ id: 's1', ptyId: 'pty-1', title: 'one', shell: 'bash', cwd: '.' }];
  leaf.activeSurfaceId = 's1';
  act(() => {
    useStore.setState((state) => {
      state.workspaces = [ws];
      state.activeWorkspaceId = ws.id;
      state.appRoute = 'workspaces';
      state.shortcutOverrides = {};
      state.customKeybindings = [
        { key: 'F7', label: 'seven', command: 'echo seven', sendEnter: true },
        { key: 'Enter', label: 'enter', command: 'echo enter', sendEnter: true },
      ] as typeof state.customKeybindings;
      state.toolbarPopover = null;
      state.linkWarning = null;
      state.prefixMode = false;
    });
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  function Harness(): null {
    useKeyboard();
    useComposeShortcut();
    return null;
  }
  act(() => root.render(React.createElement(Harness)));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => { useStore.setState({ linkWarning: null, toolbarPopover: null }); });
});

const openWarning = () => act(() => {
  useStore.getState().showLinkWarning({ href: 'https://example.com/', kind: 'local', open: vi.fn() });
});

/** Press a key on the dialog's focused button, as the user would. */
async function press(init: KeyboardEventInit): Promise<KeyboardEvent> {
  const button = document.createElement('button');
  container.appendChild(button);
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  await act(async () => { button.dispatchEvent(event); });
  return event;
}

describe('keyboard shortcuts while the link warning is open', () => {
  it.each(['F7', 'Enter'])('runs a custom %s keybinding when no warning is open', async (key) => {
    const event = await press({ key, code: key });
    expect(event.defaultPrevented).toBe(true);
    expect(write).toHaveBeenCalled();
  });

  it.each(['F7', 'Enter'])('types nothing for a custom %s keybinding, and leaves the key to the dialog', async (key) => {
    openWarning();
    const event = await press({ key, code: key });
    expect(write).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('does not enter prefix mode', async () => {
    openWarning();
    const event = await press({ key: 'b', code: 'KeyB', ctrlKey: true });
    expect(useStore.getState().prefixMode).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it('does not run a prefix command armed before the warning opened', async () => {
    act(() => { useStore.getState().setPrefixMode(true); });
    openWarning();
    const event = await press({ key: 'b', code: 'KeyB', ctrlKey: true });
    expect(write).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it.each(['Tab', 'Escape', ' '])('leaves %j to the dialog', async (key) => {
    openWarning();
    const event = await press({ key });
    expect(event.defaultPrevented).toBe(false);
  });

  it('opens Rich Input on Ctrl+G when no warning is open', async () => {
    await press({ key: 'g', code: 'KeyG', ctrlKey: true });
    expect(useStore.getState().toolbarPopover).toBe('rich');
  });

  it('does not open Rich Input, which types into the shell', async () => {
    openWarning();
    await press({ key: 'g', code: 'KeyG', ctrlKey: true });
    expect(useStore.getState().toolbarPopover).toBeNull();
  });
});
