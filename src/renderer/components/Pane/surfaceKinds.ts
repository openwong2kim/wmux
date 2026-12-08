// Which column of a pane each surface draws in, and which surface each column
// shows. Pure (no React, no store) so the store's "is this surface on screen"
// selector (stores/selectors/surfaceShown.ts) reads the same rules Pane draws
// by. Re-exported from Pane.tsx and SurfaceTabs.tsx, where they used to live.

/** D2 — only a terminal surface can launch an agent, so only a terminal surface
 *  may claim a role-enforced model. An undefined `surfaceType` is a legacy
 *  terminal (the field postdates the original Surface shape). */
export function isTerminalSurfaceType(surfaceType: string | undefined): boolean {
  return surfaceType === undefined || surfaceType === 'terminal';
}

/**
 * A pane is a terminal column plus a work area (DESIGN.md "Pane: terminals and
 * work area"). Terminal surfaces — local, remote and placeholders — stay on
 * the pane tab strip and draw on the left; work surfaces draw on the right under their own
 * tab strip. `git` / `review` surfaces are retired and belong to neither.
 */
export function isTerminalKindSurfaceType(surfaceType: string | undefined): boolean {
  // A placeholder stands in for a surface a mirror cannot draw — most often a
  // terminal slot (open elsewhere, not listed) — so it stays in the terminal
  // column and never splits a pane on its own.
  return isTerminalSurfaceType(surfaceType) || surfaceType === 'remote-terminal'
    || surfaceType === 'placeholder';
}

export function isWorkSurfaceType(surfaceType: string | undefined): boolean {
  return surfaceType === 'browser' || surfaceType === 'editor' || surfaceType === 'preview' || surfaceType === 'diff'
    || surfaceType === 'board';
}

/**
 * Choose which terminal and which work surface is SHOWN on each side of the
 * split. Both sides stay visible, but a pane has a single `activeSurfaceId`, so
 * visibility (what renders on each side) must be decoupled from focus (which
 * side `activeSurfaceId` points at). Each side shows its active surface when
 * the active surface is on that side; otherwise each side shows the one last
 * shown there (`lastTerminalId`, `lastWorkId`), else its first. Focusing a
 * terminal never swaps the page or file beside it, and opening a file from a
 * terminal tab keeps that tab beside the file.
 * (Bug: each surface gated `display` on `surface.id === activeSurfaceId`, so
 * focusing one side display:none'd the other.)
 *
 * Pure so it is unit-testable without mounting the split (which pulls in xterm).
 */
export function pickSplitShownSurfaces(
  terminals: ReadonlyArray<{ id: string }>,
  works: ReadonlyArray<{ id: string }>,
  activeSurfaceId: string,
  lastWorkId?: string,
  lastTerminalId?: string,
): { shownTerminalId: string | undefined; shownWorkId: string | undefined } {
  return {
    shownTerminalId: terminals.find((s) => s.id === activeSurfaceId)?.id
      ?? terminals.find((s) => s.id === lastTerminalId)?.id
      ?? terminals[0]?.id,
    shownWorkId: works.find((s) => s.id === activeSurfaceId)?.id
      ?? works.find((s) => s.id === lastWorkId)?.id
      ?? works[0]?.id,
  };
}

/**
 * The terminal-column tab a leaf draws: its active tab when that is
 * terminal-kind, else the terminal that last gave up the focus
 * (`splitTerminalId`, only while it is a terminal-kind tab of this leaf), else
 * its first terminal. Pane, the shown-surface selector, Fleet, the foreground
 * program and the browser hand-off all use it, so they name the same tab.
 */
export function splitShownTerminal<S extends { id: string; surfaceType?: string }>(
  leaf: { surfaces: ReadonlyArray<S>; activeSurfaceId: string; splitTerminalId?: string },
): S | undefined {
  const terminals = leaf.surfaces.filter((s) => isTerminalKindSurfaceType(s.surfaceType));
  const id = pickSplitShownSurfaces(terminals, [], leaf.activeSurfaceId, undefined, leaf.splitTerminalId).shownTerminalId;
  return terminals.find((s) => s.id === id);
}

/**
 * Give `surfaceId` the leaf's focus (inside a store producer). A terminal-kind
 * tab giving it up is remembered as the one the split keeps drawing.
 *
 * `sourceSurfaceId` (#3123): the terminal tab whose agent asked for this tab,
 * for a work tab opened from a background terminal tab. When it is a
 * terminal-kind tab of this leaf, the split draws it instead of the tab that
 * had the focus; anything else is ignored.
 */
export function activateSurface(
  leaf: { surfaces: ReadonlyArray<{ id: string; surfaceType?: string }>; activeSurfaceId: string; splitTerminalId?: string },
  surfaceId: string,
  sourceSurfaceId?: string,
): void {
  const source = sourceSurfaceId && sourceSurfaceId !== surfaceId
    ? leaf.surfaces.find((s) => s.id === sourceSurfaceId && isTerminalKindSurfaceType(s.surfaceType))
    : undefined;
  const leaving = leaf.surfaces.find((s) => s.id === leaf.activeSurfaceId);
  if (source) {
    leaf.splitTerminalId = source.id;
  } else if (leaving && leaving.id !== surfaceId && isTerminalKindSurfaceType(leaving.surfaceType)) {
    leaf.splitTerminalId = leaving.id;
  }
  leaf.activeSurfaceId = surfaceId;
}
