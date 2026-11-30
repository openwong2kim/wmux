// @vitest-environment jsdom
//
// #3547 — the palette's "Move tab to new pane right/down": the active pane's
// active tab, split off on that edge, through the same entry point the
// shortcuts use. The palette closes after.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import CommandPalette from '../CommandPalette';

const { moveActiveSurfaceToNewPane } = vi.hoisted(() => ({ moveActiveSurfaceToNewPane: vi.fn() }));
vi.mock('../../../utils/moveSurface', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/moveSurface')>()),
  moveActiveSurfaceToNewPane,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function row(label: string): HTMLElement | undefined {
  return Array.from(container.querySelectorAll<HTMLElement>('.overflow-y-auto > div')).find(
    (el) => el.textContent?.includes(label),
  );
}

beforeEach(() => {
  moveActiveSurfaceToNewPane.mockClear();
  Element.prototype.scrollIntoView = () => {
    /* jsdom has no layout to scroll */
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'darwin',
    plugins: { list: async () => ({ plugins: [], failures: [] }) },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => useStore.setState({ ...useStore.getInitialState(), locale: 'en', commandPaletteVisible: true }));
  act(() => root.render(createElement(CommandPalette)));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => useStore.setState(useStore.getInitialState()));
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('CommandPalette — Move tab to new pane', () => {
  it.each([
    ['Move tab to new pane right', 'right'],
    ['Move tab to new pane down', 'bottom'],
  ] as const)('"%s" splits the active tab off on the %s edge', (label, edge) => {
    const item = row(label);
    if (!item) throw new Error(`${label} not listed`);

    act(() => {
      item.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(moveActiveSurfaceToNewPane).toHaveBeenCalledTimes(1);
    expect(moveActiveSurfaceToNewPane).toHaveBeenCalledWith(edge);
    expect(useStore.getState().commandPaletteVisible).toBe(false);
  });
});
