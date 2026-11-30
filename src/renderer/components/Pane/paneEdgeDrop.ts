// #3547 — a pane body's edge bands as drop zones for a dragged tab
// (tabMoveDrag.ts): drop a tab within 48px of a pane body's edge to split
// that pane there, the tab in the new pane.
//
// The handlers run in the CAPTURE phase on the body, so a claimed event never
// reaches the surface underneath: a terminal accepts any wmux text drop and
// would otherwise type the pane tag (Terminal.tsx stands down in the bands as a
// backstop). Outside the bands, or where the store would refuse the split, the
// event is left alone, so the center of a terminal behaves as it always has.
import { useCallback } from 'react';
import type React from 'react';
import { useStore } from '../../stores';
import { getMoveRefusal, type MoveTarget } from '../../stores/slices/moveSurfaceRefusal';
import { getTabMoveDrag } from '../../utils/tabMoveDrag';
import { requestMoveSurface } from '../../utils/moveSurface';
import { isDragLeavingElement, resolveEdgeBand } from './paneDrag';

export interface PaneBodyDropProps {
  'data-pane-body': '';
  onDragOverCapture: (e: React.DragEvent<HTMLDivElement>) => void;
  onDropCapture: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragLeave: (e: React.DragEvent<HTMLDivElement>) => void;
}

/** Props for the pane body's outer element (header excluded). */
export function usePaneEdgeDrop(workspaceId: string, paneId: string): PaneBodyDropProps {
  const clearOurs = useCallback(() => {
    const st = useStore.getState();
    const t = st.tabMoveDropTarget;
    if (t && t.kind === 'edge' && t.paneId === paneId) st.setTabMoveDropTarget(null);
  }, [paneId]);

  /** The split a drop here would make, or null (not ours, center, or refused). */
  const resolve = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const drag = getTabMoveDrag();
    if (!drag || drag.workspaceId !== workspaceId) return null;
    const edge = resolveEdgeBand(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    if (!edge) return null;
    const target: MoveTarget = { kind: 'split', paneId, edge };
    if (getMoveRefusal(useStore.getState(), workspaceId, drag.surfaceId, target) !== null) return null;
    return { drag, edge, target };
  }, [workspaceId, paneId]);

  const onDragOverCapture = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!getTabMoveDrag()) return;
    const r = resolve(e);
    if (!r) {
      clearOurs();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    const st = useStore.getState();
    const t = st.tabMoveDropTarget;
    if (!(t && t.kind === 'edge' && t.paneId === paneId && t.edge === r.edge)) {
      st.setTabMoveDropTarget({ paneId, kind: 'edge', edge: r.edge });
    }
  }, [resolve, clearOurs, paneId]);

  const onDropCapture = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!getTabMoveDrag()) return;
    const r = resolve(e);
    clearOurs();
    if (!r) return;
    e.preventDefault();
    e.stopPropagation();
    void requestMoveSurface(workspaceId, r.drag.surfaceId, r.target);
  }, [resolve, clearOurs, workspaceId]);

  const onDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!getTabMoveDrag()) return;
    if (!isDragLeavingElement(e.currentTarget, e.relatedTarget, e.clientX, e.clientY)) return;
    clearOurs();
  }, [clearOurs]);

  return { 'data-pane-body': '', onDragOverCapture, onDropCapture, onDragLeave };
}
