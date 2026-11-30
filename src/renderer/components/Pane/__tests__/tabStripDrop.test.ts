// #3547 — where a tab dropped on a tab strip lands, and where its caret goes.
// Pure over measured tab rects, so tested without a drag gesture.
import { describe, it, expect } from 'vitest';
import { resolveStripDrop, type StripTab } from '../tabStripDrop';

/** Tabs 100px wide with a 2px gap, starting at x = 0. */
function tabs(spec: Array<[string, 'terminal' | 'work']>): StripTab[] {
  return spec.map(([id, strip], i) => ({ id, strip, left: i * 102, right: i * 102 + 100 }));
}

describe('resolveStripDrop', () => {
  const terms = tabs([['a', 'terminal'], ['b', 'terminal'], ['c', 'terminal']]);

  it('counts the tabs whose midpoint is left of the pointer', () => {
    // A tab from another pane.
    expect(resolveStripDrop(terms, 10, 'x', 'terminal')).toEqual({ index: 0, caretX: 0 });
    expect(resolveStripDrop(terms, 60, 'x', 'terminal')).toEqual({ index: 1, caretX: 102 });
    expect(resolveStripDrop(terms, 300, 'x', 'terminal')).toEqual({ index: 3, caretX: 304 });
  });

  it('leaves the dragged tab out of the count (a reorder in its own strip)', () => {
    // Drag `a` between b and c: after the move it is at index 1.
    expect(resolveStripDrop(terms, 160, 'a', 'terminal')).toEqual({ index: 1, caretX: 204 });
    // Drag `a` to just right of itself: still index 0 (a no-op).
    expect(resolveStripDrop(terms, 60, 'a', 'terminal').index).toBe(0);
  });

  it('in a mixed strip counts only tabs of the target strip, and puts the caret where the tab lands', () => {
    // Non-split SurfaceTabs draws every tab: t1 | w1 | t2.
    const mixed = tabs([['t1', 'terminal'], ['w1', 'work'], ['t2', 'terminal']]);
    // A terminal dropped between t1 and w1 lands before t2 (after w1): the
    // strips keep their own order, so the caret moves to where it lands.
    expect(resolveStripDrop(mixed, 60, 'x', 'terminal')).toEqual({ index: 1, caretX: 204 });
    // A work tab dropped at the very start lands before w1.
    expect(resolveStripDrop(mixed, 10, 'x', 'work')).toEqual({ index: 0, caretX: 102 });
    // A work tab dropped past the end lands right after w1.
    expect(resolveStripDrop(mixed, 300, 'x', 'work')).toEqual({ index: 1, caretX: 202 });
  });

  it('with no tab of the target strip, lands at the end', () => {
    expect(resolveStripDrop(terms, 10, 'w', 'work')).toEqual({ index: 0, caretX: 304 });
  });

  it('has no caret for an empty strip', () => {
    expect(resolveStripDrop([], 10, 'w', 'work')).toEqual({ index: 0, caretX: null });
  });
});
