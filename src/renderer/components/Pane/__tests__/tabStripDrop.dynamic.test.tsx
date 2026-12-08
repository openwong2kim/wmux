// @vitest-environment jsdom
//
// #3547 PR 2 — a tab strip as a drop zone for a dragged tab. The strip offers
// a drop only during a tab-move drag of its own workspace, only where the
// store would accept the move (a refused target, a no-op included, is not
// offered), and a drop hands the move to requestMoveSurface.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const requestMoveSurface = vi.fn(async () => ({ ok: true as const }));
vi.mock('../../../utils/moveSurface', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/moveSurface')>()),
  requestMoveSurface: (...args: unknown[]) => (requestMoveSurface as (...a: unknown[]) => unknown)(...args),
}));

import SurfaceTabs from '../SurfaceTabs';
import WorkTabs from '../WorkTabs';
import { useStore } from '../../../stores';
import { beginTabMoveDrag, endTabMoveDrag } from '../../../utils/tabMoveDrag';
import type { PaneBranch, PaneLeaf, Surface, Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let saved: ReturnType<typeof useStore.getState>;

function sf(id: string, surfaceType?: Surface['surfaceType']): Surface {
  return { id, ptyId: surfaceType ? '' : `pty-${id}`, title: id, shell: '', cwd: '', ...(surfaceType ? { surfaceType } : {}) };
}

function leaf(id: string, surfaces: Surface[]): PaneLeaf {
  return { id, type: 'leaf', surfaces, activeSurfaceId: surfaces[0].id };
}

/** ws1: A = [t1, t2, b1] | B = `bSurfaces`. */
function seed(bSurfaces: Surface[]): Workspace {
  const ws: Workspace = {
    id: 'ws1',
    name: 'one',
    rootPane: {
      id: 'root', type: 'branch', direction: 'horizontal', sizes: [50, 50],
      children: [leaf('A', [sf('t1'), sf('t2'), sf('b1', 'browser')]), leaf('B', bSurfaces)],
    } as PaneBranch,
    activePaneId: 'A',
    nextPaneOrdinal: 3,
  };
  act(() => {
    useStore.setState({ workspaces: [ws], activeWorkspaceId: 'ws1', paneGate: 'ready', readOnly: false, locale: 'en' });
  });
  return ws;
}

function mount(el: React.ReactElement): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root.render(el); });
}

function mountSurfaceTabs(ws: Workspace, surfaces: Surface[], ownStrip?: 'terminal'): void {
  mount(React.createElement(SurfaceTabs, {
    surfaces,
    activeSurfaceId: surfaces[0].id,
    workspace: ws,
    paneId: 'B',
    ownStrip,
    onSelect: () => undefined,
    onClose: () => undefined,
    onSplitHorizontal: () => undefined,
    onSplitVertical: () => undefined,
    onAddTerminal: () => undefined,
    onAddBrowser: () => undefined,
  }));
}

function mountWorkTabs(surfaces: Surface[]): void {
  mount(React.createElement(WorkTabs, {
    surfaces,
    shownId: surfaces[0].id,
    paneActive: false,
    focused: false,
    expanded: false,
    readOnly: false,
    tailGap: 0,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onToggleExpanded: vi.fn(),
    workspaceId: 'ws1',
    paneId: 'B',
  }));
}

/** jsdom has no layout: tabs 100px wide with a 2px gap from x = 0. */
function layoutTabs(attr: string): HTMLElement {
  const tabs = Array.from(container.querySelectorAll<HTMLElement>(`[${attr}]`));
  tabs.forEach((el, i) => {
    el.getBoundingClientRect = () => ({ left: i * 102, right: i * 102 + 100, top: 0, bottom: 30, width: 100, height: 30 }) as DOMRect;
  });
  const list = tabs[0].closest<HTMLElement>('.wmux-surface-tablist')!;
  list.getBoundingClientRect = () => ({ left: 0, right: 600, top: 0, bottom: 40, width: 600, height: 40 }) as DOMRect;
  return list;
}

function fire(el: Element, type: string, init: { x?: number; relatedTarget?: EventTarget | null } = {}) {
  const dt = { dropEffect: 'none', effectAllowed: 'copy', types: ['text/plain'], getData: () => 'md' };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dt });
  Object.defineProperty(event, 'clientX', { value: init.x ?? 0 });
  Object.defineProperty(event, 'clientY', { value: 10 });
  Object.defineProperty(event, 'relatedTarget', { value: init.relatedTarget ?? null });
  act(() => { el.dispatchEvent(event); });
  return { event, dt };
}

const target = () => useStore.getState().tabMoveDropTarget;
const caret = () => container.querySelector<HTMLElement>('[data-tab-move-caret]');

beforeEach(() => {
  saved = useStore.getState();
  requestMoveSurface.mockClear();
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  endTabMoveDrag();
  act(() => {
    useStore.setState({ workspaces: saved.workspaces, activeWorkspaceId: saved.activeWorkspaceId, paneGate: saved.paneGate });
  });
});

