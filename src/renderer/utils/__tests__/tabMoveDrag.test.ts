// @vitest-environment jsdom
//
// Tab-move drag state (#3547 PR 2): which tab is being dragged, published to
// the store for drop zones and the webview shield, and cleared however the
// drag ends (the tab's own dragend, a window dragend or drop, or a fallback
// press).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { beginTabMoveDrag, endTabMoveDrag, getTabMoveDrag } from '../tabMoveDrag';
import { useStore } from '../../stores';

const drag = { workspaceId: 'ws-1', paneId: 'pane-1', surfaceId: 's-1' };

beforeEach(() => {
  endTabMoveDrag();
});

afterEach(() => {
  endTabMoveDrag();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('tabMoveDrag', () => {
  it('records the dragged tab and marks the store active', () => {
    beginTabMoveDrag(drag);
    expect(getTabMoveDrag()).toEqual(drag);
    expect(useStore.getState().tabMoveDragActive).toBe(true);
  });

  it('end clears the drag, the active flag and the drop target', () => {
    beginTabMoveDrag(drag);
    useStore.getState().setTabMoveDropTarget({ paneId: 'pane-2', kind: 'edge', edge: 'right' });
    endTabMoveDrag();
    expect(getTabMoveDrag()).toBeNull();
    expect(useStore.getState().tabMoveDragActive).toBe(false);
    expect(useStore.getState().tabMoveDropTarget).toBeNull();
  });

  it('a window dragend clears it', () => {
    beginTabMoveDrag(drag);
    window.dispatchEvent(new Event('dragend'));
    expect(getTabMoveDrag()).toBeNull();
    expect(useStore.getState().tabMoveDragActive).toBe(false);
  });

  it('a window drop clears it only after a tick, so the drop target reads it first', () => {
    vi.useFakeTimers();
    beginTabMoveDrag(drag);
    window.dispatchEvent(new Event('drop'));
    expect(getTabMoveDrag()).toEqual(drag);
    vi.runAllTimers();
    expect(getTabMoveDrag()).toBeNull();
    expect(useStore.getState().tabMoveDragActive).toBe(false);
  });

  it('a pointerdown clears a drag whose end was never seen', () => {
    beginTabMoveDrag(drag);
    window.dispatchEvent(new Event('pointerdown'));
    expect(getTabMoveDrag()).toBeNull();
  });

  it('removes its window listeners on end', () => {
    const remove = vi.spyOn(window, 'removeEventListener');
    beginTabMoveDrag(drag);
    endTabMoveDrag();
    const removed = remove.mock.calls.map((c) => c[0]);
    expect(removed).toEqual(expect.arrayContaining(['dragend', 'drop', 'pointerdown']));
  });

  it('a second begin replaces the first without stacking listeners', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    beginTabMoveDrag(drag);
    const second = { ...drag, surfaceId: 's-2' };
    beginTabMoveDrag(second);
    expect(getTabMoveDrag()).toEqual(second);
    const count = (spy: typeof add, type: string) => spy.mock.calls.filter((c) => c[0] === type).length;
    // Every listener the first begin added was removed before the second added its own.
    expect(count(add, 'dragend')).toBe(2);
    expect(count(remove, 'dragend')).toBe(1);
    endTabMoveDrag();
    expect(count(remove, 'dragend')).toBe(2);
  });

  it('a late drop timer from an earlier drag does not clear a newer one', () => {
    vi.useFakeTimers();
    beginTabMoveDrag(drag);
    window.dispatchEvent(new Event('drop'));
    const second = { ...drag, surfaceId: 's-2' };
    beginTabMoveDrag(second);
    vi.runAllTimers();
    expect(getTabMoveDrag()).toEqual(second);
    expect(useStore.getState().tabMoveDragActive).toBe(true);
  });
});

describe('uiSlice tabMoveDropTarget', () => {
  it('defaults to inactive with no target, and the setter stores strip targets', () => {
    expect(useStore.getState().tabMoveDragActive).toBe(false);
    expect(useStore.getState().tabMoveDropTarget).toBeNull();
    useStore.getState().setTabMoveDropTarget({ paneId: 'p', kind: 'strip', strip: 'work', index: 2 });
    expect(useStore.getState().tabMoveDropTarget).toEqual({ paneId: 'p', kind: 'strip', strip: 'work', index: 2 });
    useStore.getState().setTabMoveDropTarget(null);
    expect(useStore.getState().tabMoveDropTarget).toBeNull();
  });
});
