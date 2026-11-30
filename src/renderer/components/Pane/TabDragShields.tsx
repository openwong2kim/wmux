// #3547 — transparent strips over a pane body's edge bands while a tab is
// being dragged.
//
// A <webview> (BrowserPanel, Preview's HtmlView) is another process: it
// swallows dragover, so a pane body whose edge lies over one could never take
// a dragged tab. `pointer-events: none` does not work on <webview>
// (useResizeGuard.ts), so these strips go over the bands instead. A drag over
// a strip is an ordinary renderer event, and the body's capture handlers
// (paneEdgeDrop.ts) resolve the edge from its coordinates.
//
// Only the bands are covered: the centre stays the surface's own, so a text
// drop into a page keeps working. Nothing renders outside a tab drag, and
// nothing for a tab dragged from another workspace: that drag keeps the old
// behaviour, where a drop anywhere on a terminal types its pane tag, and
// paneEdgeDrop.ts does not handle it, so a strip would only swallow it.
import type React from 'react';
import { useStore } from '../../stores';
import { TAB_MOVE_EDGE_BAND_PX } from './paneDrag';

/** Above the surfaces, below the pane's drop indicator (Pane.tsx, 30), which
 *  must draw over the strips. */
const SHIELD_Z_INDEX = 20;

const BAND = TAB_MOVE_EDGE_BAND_PX;
const BANDS: ReadonlyArray<readonly ['left' | 'right' | 'top' | 'bottom', React.CSSProperties]> = [
  ['left', { left: 0, top: 0, bottom: 0, width: BAND }],
  ['right', { right: 0, top: 0, bottom: 0, width: BAND }],
  ['top', { top: 0, left: 0, right: 0, height: BAND }],
  ['bottom', { bottom: 0, left: 0, right: 0, height: BAND }],
];

/** Render inside the pane body (a positioned element) as its direct child.
 *  `workspaceId` is the pane's own workspace. */
export function TabDragShields({ workspaceId }: { workspaceId: string }): React.ReactElement | null {
  const active = useStore((s) => s.tabMoveDragActive && s.tabMoveDragWorkspaceId === workspaceId);
  if (!active) return null;
  // No fill, no tint (DESIGN.md: colour carries state only): the strips only
  // catch the drag; the pane's drop indicator shows where it would land.
  return (
    <>
      {BANDS.map(([edge, style]) => (
        <div
          key={edge}
          data-tab-drag-shield={edge}
          aria-hidden="true"
          style={{ position: 'absolute', zIndex: SHIELD_Z_INDEX, ...style }}
        />
      ))}
    </>
  );
}