describe('terminal strip drop zone', () => {
  it('offers the gap under the pointer and draws the caret there', () => {
    const ws = seed([sf('t3'), sf('t4')]);
    mountSurfaceTabs(ws, [sf('t3'), sf('t4')], 'terminal');
    const list = layoutTabs('data-surface-tab-id');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });

    const { event, dt } = fire(list, 'dragover', { x: 150 });
    expect(event.defaultPrevented).toBe(true);
    expect(dt.dropEffect).toBe('copy');
    expect(target()).toEqual({ paneId: 'B', kind: 'strip', strip: 'terminal', index: 1 });
    // Centered on the boundary at x = 102 (2px wide).
    expect(caret()?.style.left).toBe('101px');
    expect(caret()?.style.backgroundColor).toBe('var(--accent-blue)');
  });

  it('does nothing without a tab-move drag, or for a drag from another workspace', () => {
    const ws = seed([sf('t3'), sf('t4')]);
    mountSurfaceTabs(ws, [sf('t3'), sf('t4')], 'terminal');
    const list = layoutTabs('data-surface-tab-id');
    expect(fire(list, 'dragover', { x: 150 }).event.defaultPrevented).toBe(false);

    beginTabMoveDrag({ workspaceId: 'ws-other', paneId: 'X', surfaceId: 'tx' });
    expect(fire(list, 'dragover', { x: 150 }).event.defaultPrevented).toBe(false);
    expect(target()).toBeNull();
  });

  it('does not offer a refused target: another strip kind, or a no-op', () => {
    const ws = seed([sf('t3'), sf('t4')]);
    mountSurfaceTabs(ws, [sf('t3'), sf('t4')], 'terminal');
    const list = layoutTabs('data-surface-tab-id');

    // A browser tab on a split pane's terminal strip: strip-mismatch.
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 'b1' });
    expect(fire(list, 'dragover', { x: 150 }).event.defaultPrevented).toBe(false);
    expect(target()).toBeNull();

    // t3 dropped back where it is: a no-op.
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'B', surfaceId: 't3' });
    expect(fire(list, 'dragover', { x: 10 }).event.defaultPrevented).toBe(false);
    // ...but past t4 it is a reorder.
    expect(fire(list, 'dragover', { x: 190 }).event.defaultPrevented).toBe(true);
    expect(target()).toEqual({ paneId: 'B', kind: 'strip', strip: 'terminal', index: 1 });
    // Moving back over the no-op gap takes the offer (and the caret) away.
    fire(list, 'dragover', { x: 10 });
    expect(target()).toBeNull();
    expect(caret()).toBeNull();
  });

  it('without a split, a work tab lands in the work strip, counted among work tabs only', () => {
    // B draws every tab in one strip: t3 | w2 | t4.
    const surfaces = [sf('t3'), sf('w2', 'browser'), sf('t4')];
    const ws = seed(surfaces);
    mountSurfaceTabs(ws, surfaces);
    const list = layoutTabs('data-surface-tab-id');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 'b1' });

    // Past the end: after w2, the only work tab, and the caret says so.
    expect(fire(list, 'dragover', { x: 300 }).event.defaultPrevented).toBe(true);
    expect(target()).toEqual({ paneId: 'B', kind: 'strip', strip: 'work', index: 1 });
    expect(caret()?.style.left).toBe('201px');
  });

  it('a drop hands the move to requestMoveSurface and clears the target', () => {
    const ws = seed([sf('t3'), sf('t4')]);
    mountSurfaceTabs(ws, [sf('t3'), sf('t4')], 'terminal');
    const list = layoutTabs('data-surface-tab-id');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(list, 'dragover', { x: 150 });

    const { event } = fire(list, 'drop', { x: 150 });
    expect(event.defaultPrevented).toBe(true);
    expect(requestMoveSurface).toHaveBeenCalledWith('ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'terminal', index: 1 });
    expect(target()).toBeNull();
    expect(caret()).toBeNull();
  });

  it('leaving the strip clears the target; moving between its tabs does not', () => {
    const ws = seed([sf('t3'), sf('t4')]);
    mountSurfaceTabs(ws, [sf('t3'), sf('t4')], 'terminal');
    const list = layoutTabs('data-surface-tab-id');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(list, 'dragover', { x: 150 });

    const t4 = container.querySelector('[data-surface-tab-id="t4"]')!;
    fire(container.querySelector('[data-surface-tab-id="t3"]')!, 'dragleave', { relatedTarget: t4 });
    expect(target()).not.toBeNull();

    fire(list, 'dragleave', { relatedTarget: document.body });
    expect(target()).toBeNull();
    expect(caret()).toBeNull();
  });

  // Chromium often reports a null relatedTarget on dragleave (e.g. crossing
  // into a child it does not track), so the pointer position decides.
  it('a dragleave with no relatedTarget clears only when the pointer left the strip', () => {
    const ws = seed([sf('t3'), sf('t4')]);
    mountSurfaceTabs(ws, [sf('t3'), sf('t4')], 'terminal');
    const list = layoutTabs('data-surface-tab-id');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(list, 'dragover', { x: 150 });

    fire(container.querySelector('[data-surface-tab-id="t3"]')!, 'dragleave', { x: 150, relatedTarget: null });
    expect(target()).not.toBeNull();
    expect(caret()).not.toBeNull();

    fire(list, 'dragleave', { x: 650, relatedTarget: null });
    expect(target()).toBeNull();
    expect(caret()).toBeNull();
  });
});

describe('work strip drop zone', () => {
  it('takes a work tab at the caret, refuses a terminal, and moves on drop', () => {
    const works = [sf('w1', 'browser'), sf('w2', 'browser')];
    seed([sf('t3'), ...works]);
    mountWorkTabs(works);
    const list = layoutTabs('data-work-tab-id');

    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    expect(fire(list, 'dragover', { x: 150 }).event.defaultPrevented).toBe(false);

    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 'b1' });
    expect(fire(list, 'dragover', { x: 150 }).event.defaultPrevented).toBe(true);
    expect(target()).toEqual({ paneId: 'B', kind: 'strip', strip: 'work', index: 1 });
    expect(caret()).not.toBeNull();

    fire(list, 'drop', { x: 150 });
    expect(requestMoveSurface).toHaveBeenCalledWith('ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work', index: 1 });
  });
});
