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
// (`tabMoveDragActive` for the webview shield, `tabMoveDropTarget` for the
// indicator).
//
// Clearing follows handoffDrag.ts: the tab's own dragend cannot be relied on
// (the move unmounts the tab before its dragend fires), so the window's
// dragend and drop clear it too, and failing both, the next press. On drop
// the clear waits a tick so the drop target reads the record first. Escape in
// an HTML5 drag ends in dragend with no drop, so nothing moves.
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

export function beginTabMoveDrag(drag: TabMoveDrag): void {
  // A begin without an end (a lost dragend): drop the old listeners first so
  // they never stack, and so a stale drop timer cannot clear this drag.
  detachListeners?.();
  const record: TabMoveDrag = { ...drag };
  activeDrag = record;
  const clear = () => {
    if (activeDrag === record) endTabMoveDrag();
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
  st.setTabMoveDragActive(true);
}

export function endTabMoveDrag(): void {
  detachListeners?.();
  activeDrag = null;
  const st = useStore.getState();
  if (st.tabMoveDropTarget !== null) st.setTabMoveDropTarget(null);
  if (st.tabMoveDragActive) st.setTabMoveDragActive(false);
}
