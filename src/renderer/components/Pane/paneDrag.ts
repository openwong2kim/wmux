import type { Pane } from '../../../shared/types';

/**
 * Issue #645 — pointer-driven pane drag.
 *
 * Deliberately NOT HTML5 drag-and-drop. Surface tabs are already `draggable`
 * and their drag exports terminal text to other apps through `dataTransfer`
 * (SurfaceTabs.handleDragStart), and there is a separate file-drop path onto
 * terminals. Sharing that machinery would mean every pane drag competes with
 * both. Pointer events live in a different world entirely, so the two cannot
 * interfere.
 *
 *   pointerdown on the grip
 *        │  (movement < THRESHOLD_PX → it was a click; pane just focuses)
 *        ▼
 *   pointermove ─────────────▶ hit-test eligible panes ──▶ {target, edge}
 *        │                          │
 *        │                          └── quadrant of the hovered pane:
 *        │                              left/right/top/bottom, centre = swap
 *        ▼
 *   pointerup → commit          Escape / pointercancel → abort, nothing moved
 */

/** Movement below this is a click, not a drag — so the grip stays clickable. */
export const DRAG_THRESHOLD_PX = 4;

/** Fraction of a pane's width/height that counts as its "centre" (= swap). */
const CENTRE_FRACTION = 0.34;

export type DropEdge = 'left' | 'right' | 'top' | 'bottom';

export interface DropTarget {
  paneId: string;
  /** null = drop on the centre, meaning swap rather than re-parent. */
  edge: DropEdge | null;
}

export interface PaneRect {
  paneId: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Which panes may receive a drop.
 *
 * "Rendered" is not the same as "eligible": panes hidden behind a zoom are
 * mounted (hide-don't-unmount), a multiview grid mounts several workspaces at
 * once, and the pane being dragged cannot receive itself.
 */
export function collectDropRects(opts: {
  root: ParentNode;
  sourcePaneId: string;
  workspaceId: string;
}): PaneRect[] {
  const { root, sourcePaneId, workspaceId } = opts;
  const rects: PaneRect[] = [];

  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[data-pane-root]'))) {
    const paneId = el.dataset.paneRoot;
    if (!paneId || paneId === sourcePaneId) continue;
    // Multiview mounts other workspaces' trees in sibling tiles; v1 keeps a
    // drag inside the workspace it started in.
    if (el.dataset.paneWorkspace !== workspaceId) continue;
    // Behind a zoom: mounted but invisible, so a drop there would look like it
    // vanished into nothing.
    if (el.closest('[data-wmux-zoom-hidden]')) continue;

    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue; // parked / collapsed
    rects.push({ paneId, left: r.left, top: r.top, width: r.width, height: r.height });
  }

  return rects;
}

/**
 * Resolve a pointer position to a drop target.
 *
 *   ┌─────────────────┐   outer third on each axis → that edge
 *   │ ╲     top     ╱ │   middle → swap (edge: null)
 *   │  ┌───────────┐  │
 *   │l │  centre   │r │   The dominant axis wins when the pointer is in a
 *   │  └───────────┘  │   corner: whichever edge it is proportionally
 *   │ ╱    bottom   ╲ │   closest to.
 *   └─────────────────┘
 */
export function resolveDropTarget(
  rects: readonly PaneRect[],
  x: number,
  y: number,
): DropTarget | null {
  const hit = rects.find(
    (r) => x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height,
  );
  if (!hit) return null;

  const fx = (x - hit.left) / hit.width;
  const fy = (y - hit.top) / hit.height;

  const inCentreX = fx > CENTRE_FRACTION && fx < 1 - CENTRE_FRACTION;
  const inCentreY = fy > CENTRE_FRACTION && fy < 1 - CENTRE_FRACTION;
  if (inCentreX && inCentreY) return { paneId: hit.paneId, edge: null };

  // Distance to each edge as a fraction, so a 2000px-wide pane and a 200px-tall
  // one are compared fairly.
  const candidates: Array<{ edge: DropEdge; d: number }> = [
    { edge: 'left', d: fx },
    { edge: 'right', d: 1 - fx },
    { edge: 'top', d: fy },
    { edge: 'bottom', d: 1 - fy },
  ];
  candidates.sort((a, b) => a.d - b.d);
  return { paneId: hit.paneId, edge: candidates[0].edge };
}

/**
 * Width of the band along each edge of a pane body where a dragged TAB splits
 * the pane (#3547). Fixed in pixels, not a fraction like the pane drag's
 * CENTRE_FRACTION: on a terminal the rest of the body keeps typing the pane
 * tag, and a third of each side would leave that center about 11% of the pane.
 */
export const TAB_MOVE_EDGE_BAND_PX = 48;

/**
 * The edge of `rect` the pointer is within `band` pixels of, or null outside
 * the rect or in its center. In a corner the nearer edge (in pixels) wins;
 * an exact tie goes left, right, top, bottom in that order.
 */
export function resolveEdgeBand(
  rect: { left: number; top: number; width: number; height: number },
  x: number,
  y: number,
  band: number = TAB_MOVE_EDGE_BAND_PX,
): DropEdge | null {
  const right = rect.left + rect.width;
  const bottom = rect.top + rect.height;
  if (x < rect.left || x > right || y < rect.top || y > bottom) return null;
  const candidates: Array<{ edge: DropEdge; d: number }> = [
    { edge: 'left', d: x - rect.left },
    { edge: 'right', d: right - x },
    { edge: 'top', d: y - rect.top },
    { edge: 'bottom', d: bottom - y },
  ];
  let best = candidates[0];
  for (const c of candidates) if (c.d < best.d) best = c;
  return best.d <= band ? best.edge : null;
}

/**
 * The edge band of the pane body holding `el` that the pointer is in. The
 * body is the closest `[data-pane-body]` (the header strip excluded); a
 * surface outside one measures its `[data-pane-root]` instead.
 */
export function paneBodyEdgeAt(el: Element, x: number, y: number): DropEdge | null {
  const body = el.closest('[data-pane-body]') ?? el.closest('[data-pane-root]');
  if (!body) return null;
  return resolveEdgeBand(body.getBoundingClientRect(), x, y);
}

/**
 * Whether a dragleave on (or inside) `container` means the drag really left
 * it. Moving between its children fires dragleave too, so a `relatedTarget`
 * inside the container is not a leave. Chromium often reports a null
 * `relatedTarget`, though, and treating that as a leave made the drop target
 * flicker; then the pointer position decides: still inside the container's
 * rect is not a leave.
 */
export function isDragLeavingElement(
  container: Element,
  relatedTarget: EventTarget | null,
  x: number,
  y: number,
): boolean {
  if (relatedTarget instanceof Node) return !container.contains(relatedTarget);
  const r = container.getBoundingClientRect();
  return x < r.left || x >= r.left + r.width || y < r.top || y >= r.top + r.height;
}

/** Leaf ids of a pane tree, in layout order. Used to validate a drag source. */
export function isLeafPane(root: Pane, paneId: string): boolean {
  if (root.type === 'leaf') return root.id === paneId;
  return root.children.some((c) => isLeafPane(c, paneId));
}
