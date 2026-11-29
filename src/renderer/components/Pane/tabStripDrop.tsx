// #3547 — a tab strip as a drop zone for a dragged tab (tabMoveDrag.ts): drop
// a tab between two tabs of another pane's strip, or of its own, to move it
// there. Shared by the terminal strip (SurfaceTabs) and the work strip
// (WorkTabs).
//
// Which strip the tab lands in. A pane in split mode draws two strips, each
// holding one kind of tab, so each strip targets its own kind and a tab of the
// other kind is refused there (strip-mismatch, so the strip is not offered).
// A pane NOT in split mode draws every tab in the one terminal strip; there
// the target is the dragged tab's own kind, and the caret index counts only
// the drawn tabs of that kind, because the store keeps each kind in its own
// order (stripInsertPosition). The caret is drawn where the tab will land,
// which in such a mixed strip can be a few tabs from the pointer.
import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import type { Surface } from '../../../shared/types';
import { useStore } from '../../stores';
import type { TabMoveDropTarget } from '../../stores/slices/uiSlice';
import { getMoveRefusal, surfaceStrip, type MoveTarget, type SurfaceStrip } from '../../stores/slices/moveSurfaceRefusal';
import { getTabMoveDrag } from '../../utils/tabMoveDrag';
import { requestMoveSurface } from '../../utils/moveSurface';
import { findLeafBySurfaceId } from '../../../shared/paneUtils';
import { isDragLeavingElement } from './paneDrag';

/** A drawn tab, measured in viewport coordinates. */
export interface StripTab {
  id: string;
  strip: SurfaceStrip;
  left: number;
  right: number;
}

/**
 * Where a tab dropped at `x` lands: its index within `strip` after the move,
 * and the x of the boundary the caret marks (null when nothing is drawn).
 */
export function resolveStripDrop(
  tabs: readonly StripTab[],
  x: number,
  draggedId: string,
  strip: SurfaceStrip,
): { index: number; caretX: number | null } {
  let at = tabs.findIndex((t) => x < (t.left + t.right) / 2);
  if (at < 0) at = tabs.length;
  // The dragged tab leaves its place first, so it never counts.
  const index = tabs.slice(0, at).filter((t) => t.id !== draggedId && t.strip === strip).length;

  const others = tabs.filter((t) => t.id !== draggedId);
  const sameStrip = others.filter((t) => t.strip === strip);
  let caretX: number | null;
  if (index < sameStrip.length) caretX = sameStrip[index].left;
  else if (sameStrip.length > 0) caretX = sameStrip[sameStrip.length - 1].right;
  else if (others.length > 0) caretX = others[others.length - 1].right;
  else caretX = tabs.length > 0 ? tabs[0].left : null;
  return { index, caretX };
}

function sameTarget(a: TabMoveDropTarget | null, b: TabMoveDropTarget): boolean {
  return !!a && a.kind === 'strip' && b.kind === 'strip'
    && a.paneId === b.paneId && a.strip === b.strip && a.index === b.index;
}

/**
 * Drop handlers for a tab strip's tablist, and the caret to draw inside it.
 * The tablist must be `position: relative` (the caret is absolute in it).
 *
 * `ownStrip` is the kind of tab the strip holds, or undefined when it draws
 * every tab of the pane (no split). `tabIdAttr` names the data attribute
 * carrying each tab's surface id.
 */
