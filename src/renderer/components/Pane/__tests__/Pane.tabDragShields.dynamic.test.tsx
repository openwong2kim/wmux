// @vitest-environment jsdom
//
// #3547 — a <webview> (BrowserPanel, Preview's HtmlView) is another process,
// so it swallows dragover and the pane body under it never sees a dragged tab.
// While a tab drag is active the pane body lays four transparent strips, one
// per edge band, over its surfaces; a drag over a strip is a renderer event,
// so the body's capture handlers (paneEdgeDrop.ts) resolve the edge. The
// centre stays uncovered, so a text drop into a page still works.
//
// These tests mount the real SplitSurfaceView with a browser surface; jsdom
// has no layout, so the band geometry is checked through the inline styles
// and a stubbed body rect, not by hit-testing.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { SplitSurfaceView } from '../Pane';
import { usePaneEdgeDrop } from '../paneEdgeDrop';
import { TAB_MOVE_EDGE_BAND_PX } from '../paneDrag';
import { useStore } from '../../../stores';
import { beginTabMoveDrag, endTabMoveDrag } from '../../../utils/tabMoveDrag';
import type { PaneBranch, PaneLeaf, Surface, Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let saved: ReturnType<typeof useStore.getState>;

const browser: Surface = {
  id: 'b1', ptyId: '', title: 'Example', shell: '', cwd: '', surfaceType: 'browser', browserUrl: 'https://example.com',
};
const paneB: PaneLeaf = { id: 'B', type: 'leaf', surfaces: [browser], activeSurfaceId: 'b1' };

function seed(): void {
  const ws: Workspace = {
    id: 'ws1',
    name: 'one',
    rootPane: {
      id: 'root', type: 'branch', direction: 'horizontal', sizes: [50, 50],
      children: [
        { id: 'A', type: 'leaf', surfaces: [{ id: 't1', ptyId: 'pty-t1', title: 't1', shell: '', cwd: '' }, { id: 't2', ptyId: 'pty-t2', title: 't2', shell: '', cwd: '' }], activeSurfaceId: 't1' },
        paneB,
      ],
    } as PaneBranch,
    activePaneId: 'A',
    nextPaneOrdinal: 3,
  };
  act(() => {
    useStore.setState({ workspaces: [ws], activeWorkspaceId: 'ws1', paneGate: 'ready', readOnly: false, locale: 'en', tabMoveDragActive: false });
  });
}

function Harness() {
  const bodyProps = usePaneEdgeDrop('ws1', 'B');
  return (
    <SplitSurfaceView
      pane={paneB}
      workspaceId="ws1"
      activeSurfaceId="b1"
      isWorkspaceVisible
      onCloseSurface={vi.fn()}
      onPtyCreated={vi.fn()}
      emptyMessage="empty"
      split={null}
      bodyProps={bodyProps}
    />
  );
}

function mount(): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root.render(<Harness />); });
  const body = container.querySelector<HTMLElement>('[data-pane-body]')!;
  body.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
  return body;
}

function fire(el: Element, type: string, x: number, y: number) {
  const dt = { dropEffect: 'none', effectAllowed: 'copy', types: ['text/plain'], getData: () => 'md' };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dt });
  Object.defineProperty(event, 'clientX', { value: x });
  Object.defineProperty(event, 'clientY', { value: y });
  act(() => { el.dispatchEvent(event); });
  return { event, dt };
}

const shields = () => Array.from(container.querySelectorAll<HTMLElement>('[data-tab-drag-shield]'));
const shield = (edge: string) => container.querySelector<HTMLElement>(`[data-tab-drag-shield="${edge}"]`)!;

beforeEach(() => {
  saved = useStore.getState();
  seed();
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  endTabMoveDrag();
  act(() => {
    useStore.setState({ workspaces: saved.workspaces, activeWorkspaceId: saved.activeWorkspaceId, paneGate: saved.paneGate });
  });
});

describe('pane body tab-drag shields', () => {
  it('renders the four edge bands only while a tab drag is active', () => {
    const body = mount();
    expect(body.classList.contains('relative')).toBe(true);
    expect(container.querySelector('webview[data-surface-id="b1"]')).not.toBeNull();
    expect(shields()).toEqual([]);

    act(() => { beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' }); });
    expect(shields().map((s) => s.getAttribute('data-tab-drag-shield')).sort()).toEqual(['bottom', 'left', 'right', 'top']);
    for (const s of shields()) {
      expect(s.parentElement).toBe(body);
      expect(s.getAttribute('aria-hidden')).toBe('true');
      expect(s.style.position).toBe('absolute');
    }

    act(() => { endTabMoveDrag(); });
    expect(shields()).toEqual([]);
  });

  it('renders no bands for a tab dragged from another workspace', () => {
    // A cross-workspace drag keeps the old behaviour: a drop anywhere on a
    // terminal types its pane tag, so nothing may cover the terminal's edges.
    mount();
    act(() => { beginTabMoveDrag({ workspaceId: 'ws-other', paneId: 'X', surfaceId: 'x1' }); });
    expect(useStore.getState().tabMoveDragActive).toBe(true);
    expect(shields()).toEqual([]);

    act(() => { endTabMoveDrag(); });
    act(() => { beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' }); });
    expect(shields()).toHaveLength(4);
  });

  it('each band is one edge band thick and leaves the centre uncovered', () => {
    mount();
    act(() => { beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' }); });
    const px = `${TAB_MOVE_EDGE_BAND_PX}px`;
    expect(shield('left').style).toMatchObject({ left: '0px', top: '0px', bottom: '0px', width: px });
    expect(shield('right').style).toMatchObject({ right: '0px', top: '0px', bottom: '0px', width: px });
    expect(shield('top').style).toMatchObject({ top: '0px', left: '0px', right: '0px', height: px });
    expect(shield('bottom').style).toMatchObject({ bottom: '0px', left: '0px', right: '0px', height: px });
    // No band spans the body: nothing like the old full-cover `inset-0` shield.
    for (const s of shields()) {
      expect(s.classList.contains('inset-0')).toBe(false);
      expect(s.style.inset).toBe('');
    }
    // Above the surfaces, below the pane's drop indicator (zIndex 30).
    for (const s of shields()) {
      const z = Number(s.style.zIndex);
      expect(z).toBeGreaterThan(10);
      expect(z).toBeLessThan(30);
    }
  });

  it("a dragover on a band reaches the body's capture handler and sets the edge target", () => {
    mount();
    act(() => { beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' }); });

    const { event, dt } = fire(shield('right'), 'dragover', 390, 150);
    expect(event.defaultPrevented).toBe(true);
    expect(dt.dropEffect).toBe('copy');
    expect(useStore.getState().tabMoveDropTarget).toEqual({ paneId: 'B', kind: 'edge', edge: 'right' });

    fire(shield('top'), 'dragover', 200, 10);
    expect(useStore.getState().tabMoveDropTarget).toEqual({ paneId: 'B', kind: 'edge', edge: 'top' });
  });

  it('the centre is the webview\'s own: a dragover there is not claimed', () => {
    mount();
    act(() => { beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' }); });
    const webview = container.querySelector('webview[data-surface-id="b1"]')!;
    expect(webview.closest('[data-tab-drag-shield]')).toBeNull();

    const { event } = fire(webview, 'dragover', 200, 150);
    expect(event.defaultPrevented).toBe(false);
    expect(useStore.getState().tabMoveDropTarget).toBeNull();
  });
});
