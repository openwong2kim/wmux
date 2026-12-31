// @vitest-environment jsdom
//
// Ctrl+Shift+T shows the worker's terminal beside a bot's chat, and is a
// shortcut only while the open chat has one: anywhere else a custom keybinding
// on it runs, and a pane gets no ^T from it.
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onToggleBotsTerminal } from '../../components/Bots/botsTerminalKey';
import { useKeyboard } from '../useKeyboard';
import { readSourceText } from '../../../test-utils/sourceText';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function press(repeat = false): boolean {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, shiftKey: true, key: 'T', code: 'KeyT', repeat });
  act(() => { window.dispatchEvent(event); });
  return event.defaultPrevented;
}

function mount(): void {
  (window as unknown as { electronAPI: unknown }).electronAPI = { platform: 'linux', pty: { write: vi.fn() } };
  const el = document.createElement('div');
  const root = createRoot(el);
  function Harness(): null {
    useKeyboard();
    return null;
  }
  act(() => root.render(React.createElement(Harness)));
  cleanups.push(() => act(() => root.unmount()));
}

describe('the Bots page terminal key', () => {
  it('toggles once per press while the open chat has a terminal, and is left alone otherwise', () => {
    mount();
    expect(press()).toBe(false);
    let toggle: (() => void) | null = vi.fn();
    const shown = toggle;
    const off = onToggleBotsTerminal(() => toggle);
    expect([press(), press(true)]).toEqual([true, true]);
    expect(shown).toHaveBeenCalledTimes(1);
    // Another chat, with no worker.
    toggle = null;
    expect(press()).toBe(false);
    toggle = shown;
    off();
    expect(press()).toBe(false);
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it('is not sent to a pane when it is not the page\'s: it falls to the Ctrl+Shift rule', () => {
    // jsdom cannot run xterm's key handler, so the wiring is pinned here.
    const src = readSourceText('src/renderer/hooks/useTerminal.ts');
    const at = src.indexOf("shortcut === 'toggleBotsTerminal' && botsTerminalToggle() === null) {");
    const rule = src.indexOf("return false; // all other Ctrl+Shift combos");
    expect(at).toBeGreaterThan(0);
    expect(rule).toBeGreaterThan(at);
    expect(src.slice(at, src.indexOf('} else if', at))).not.toContain('return');
  });
});
