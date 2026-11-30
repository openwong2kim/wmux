// @vitest-environment jsdom
//
// #3547 PR 2 — a pane body's 48px edge bands take a dragged tab and split the
// pane. The band claims the event in the capture phase (so the terminal under
// it never types the pane tag); the center, and a refused split, fall through.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const requestMoveSurface = vi.fn(async () => ({ ok: true as const }));
vi.mock('../../../utils/moveSurface', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/moveSurface')>()),
  requestMoveSurface: (...args: unknown[]) => (requestMoveSurface as (...a: unknown[]) => unknown)(...args),
}));

import { usePaneEdgeDrop } from '../paneEdgeDrop';
import { useStore } from '../../../stores';
import { beginTabMoveDrag, endTabMoveDrag } from '../../../utils/tabMoveDrag';
import type { PaneBranch, PaneLeaf, Surface, Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let saved: ReturnType<typeof useStore.getState>;
/** What the surface under the body saw (a terminal's bubble handlers). */
let innerSaw: string[];

function sf(id: string): Surface {
  return { id, ptyId: `pty-${id}`, title: id, shell: '', cwd: '' };
}

function leaf(id: string, surfaces: Surface[]): PaneLeaf {
  return { id, type: 'leaf', surfaces, activeSurfaceId: surfaces[0].id };
}

function seed(): void {
  const ws: Workspace = {
    id: 'ws1',
    name: 'one',
    rootPane: {
      id: 'root', type: 'branch', direction: 'horizontal', sizes: [50, 50],
      children: [leaf('A', [sf('t1'), sf('t2')]), leaf('B', [sf('t3')])],
    } as PaneBranch,
    activePaneId: 'A',
    nextPaneOrdinal: 3,
  };
  act(() => {
    useStore.setState({ workspaces: [ws], activeWorkspaceId: 'ws1', paneGate: 'ready', readOnly: false });
  });
}

function Body({ paneId }: { paneId: string }) {
  const props = usePaneEdgeDrop('ws1', paneId);
  return (
    <div {...props}>
      <div
        data-inner
        onDragOver={(e) => { innerSaw.push('dragover'); e.preventDefault(); }}
        onDrop={() => { innerSaw.push('drop'); }}
      />
    </div>
  );
}

function mount(paneId: string): { body: HTMLElement; inner: HTMLElement } {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root.render(<Body paneId={paneId} />); });
  const body = container.querySelector<HTMLElement>('[data-pane-body]')!;
  body.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
  return { body, inner: container.querySelector<HTMLElement>('[data-inner]')! };
}

function fire(el: Element, type: string, x: number, y: number, relatedTarget: EventTarget | null = null) {
  const dt = { dropEffect: 'none', effectAllowed: 'copy', types: ['text/plain'], getData: () => 'md' };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dt });
  Object.defineProperty(event, 'clientX', { value: x });
  Object.defineProperty(event, 'clientY', { value: y });
  Object.defineProperty(event, 'relatedTarget', { value: relatedTarget });
  act(() => { el.dispatchEvent(event); });
  return { event, dt };
}

const target = () => useStore.getState().tabMoveDropTarget;

beforeEach(() => {
  saved = useStore.getState();
  innerSaw = [];
  requestMoveSurface.mockClear();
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

describe('pane body edge bands', () => {
  it('a dragover in a band claims the event before the surface and sets the edge target', () => {
    const { inner } = mount('B');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });

    const { event, dt } = fire(inner, 'dragover', 390, 150);
    expect(event.defaultPrevented).toBe(true);
    expect(dt.dropEffect).toBe('copy');
    expect(innerSaw).toEqual([]);
    expect(target()).toEqual({ paneId: 'B', kind: 'edge', edge: 'right' });
  });

  it('the center falls through to the surface and clears our target', () => {
    const { inner } = mount('B');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(inner, 'dragover', 390, 150);

    fire(inner, 'dragover', 200, 150);
    expect(innerSaw).toEqual(['dragover']);
    expect(target()).toBeNull();
  });

  it('a drop in a band splits the pane through requestMoveSurface', () => {
    const { inner } = mount('B');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(inner, 'dragover', 200, 10);
    expect(target()).toEqual({ paneId: 'B', kind: 'edge', edge: 'top' });

    const { event } = fire(inner, 'drop', 200, 10);
    expect(event.defaultPrevented).toBe(true);
    expect(innerSaw).toEqual([]);
    expect(requestMoveSurface).toHaveBeenCalledWith('ws1', 't1', { kind: 'split', paneId: 'B', edge: 'top' });
    expect(target()).toBeNull();
  });

  it('a drop in the center is left to the surface', () => {
    const { inner } = mount('B');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(inner, 'drop', 200, 150);
    expect(innerSaw).toEqual(['drop']);
    expect(requestMoveSurface).not.toHaveBeenCalled();
  });

  it("a single-tab pane's own edge is refused (no-op) and not claimed", () => {
    const { inner } = mount('B');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'B', surfaceId: 't3' });
    const { event } = fire(inner, 'dragover', 390, 150);
    expect(innerSaw).toEqual(['dragover']);
    expect(event.defaultPrevented).toBe(true); // the surface's own handler, not ours
    expect(target()).toBeNull();
  });

  it("the source pane's edge is offered when it holds other tabs", () => {
    const { inner } = mount('A');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(inner, 'dragover', 5, 150);
    expect(target()).toEqual({ paneId: 'A', kind: 'edge', edge: 'left' });
  });

  it('ignores drags that are not tab moves, or from another workspace', () => {
    const { inner } = mount('B');
    fire(inner, 'dragover', 390, 150);
    expect(innerSaw).toEqual(['dragover']);

    beginTabMoveDrag({ workspaceId: 'ws-other', paneId: 'X', surfaceId: 'tx' });
    fire(inner, 'dragover', 390, 150);
    expect(innerSaw).toEqual(['dragover', 'dragover']);
    expect(target()).toBeNull();
  });

  it('leaving the body clears the edge target', () => {
    const { body, inner } = mount('B');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(inner, 'dragover', 390, 150);
    fire(inner, 'dragleave', 390, 150, body);
    expect(target()).not.toBeNull();
    fire(body, 'dragleave', 401, 150, document.body);
    expect(target()).toBeNull();
  });

  it('a dragleave with no relatedTarget clears only when the pointer left the body', () => {
    const { body, inner } = mount('B');
    beginTabMoveDrag({ workspaceId: 'ws1', paneId: 'A', surfaceId: 't1' });
    fire(inner, 'dragover', 390, 150);
    fire(inner, 'dragleave', 390, 150, null);
    expect(target()).not.toBeNull();
    fire(body, 'dragleave', 401, 150, null);
    expect(target()).toBeNull();
  });
});