export function useTabStripDrop(opts: {
  workspaceId: string;
  paneId: string;
  surfaces: ReadonlyArray<Pick<Surface, 'id' | 'surfaceType'>>;
  ownStrip: SurfaceStrip | undefined;
  tabIdAttr: 'data-surface-tab-id' | 'data-work-tab-id';
}): {
  listRef: React.RefObject<HTMLDivElement | null>;
  onDragOver: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragLeave: (e: React.DragEvent<HTMLDivElement>) => void;
  onDrop: (e: React.DragEvent<HTMLDivElement>) => void;
  caret: React.ReactNode;
} {
  const { workspaceId, paneId, surfaces, ownStrip, tabIdAttr } = opts;
  const listRef = useRef<HTMLDivElement | null>(null);
  const [caretLeft, setCaretLeft] = useState<number | null>(null);
  // Primitive selector: an object would be a fresh reference on every read.
  const targetIsOurs = useStore((s) => {
    const t = s.tabMoveDropTarget;
    return !!t && t.kind === 'strip' && t.paneId === paneId && (ownStrip === undefined || t.strip === ownStrip);
  });
  // The drag ended elsewhere (window dragend clears the target): forget the caret.
  useEffect(() => {
    if (!targetIsOurs) setCaretLeft(null);
  }, [targetIsOurs]);

  const clearOurs = useCallback(() => {
    const st = useStore.getState();
    const t = st.tabMoveDropTarget;
    if (t && t.kind === 'strip' && t.paneId === paneId) st.setTabMoveDropTarget(null);
    setCaretLeft(null);
  }, [paneId]);

  /** The move a drop at this pointer would make, or null when this is not a tab-move drag of ours. */
  const resolve = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const drag = getTabMoveDrag();
    const list = listRef.current;
    if (!drag || drag.workspaceId !== workspaceId || !list) return null;
    const state = useStore.getState();
    const ws = state.workspaces.find((w) => w.id === workspaceId);
    const dragged = ws ? findLeafBySurfaceId(ws.rootPane, drag.surfaceId)?.surfaces.find((s) => s.id === drag.surfaceId) : undefined;
    const strip = ownStrip ?? surfaceStrip(dragged?.surfaceType);
    const kinds = new Map(surfaces.map((s) => [s.id, surfaceStrip(s.surfaceType)]));
    const tabs: StripTab[] = [];
    for (const el of Array.from(list.querySelectorAll<HTMLElement>(`[${tabIdAttr}]`))) {
      const id = el.getAttribute(tabIdAttr);
      const kind = id ? kinds.get(id) : undefined;
      if (!id || !kind) continue;
      const r = el.getBoundingClientRect();
      tabs.push({ id, strip: kind, left: r.left, right: r.right });
    }
    const { index, caretX } = resolveStripDrop(tabs, e.clientX, drag.surfaceId, strip);
    const target: MoveTarget = { kind: 'pane', paneId, strip, index };
    const refused = getMoveRefusal(state, workspaceId, drag.surfaceId, target) !== null;
    // Content coordinates, so the caret scrolls with the tabs.
    const caret = caretX === null ? null : caretX - list.getBoundingClientRect().left + list.scrollLeft;
    return { drag, target, strip, index, refused, caret };
  }, [workspaceId, paneId, surfaces, ownStrip, tabIdAttr]);

  const onDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const r = resolve(e);
    if (!r) return;
    // A refused target (a no-op included) is not offered: no preventDefault,
    // so the drag shows "no drop" here.
    if (r.refused) {
      clearOurs();
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setCaretLeft(r.caret);
    const next: TabMoveDropTarget = { paneId, kind: 'strip', strip: r.strip, index: r.index };
    const st = useStore.getState();
    if (!sameTarget(st.tabMoveDropTarget, next)) st.setTabMoveDropTarget(next);
  }, [resolve, clearOurs, paneId]);

  const onDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!getTabMoveDrag()) return;
    // Moving between tabs fires dragleave too; only leaving the strip counts.
    const list = listRef.current;
    if (list && !isDragLeavingElement(list, e.relatedTarget, e.clientX, e.clientY)) return;
    clearOurs();
  }, [clearOurs]);

  const onDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const r = resolve(e);
    if (!r) return;
    clearOurs();
    if (r.refused) return;
    e.preventDefault();
    // The async policy check runs there; a refusal explains itself in a toast.
    void requestMoveSurface(workspaceId, r.drag.surfaceId, r.target);
  }, [resolve, clearOurs, workspaceId]);

  // DESIGN.md: an indicator is a line, never a wash. The same 2px steel line
  // as the pane drag's edge indicator (#645), stood upright between two tabs.
  const caret = targetIsOurs && caretLeft !== null ? (
    <div
      data-tab-move-caret
      aria-hidden="true"
      style={{
        position: 'absolute',
        top: 5,
        bottom: 5,
        left: caretLeft - 1,
        width: 2,
        backgroundColor: 'var(--accent-blue)',
        pointerEvents: 'none',
        zIndex: 1,
      }}
    />
  ) : null;

  return { listRef, onDragOver, onDragLeave, onDrop, caret };
}
