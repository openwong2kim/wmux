// @vitest-environment jsdom
//
// Tab drag source (#3547 PR 2): a tab drag still exports the whole pane's
// markdown as text/plain only (Claude Desktop rejects other types), and now
// also records which tab is being dragged so in-app drop zones can move it.
// Work tabs (browser, editor) become draggable through the same path.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import SurfaceTabs from '../SurfaceTabs';
import WorkTabs from '../WorkTabs';
import { useStore } from '../../../stores';
import { endTabMoveDrag, getTabMoveDrag } from '../../../utils/tabMoveDrag';
import { paneTagDropText } from '../../../utils/paneTagDrag';
import { findPane } from '../../../../shared/paneUtils';
import type { PaneLeaf, Surface, Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let savedWorkspaces: Workspace[];

const terminals: Surface[] = [
  { id: 't1', ptyId: 'pty-t1', title: 'one', shell: 'bash', cwd: '/tmp' },
  { id: 't2', ptyId: 'pty-t2', title: 'two', shell: 'bash', cwd: '/tmp' },
];
const work: Surface[] = [
  { id: 'b1', ptyId: '', title: 'Example', shell: '', cwd: '', surfaceType: 'browser', browserUrl: 'https://example.com' },
];

/** The active workspace, with its active leaf holding our tabs. */
function seedWorkspace(): { ws: Workspace; paneId: string } {
  const st = useStore.getState();
  const ws = structuredClone(st.workspaces.find((w) => w.id === st.activeWorkspaceId)!);
  const leaf = findPane(ws.rootPane, ws.activePaneId) as PaneLeaf;
  leaf.surfaces = [...terminals, ...work];
  leaf.activeSurfaceId = 't1';
  act(() => {
    useStore.setState({ workspaces: st.workspaces.map((w) => (w.id === ws.id ? ws : w)) });
  });
  return { ws, paneId: leaf.id };
}

interface FakeDataTransfer {
  data: Record<string, string>;
  effectAllowed: string;
  dropEffect: string;
  setData: (k: string, v: string) => void;
  getData: (k: string) => string;
  readonly types: string[];
}

function fakeDataTransfer(): FakeDataTransfer {
  const data: Record<string, string> = {};
  return {
    data,
    effectAllowed: 'all',
    dropEffect: 'none',
    setData: (k, v) => { data[k] = v; },
    getData: (k) => data[k] ?? '',
    get types() { return Object.keys(data); },
  };
}

function fireDrag(el: Element, type: string, dt: FakeDataTransfer = fakeDataTransfer()): { event: Event; dt: FakeDataTransfer } {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dt });
  act(() => { el.dispatchEvent(event); });
  return { event, dt };
}

function mountSurfaceTabs(ws: Workspace, paneId: string): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      React.createElement(SurfaceTabs, {
        surfaces: terminals,
        activeSurfaceId: 't1',
        workspace: ws,
        paneId,
        paneActive: true,
        onSelect: () => undefined,
        onClose: () => undefined,
        onSplitHorizontal: () => undefined,
        onSplitVertical: () => undefined,
        onAddTerminal: () => undefined,
        onAddBrowser: () => undefined,
      }),
    );
  });
}

function mountWorkTabs(ws: Workspace, paneId: string, extra: Partial<React.ComponentProps<typeof WorkTabs>> = {}): React.ComponentProps<typeof WorkTabs> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const props: React.ComponentProps<typeof WorkTabs> = {
    surfaces: work,
    shownId: 'b1',
    paneActive: true,
    focused: false,
    expanded: false,
    readOnly: false,
    tailGap: 0,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onToggleExpanded: vi.fn(),
    workspaceId: ws.id,
    paneId,
    ...extra,
  };
  act(() => { root.render(React.createElement(WorkTabs, props)); });
  return props;
}

beforeEach(() => {
  savedWorkspaces = useStore.getState().workspaces;
  act(() => { useStore.setState({ locale: 'en' }); });
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  endTabMoveDrag();
  act(() => { useStore.setState({ workspaces: savedWorkspaces, terminalTextDropDragActive: false }); });
  vi.useRealTimers();
});

