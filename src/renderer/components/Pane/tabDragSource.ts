// The one drag-start path for a pane's tabs, terminal (SurfaceTabs) and work
// (WorkTabs) strips alike. A tab drag does two things at once:
//
// - exports the whole pane's markdown as text/plain, for a drop on another
//   app (a chat box) or, as just the pane tag, on a wmux terminal
//   (paneTagDrag.ts);
// - records which tab is being dragged (tabMoveDrag.ts), so an in-app drop
//   zone can move that tab to another pane (#3547).
import type React from 'react';
import type { Workspace } from '../../../shared/types';
import { useStore } from '../../stores';
import { buildExportPayload, buildPaneMarkdown } from '../../utils/sessionInfoMarkdown';
import { paneTag } from '../../utils/paneNaming';
import { beginPaneTagDrag, endPaneTagDrag } from '../../utils/paneTagDrag';
import { beginTabMoveDrag, endTabMoveDrag } from '../../utils/tabMoveDrag';
import { findPane } from '../../../shared/paneUtils';

/**
 * Start a tab's drag. Returns false (and cancels the drag) when the pane has
 * nothing to export; the caller then skips its click-after-drag bookkeeping.
 */
export function startTabDrag(
  e: React.DragEvent<HTMLElement>,
  args: { workspace: Workspace; paneId: string; surfaceId: string },
): boolean {
  const { workspace, paneId, surfaceId } = args;
  // Abort early if this pane cannot produce a useful payload (codex P1 #2).
  const payload = buildExportPayload(workspace, paneId);
  if (payload.surfaceIds.length === 0) {
    e.preventDefault();
    return false;
  }
  // Keep the dataTransfer surface minimal — text/plain only. Adding
  // non-standard MIMEs (application/x-wmux-export+json) or File items
  // pushed Claude Desktop's drop handler into "attachment" mode, where
  // an in-memory File cannot cross the process boundary, so the drop
  // silently failed. text/plain alone behaves like a paste and is
  // accepted by every chat client we have tested. The export stays the
  // whole pane, whichever of its tabs is dragged.
  const state = useStore.getState();
  const md = buildPaneMarkdown(workspace, paneId, state.surfaceAgent, state, state.paneLabel);
  e.dataTransfer.setData('text/plain', md);
  // 'copy', not 'move': in-app drop zones answer with dropEffect 'copy', and
  // widening this to copyMove would need the Claude Desktop drop re-tested.
  e.dataTransfer.effectAllowed = 'copy';
  // Dropped on a wmux terminal, the drag types just `#w1-2 ` (paneTagDrag.ts);
  // text/plain above stays the full markdown for every other drop target.
  const leaf = findPane(workspace.rootPane, paneId);
  if (leaf && leaf.type === 'leaf' && typeof workspace.wsOrdinal === 'number' && typeof leaf.ordinal === 'number') {
    beginPaneTagDrag(md, paneTag(workspace, leaf));
  }
  state.setTerminalTextDropDragActive(true);
  // The window fallbacks run the same full teardown, for a tab the move
  // unmounted before its own dragend could fire.
  beginTabMoveDrag({ workspaceId: workspace.id, paneId, surfaceId }, endTabDrag);
  return true;
}

/** Undo everything startTabDrag set: the tab's own dragend, or a window
 *  fallback in tabMoveDrag.ts when the tab is gone. */
export function endTabDrag(): void {
  endPaneTagDrag();
  useStore.getState().setTerminalTextDropDragActive(false);
  endTabMoveDrag();
}
