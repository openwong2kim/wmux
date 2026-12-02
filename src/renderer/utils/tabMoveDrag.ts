// Dragging a tab to another pane, or to a pane's edge, moves it there (#3547).
//
// The tab's HTML5 drag already exports the pane's markdown as text/plain to
// other apps (SurfaceTabs.handleDragStart); that stays as it is. The in-app
// move is recognised by this in-memory record of which tab is being dragged,
// not by an extra DataTransfer type: non-standard types push chat clients
// such as Claude Desktop into attachment mode and the drop fails.
//
// The record lives here, outside the store, because drop handlers read it
// synchronously; the store mirrors only what components render from
// (`tabMoveDragActive` and `tabMoveDragWorkspaceId` for the edge-band shields, `tabMoveDropTarget` for the
// indicator).
//
// Clearing follows handoffDrag.ts: the tab's own dragend cannot be relied on
// (the move unmounts the tab before its dragend fires), so the window's
// dragend and drop clear it too, and failing both, the next press. On drop
// the clear waits a tick so the drop target reads the record first. Escape in
// an HTML5 drag ends in dragend with no drop, so nothing moves.
//
// Those window fallbacks run the caller's whole teardown (`onEnd`), not just
// this record's: when the move unmounts the dragged tab, the tab's own dragend
// handler never runs, and the drag's other state (the terminal text-drop gate,
// the pane-tag drag) would otherwise stay set. The callback is passed in
// rather than imported so this module does not depend on its caller.
import { useStore } from '../stores';

export interface TabMoveDrag {
  workspaceId: string;
  paneId: string;
  surfaceId: string;
}

let activeDrag: TabMoveDrag | null = null;
let detachListeners: (() => void) | null = null;

export function getTabMoveDrag(): TabMoveDrag | null {
  return activeDrag;
}

/**
 * Record a tab drag. `onEnd` is the full teardown for the drag, run when a
 * window fallback ends it (it must call endTabMoveDrag); without one, the
 * fallback ends only this record.
 */
export function beginTabMoveDrag(drag: TabMoveDrag, onEnd: () => void = endTabMoveDrag): void {
  // A begin without an end (a lost dragend): drop the old listeners first so
  // they never stack, and so a stale drop timer cannot clear this drag.
  detachListeners?.();
  const record: TabMoveDrag = { ...drag };
  activeDrag = record;
  const clear = () => {
    // Only this drag's own fallbacks act: a stale drop timer from an earlier
    // drag must not tear down a newer one.
    if (activeDrag === record) onEnd();
  };
  const onDrop = () => { setTimeout(clear, 0); };
  window.addEventListener('dragend', clear, true);
  window.addEventListener('drop', onDrop, true);
  window.addEventListener('pointerdown', clear, true);
  detachListeners = () => {
    window.removeEventListener('dragend', clear, true);
    window.removeEventListener('drop', onDrop, true);
    window.removeEventListener('pointerdown', clear, true);
    detachListeners = null;
  };
  const st = useStore.getState();
  st.setTabMoveDropTarget(null);
  st.setTabMoveDragActive(true, record.workspaceId);
}

export function endTabMoveDrag(): void {
  detachListeners?.();
  activeDrag = null;
  const st = useStore.getState();
  if (st.tabMoveDropTarget !== null) st.setTabMoveDropTarget(null);
  if (st.tabMoveDragActive) st.setTabMoveDragActive(false);
}
