// @vitest-environment jsdom
//
// #3547 PR 2 — a tab dragged onto a terminal. The pane body's 48px edge bands
// split the pane (Pane's capture handler); the terminal's own text drop stands
// down there as a backstop, so the pane tag is typed only in the center.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const pastePtyChunked = vi.fn(async () => undefined);
vi.mock('../../../utils/clipboardChunk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/clipboardChunk')>()),
  pastePtyChunked: (...args: unknown[]) => (pastePtyChunked as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('../../../hooks/useTerminal', () => ({
  useTerminal: () => ({
    terminal: { current: null },
    terminalInstance: null,
    fit: vi.fn(),
    searchAddonRef: { current: null },
    findNext: vi.fn(),
    findPrevious: vi.fn(),
    clearSearch: vi.fn(),
    getScrollPosition: () => 0,
    scrollToLine: vi.fn(),
    retryConnection: vi.fn(),
  }),
  copySelectionWithFeedback: vi.fn(),
  getPaneSyncUi: () => null,
  subscribePaneSyncUi: () => (): void => undefined,
}));
vi.mock('../SearchBar', () => ({ default: () => null }));
vi.mock('../ViCopyMode', () => ({ default: () => null }));
vi.mock('../BookmarkIndicator', () => ({ default: () => null }));
vi.mock('../ContextMenu', () => ({ default: () => null }));
vi.mock('../ScrollToBottomButton', () => ({ default: () => null }));

import TerminalComponent from '../Terminal';
import { useStore } from '../../../stores';
import { beginTabMoveDrag, endTabMoveDrag } from '../../../utils/tabMoveDrag';
import { beginPaneTagDrag, endPaneTagDrag } from '../../../utils/paneTagDrag';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MD = '# Pane w1-2\n- Pane ID: p2';
let host: HTMLDivElement;
let root: Root;

function fire(el: Element, type: string, x: number, y: number) {
  const dt = { dropEffect: 'none', effectAllowed: 'copy', types: ['text/plain'], files: [], items: [], getData: (k: string) => (k === 'text/plain' ? MD : '') };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dt });
  Object.defineProperty(event, 'clientX', { value: x });
  Object.defineProperty(event, 'clientY', { value: y });
  act(() => { el.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  // The pane body the terminal sits in: 400 x 300 at the origin.
  host = document.createElement('div');
  host.setAttribute('data-pane-body', '');
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
  document.body.appendChild(host);
  root = createRoot(host);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    pty: { create: vi.fn(), dispose: vi.fn(), cancelCreate: vi.fn(), write: vi.fn() },
  };
  pastePtyChunked.mockClear();
  act(() => {
    root.render(<TerminalComponent ptyId="pty-1" shell="bash" cwd="/tmp" workspaceId="ws1" surfaceId="s1" />);
  });
  // What a tab drag sets up (tabDragSource.startTabDrag).
  beginPaneTagDrag(MD, '#w1-2');
  act(() => { useStore.getState().setTerminalTextDropDragActive(true); });
  beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'p2', surfaceId: 's9' });
});

afterEach(() => {
  endTabMoveDrag();
  endPaneTagDrag();
  act(() => { useStore.getState().setTerminalTextDropDragActive(false); });
  act(() => root.unmount());
  host.remove();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const xtermHost = () => host.querySelector<HTMLElement>('div[draggable="false"]')!;

describe('terminal text drop during a tab move (#3547)', () => {
  it('stands down in an edge band: no drop offered, nothing typed', () => {
    expect(fire(xtermHost(), 'dragover', 10, 150).defaultPrevented).toBe(false);
    expect(fire(xtermHost(), 'drop', 10, 150).defaultPrevented).toBe(false);
    expect(pastePtyChunked).not.toHaveBeenCalled();
  });

  it('types the pane tag in the center', () => {
    expect(fire(xtermHost(), 'dragover', 200, 150).defaultPrevented).toBe(true);
    expect(fire(xtermHost(), 'drop', 200, 150).defaultPrevented).toBe(true);
    expect(pastePtyChunked).toHaveBeenCalledTimes(1);
    expect((pastePtyChunked.mock.calls[0] as unknown[])[1]).toBe('#w1-2 ');
  });

  it('a text drag that is not a tab move still drops anywhere', () => {
    endTabMoveDrag();
    expect(fire(xtermHost(), 'drop', 10, 150).defaultPrevented).toBe(true);
    expect(pastePtyChunked).toHaveBeenCalledTimes(1);
  });

  // The pane's edge handler claims only drags from its own workspace, so a
  // tab from another workspace (multiview) types its tag in the band as before.
  it('a tab from another workspace still types the tag in an edge band', () => {
    beginTabMoveDrag({ workspaceId: 'ws-other', paneId: 'p7', surfaceId: 's7' });
    expect(fire(xtermHost(), 'dragover', 10, 150).defaultPrevented).toBe(true);
    expect(fire(xtermHost(), 'drop', 10, 150).defaultPrevented).toBe(true);
    expect(pastePtyChunked).toHaveBeenCalledTimes(1);
    expect((pastePtyChunked.mock.calls[0] as unknown[])[1]).toBe('#w1-2 ');
  });
});
