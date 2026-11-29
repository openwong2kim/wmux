// @vitest-environment jsdom
//
// Issue #645 — drop-target resolution and eligibility.
//
// These are the two places a pane drag can go quietly wrong: dropping onto a
// pane the user cannot see, and picking the wrong edge near a corner. Both are
// pure given a set of rects, so they are tested without a drag gesture.
import { describe, it, expect, beforeEach } from 'vitest';
import { collectDropRects, paneBodyEdgeAt, resolveDropTarget, resolveEdgeBand, type PaneRect } from '../paneDrag';

describe('resolveDropTarget', () => {
  const pane: PaneRect = { paneId: 'p1', left: 100, top: 100, width: 300, height: 200 };
  const rects = [pane];

  it('returns null when the pointer is outside every pane', () => {
    expect(resolveDropTarget(rects, 50, 50)).toBeNull();
    expect(resolveDropTarget(rects, 500, 150)).toBeNull();
  });

  it('resolves the centre to a swap', () => {
    const t = resolveDropTarget(rects, 250, 200); // dead centre
    expect(t).toEqual({ paneId: 'p1', edge: null });
  });

  it.each([
    ['left', 110, 200],
    ['right', 390, 200],
    ['top', 250, 110],
    ['bottom', 250, 290],
  ] as const)('resolves the %s band', (edge, x, y) => {
    expect(resolveDropTarget(rects, x, y)).toEqual({ paneId: 'p1', edge });
  });

  it('picks the proportionally nearest edge in a corner', () => {
    // Top-left corner, but much closer to the top edge in relative terms:
    // fx = 30/300 = 0.10, fy = 6/200 = 0.03 → top wins.
    expect(resolveDropTarget(rects, 130, 106)).toEqual({ paneId: 'p1', edge: 'top' });
    // Same corner, now relatively closer to the left: fx = 0.02, fy = 0.10.
    expect(resolveDropTarget(rects, 106, 120)).toEqual({ paneId: 'p1', edge: 'left' });
  });

  it('compares edges fairly across very different aspect ratios', () => {
    // A wide, short pane. 20px from the left is a 2% inset; 20px from the top
    // is 40%. An absolute-pixel comparison would wrongly call this "top".
    const wide: PaneRect = { paneId: 'w', left: 0, top: 0, width: 1000, height: 50 };
    expect(resolveDropTarget([wide], 20, 20)).toEqual({ paneId: 'w', edge: 'left' });
  });
});

describe('collectDropRects', () => {
  let root: HTMLElement;

  function addPane(id: string, opts: { ws?: string; zoomHidden?: boolean; size?: [number, number] } = {}) {
    const { ws = 'ws1', zoomHidden = false, size = [200, 100] } = opts;
    const host = document.createElement('div');
    if (zoomHidden) host.setAttribute('data-wmux-zoom-hidden', 'true');
    const el = document.createElement('div');
    el.setAttribute('data-pane-root', id);
    el.setAttribute('data-pane-workspace', ws);
    // jsdom has no layout, so getBoundingClientRect is stubbed per element.
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: size[0], height: size[1] }) as DOMRect;
    host.appendChild(el);
    root.appendChild(host);
    return el;
  }

  beforeEach(() => {
    document.body.innerHTML = '';
    root = document.createElement('div');
    document.body.appendChild(root);
  });

  it('excludes the pane being dragged', () => {
    addPane('a');
    addPane('b');
    const ids = collectDropRects({ root, sourcePaneId: 'a', workspaceId: 'ws1' }).map((r) => r.paneId);
    expect(ids).toEqual(['b']);
  });

  it('excludes panes in another workspace tile (multiview)', () => {
    addPane('mine');
    addPane('theirs', { ws: 'ws2' });
    const ids = collectDropRects({ root, sourcePaneId: 'src', workspaceId: 'ws1' }).map((r) => r.paneId);
    expect(ids).toEqual(['mine']);
  });

  it('excludes panes hidden behind a zoom', () => {
    addPane('visible');
    addPane('behindZoom', { zoomHidden: true });
    const ids = collectDropRects({ root, sourcePaneId: 'src', workspaceId: 'ws1' }).map((r) => r.paneId);
    expect(ids).toEqual(['visible']);
  });

  it('excludes zero-sized panes', () => {
    addPane('real');
    addPane('collapsed', { size: [0, 0] });
    const ids = collectDropRects({ root, sourcePaneId: 'src', workspaceId: 'ws1' }).map((r) => r.paneId);
    expect(ids).toEqual(['real']);
  });
});

// #3547 — a tab dragged onto a pane body splits it only within a fixed band
// along each edge; the rest of the body (the centre) keeps its own drop
// behaviour (a terminal types the pane tag).
describe('resolveEdgeBand', () => {
  const rect = { left: 100, top: 100, width: 400, height: 300 };

  it('returns null outside the rect and in the centre', () => {
    expect(resolveEdgeBand(rect, 50, 200)).toBeNull();
    expect(resolveEdgeBand(rect, 300, 250)).toBeNull();
    // Just past the band on the left.
    expect(resolveEdgeBand(rect, 100 + 49, 250)).toBeNull();
  });

  it.each([
    ['left', 110, 250],
    ['right', 490, 250],
    ['top', 300, 110],
    ['bottom', 300, 390],
  ] as const)('resolves the %s band', (edge, x, y) => {
    expect(resolveEdgeBand(rect, x, y)).toBe(edge);
  });

  it('includes the band boundary (48px)', () => {
    expect(resolveEdgeBand(rect, 148, 250)).toBe('left');
  });

  it('picks the nearest edge in a corner, in pixels', () => {
    expect(resolveEdgeBand(rect, 130, 105)).toBe('top');
    expect(resolveEdgeBand(rect, 104, 120)).toBe('left');
  });

  it('takes a custom band width', () => {
    expect(resolveEdgeBand(rect, 100 + 60, 250, 64)).toBe('left');
    expect(resolveEdgeBand(rect, 100 + 60, 250)).toBeNull();
  });
});

describe('paneBodyEdgeAt', () => {
  it('measures the closest pane body, falling back to the pane root', () => {
    document.body.innerHTML = '';
    const paneRoot = document.createElement('div');
    paneRoot.setAttribute('data-pane-root', 'p1');
    paneRoot.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 1000 }) as DOMRect;
    const body = document.createElement('div');
    body.setAttribute('data-pane-body', '');
    body.getBoundingClientRect = () => ({ left: 0, top: 40, width: 400, height: 300 }) as DOMRect;
    const inner = document.createElement('div');
    body.appendChild(inner);
    paneRoot.appendChild(body);
    document.body.appendChild(paneRoot);

    expect(paneBodyEdgeAt(inner, 200, 50)).toBe('top');
    expect(paneBodyEdgeAt(inner, 200, 200)).toBeNull();

    const bare = document.createElement('div');
    paneRoot.appendChild(bare);
    expect(paneBodyEdgeAt(bare, 990, 500)).toBe('right');

    const orphan = document.createElement('div');
    expect(paneBodyEdgeAt(orphan, 0, 0)).toBeNull();
  });
});