describe('terminal tab drag source', () => {
  it('records the dragged tab and still exports text/plain only, as a copy', () => {
    const { ws, paneId } = seedWorkspace();
    mountSurfaceTabs(ws, paneId);
    const tab = container.querySelector('[data-surface-tab-id="t2"]')!;
    expect(tab.getAttribute('draggable')).toBe('true');

    const { event, dt } = fireDrag(tab, 'dragstart');
    expect(event.defaultPrevented).toBe(false);
    expect(getTabMoveDrag()).toEqual({ workspaceId: ws.id, paneId, surfaceId: 't2' });
    expect(useStore.getState().tabMoveDragActive).toBe(true);
    expect(Object.keys(dt.data)).toEqual(['text/plain']);
    // The export is still the whole pane, not just the dragged tab.
    expect(dt.data['text/plain']).toContain(`- Pane ID: ${paneId}`);
    expect(dt.effectAllowed).toBe('copy');
    expect(useStore.getState().terminalTextDropDragActive).toBe(true);
  });

  it("the tab's dragend clears the move, pane-tag and text-drop state", () => {
    const { ws, paneId } = seedWorkspace();
    mountSurfaceTabs(ws, paneId);
    const tab = container.querySelector('[data-surface-tab-id="t1"]')!;
    const { dt } = fireDrag(tab, 'dragstart');
    act(() => { useStore.getState().setTabMoveDropTarget({ paneId, kind: 'edge', edge: 'left' }); });

    fireDrag(tab, 'dragend', dt);
    expect(getTabMoveDrag()).toBeNull();
    expect(useStore.getState().tabMoveDragActive).toBe(false);
    expect(useStore.getState().tabMoveDropTarget).toBeNull();
    expect(useStore.getState().terminalTextDropDragActive).toBe(false);
    expect(paneTagDropText(dt.data['text/plain']!)).toBeNull();
  });

  /** Everything startTabDrag set is undone: move, pane tag and text-drop gate. */
  function expectFullyCleared(md: string): void {
    expect(getTabMoveDrag()).toBeNull();
    expect(useStore.getState().tabMoveDragActive).toBe(false);
    expect(useStore.getState().tabMoveDropTarget).toBeNull();
    expect(useStore.getState().terminalTextDropDragActive).toBe(false);
    expect(paneTagDropText(md)).toBeNull();
  }

  it('a window dragend or drop runs the full teardown (drop after a tick)', () => {
    const { ws, paneId } = seedWorkspace();
    mountSurfaceTabs(ws, paneId);
    const tab = container.querySelector('[data-surface-tab-id="t1"]')!;

    const first = fireDrag(tab, 'dragstart');
    act(() => { window.dispatchEvent(new Event('dragend')); });
    expectFullyCleared(first.dt.data['text/plain']!);

    vi.useFakeTimers();
    const second = fireDrag(tab, 'dragstart');
    act(() => { window.dispatchEvent(new Event('drop')); });
    expect(getTabMoveDrag()?.surfaceId).toBe('t1');
    expect(useStore.getState().terminalTextDropDragActive).toBe(true);
    act(() => { vi.runAllTimers(); });
    expectFullyCleared(second.dt.data['text/plain']!);
  });

  // The move itself unmounts the dragged tab, so its own dragend never runs.
  it('a tab removed before its dragend is still fully torn down by a window dragend', () => {
    const { ws, paneId } = seedWorkspace();
    mountSurfaceTabs(ws, paneId);
    const tab = container.querySelector('[data-surface-tab-id="t1"]')!;
    const { dt } = fireDrag(tab, 'dragstart');
    expect(paneTagDropText(dt.data['text/plain']!)).not.toBeNull();
    tab.remove();

    act(() => { window.dispatchEvent(new Event('dragend')); });
    expectFullyCleared(dt.data['text/plain']!);
  });

  it('a tab removed before its dragend is still fully torn down by a window drop plus a tick', () => {
    vi.useFakeTimers();
    const { ws, paneId } = seedWorkspace();
    mountSurfaceTabs(ws, paneId);
    const tab = container.querySelector('[data-surface-tab-id="t1"]')!;
    const { dt } = fireDrag(tab, 'dragstart');
    tab.remove();

    act(() => { window.dispatchEvent(new Event('drop')); });
    act(() => { vi.runAllTimers(); });
    expectFullyCleared(dt.data['text/plain']!);
  });

  it("a stale drop timer does not tear down the next tab's drag", () => {
    vi.useFakeTimers();
    const { ws, paneId } = seedWorkspace();
    mountSurfaceTabs(ws, paneId);
    const t1 = container.querySelector('[data-surface-tab-id="t1"]')!;
    const t2 = container.querySelector('[data-surface-tab-id="t2"]')!;
    fireDrag(t1, 'dragstart');
    act(() => { window.dispatchEvent(new Event('drop')); });
    const { dt } = fireDrag(t2, 'dragstart');
    act(() => { vi.runAllTimers(); });
    expect(getTabMoveDrag()?.surfaceId).toBe('t2');
    expect(useStore.getState().terminalTextDropDragActive).toBe(true);
    expect(paneTagDropText(dt.data['text/plain']!)).not.toBeNull();
  });
});

describe('work tab drag source', () => {
  it('a work tab is draggable and records its id', () => {
    const { ws, paneId } = seedWorkspace();
    mountWorkTabs(ws, paneId);
    const tab = container.querySelector('[data-work-tab-id="b1"]')!;
    expect(tab.getAttribute('draggable')).toBe('true');

    const { dt } = fireDrag(tab, 'dragstart');
    expect(getTabMoveDrag()).toEqual({ workspaceId: ws.id, paneId, surfaceId: 'b1' });
    expect(Object.keys(dt.data)).toEqual(['text/plain']);
    expect(dt.effectAllowed).toBe('copy');

    fireDrag(tab, 'dragend', dt);
    expect(getTabMoveDrag()).toBeNull();
    expect(useStore.getState().terminalTextDropDragActive).toBe(false);
  });

  it('is not draggable read-only', () => {
    const { ws, paneId } = seedWorkspace();
    mountWorkTabs(ws, paneId, { readOnly: true });
    expect(container.querySelector('[data-work-tab-id="b1"]')!.getAttribute('draggable')).toBe('false');
  });

  it('a click right after a drag does not select the tab', () => {
    const { ws, paneId } = seedWorkspace();
    const props = mountWorkTabs(ws, paneId);
    const tab = container.querySelector<HTMLElement>('[data-work-tab-id="b1"]')!;
    const { dt } = fireDrag(tab, 'dragstart');
    fireDrag(tab, 'dragend', dt);
    act(() => { tab.click(); });
    expect(props.onSelect).not.toHaveBeenCalled();
  });
});
