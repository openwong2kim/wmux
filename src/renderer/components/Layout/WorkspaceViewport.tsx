// ─── WorkspaceViewport — the ONLY part of the layout that owns the workspaces
//     subscription (2026-07-13, measured perf fix) ─────────────────────────────
//
// All workspaces stay mounted (inactive ones display:none) so their terminals
// keep scrollback/PTY state. This component owns `useStore(s => s.workspaces)`;
// AppLayout does NOT (it subscribes only to derived-stable selectors — see
// stores/selectors/appLayout.ts). So a pane metadata/surface update re-renders
// THIS small component (the map + memoized slots, unchanged slots bail) instead
// of AppLayout's ~1300-line chrome. Before this split, that churn re-created the
// whole chrome on every update and drove CPU to 53% at 5 workspaces.
//
// Both layouts use a React.memo slot so an unchanged workspace bails: immer keeps
// an untouched workspace referentially stable, and `isActive` is a bool that
// flips for only two slots on a switch.

import { memo, useEffect, useRef } from 'react';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { botOfBrowserPartition } from '../../../shared/botBrowser';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { UNSEEN_LIVE_STYLE } from '../../utils/unseenLive';
import { useBrowserTaskOpen, useOpenBrowserTasks } from '../../hooks/useOpenBrowserTasks';
import PaneContainer from '../Pane/PaneContainer';
import { ALL_PANE_CORNERS } from '../Pane/paneCorners';
import { multiviewGridStyle, type MultiviewArrangement } from '../../utils/multiviewGrid';
import { workspaceColorHex } from '../../../shared/workspaceColors';
import { selectWorkerPanelHost } from '../../stores/slices/roomSlice';
import { isTerminalOnlyWorkspace } from '../../stores/slices/workspaceSlice';
import { TerminalsParkedContext } from '../Pane/terminalsParked';
import { RailCoveredContext } from '../Pane/railCovered';
import type { Workspace } from '../../../shared/types';

/** One single-view workspace pane subtree. Inactive → display:none (kept mounted).
 *
 * Cold-park (TASK-9): when `parked` is true the PaneContainer is NOT rendered —
 * unmounting it disposes the workspace's xterm/WebGL/registry entries (useTerminal
 * cleanup) WITHOUT touching the daemon PTY, so RAM stops scaling with hidden
 * workspace count. A parked slot is always hidden (parked ⇒ not active, or
 * the Bots page covers it while hosting the workspace), so the placeholder is
 * never visible; it exists only to keep the mount slot alive.
 * A parked workspace that also holds a browser, editor, diff or other
 * non-terminal surface keeps its PaneContainer mounted, so a webview session or
 * unsaved editor state (neither has a daemon-side replay) is never dropped;
 * only its local terminals unmount (TerminalsParkedContext). */
export const WorkspaceSlot = memo(function WorkspaceSlot({
  workspace,
  isActive,
  parked,
  railCovered,
}: {
  workspace: Workspace;
  isActive: boolean;
  parked?: boolean;
  /** A rail page covers this (active) slot. See `selectRailCovered`. */
  railCovered?: boolean;
}) {
  const shown = isActive && !railCovered;
  // A bot's worker clicks and types in its tab while nobody looks at this
  // workspace (UNSEEN_LIVE_STYLE).
  const taskOpen = useBrowserTaskOpen(workspace.id);
  const keepsLayout = !shown && taskOpen && holdsBotTab(workspace);
  return (
    <div
      inert={keepsLayout || undefined}
      style={{
        position: 'absolute',
        inset: 0,
        display: shown || keepsLayout ? 'flex' : 'none',
        ...(keepsLayout ? UNSEEN_LIVE_STYLE : {}),
        flexDirection: 'column',
      }}
    >
      {parked && isTerminalOnlyWorkspace(workspace) ? null : (
        <TerminalsParkedContext.Provider value={parked === true}>
          <RailCoveredContext.Provider value={railCovered === true}>
            <PaneContainer pane={workspace.rootPane} workspace={workspace} isWorkspaceVisible={isActive} corners={isActive ? ALL_PANE_CORNERS : undefined} />
          </RailCoveredContext.Provider>
        </TerminalsParkedContext.Provider>
      )}
    </div>
  );
});

/** Whether a workspace holds a tab of a bot's own browser profile. */
function holdsBotTab(ws: Workspace): boolean {
  return getWorkspaceLeafPanes(ws).some((leaf) => leaf.surfaces.some((s) => botOfBrowserPartition(s.browserPartition) !== null));
}

/** One multiview grid tile. Memoized on the SAME terms as WorkspaceSlot so
 *  metadata churn re-renders only the changed tile (eng review — the multiview
 *  grid previously rendered PaneContainer directly and re-ran every tile). */
export const MultiviewWorkspaceSlot = memo(function MultiviewWorkspaceSlot({
  workspace,
  isActive,
  multiviewCount,
  arrangement,
  onActivate,
  onRemove,
  hostedElsewhere,
  railCovered,
}: {
  workspace: Workspace;
  isActive: boolean;
  /** A rail page covers the grid. See `selectRailCovered`. */
  railCovered?: boolean;
  /** The Bots page shows this workspace's panes in its worker panel: the
   *  tile keeps its header and leaves the panes to that one mount. */
  hostedElsewhere?: boolean;
  /** Count of multiview members — a change here can reflow this tile out of view. */
  multiviewCount: number;
  /** Current grid arrangement — a layout change can move this tile out of view. */
  arrangement: MultiviewArrangement;
  onActivate: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  // An explicit arrangement lets the grid scroll (see multiviewGrid.ts), so a
  // tile reached by Ctrl+Shift+Arrow can be off-screen. `nearest` scrolls the
  // minimum needed: nothing at all for a fully visible tile, and just enough to
  // reveal a partially visible one. Re-run on arrangement and tile count too —
  // switching auto→columns can push the active tile out of view without
  // `isActive` ever changing, which would strand the user on a tile they can't
  // see. Under `auto` the container doesn't scroll, so this is inert there.
  const t = useT();
  const tileRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isActive) tileRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [isActive, arrangement, multiviewCount]);
  // Purely visual tag (see shared/workspaceColors.ts) — undefined for the
  // untagged majority, so most tiles render exactly as before.
  const tagColor = workspaceColorHex(workspace.color);

  return (
    <div
      ref={tileRef}
      className="relative flex flex-col min-w-0 min-h-0 overflow-clip cursor-pointer"
      style={{
        border: isActive ? '2px solid var(--accent-blue)' : '2px solid transparent',
        backgroundColor: 'var(--bg-base)',
      }}
      onClick={() => onActivate(workspace.id)}
    >
      <div
        className="flex items-center gap-1.5 px-2 py-0.5 shrink-0 text-xs"
        style={{
          backgroundColor: isActive ? 'var(--accent-blue)' : 'var(--bg-mantle)',
          color: isActive ? 'var(--bg-base)' : 'var(--text-sub2)',
          fontFamily: 'ui-monospace, monospace',
        }}
      >
        <span className="flex-1 flex items-center gap-1.5 min-w-0">
          {tagColor && (
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              // The 1px --bg-base ring is what keeps the dot legible on the
              // ACTIVE tile, whose header is filled with --accent-blue: every
              // tag hue lands at ~1.0–1.45 contrast against that fill (teal
              // and green at exactly 1.0), so the raw dot vanishes precisely
              // on the tile being looked at. --bg-base matches the active
              // header's text color, so the ring reuses its foreground.
              style={{ background: tagColor, boxShadow: '0 0 0 1px var(--bg-base)' }}
              aria-hidden="true"
            />
          )}
          <span className="truncate">{workspace.name}</span>
        </span>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onRemove(workspace.id);
          }}
          className="ml-auto opacity-60 hover:opacity-100"
          style={{
            background: 'none',
            border: 'none',
            color: 'inherit',
            cursor: 'pointer',
            padding: '0 2px',
            fontSize: 14,
            lineHeight: 1,
          }}
          title={t('workspaceViewport.removeFromMultiview')}
          aria-label={t('workspaceViewport.removeFromMultiviewFor', { name: workspace.name })}
        >
          ✕
        </button>
      </div>
      <div className="flex-1 min-h-0 relative">
        <div style={{ position: 'absolute', inset: 0, display: railCovered ? 'none' : 'flex', flexDirection: 'column' }}>
          {hostedElsewhere ? null : (
            <RailCoveredContext.Provider value={railCovered === true}>
              <PaneContainer pane={workspace.rootPane} workspace={workspace} isWorkspaceVisible={true} />
            </RailCoveredContext.Provider>
          )}
        </div>
      </div>
    </div>
  );
});

/** A rail page (Fleet, Bots, Schedules, Remote, Git, Settings) is an opaque
 *  overlay above a still-mounted Workspaces page. Covered terminals still
 *  intersect the viewport, so xterm's own IntersectionObserver never pauses
 *  them: they painted every frame of output (and the GPU composited it) for a
 *  screen nobody sees. display:none on the covered slot lets xterm pause its
 *  renderer and keeps every fit (and so every PTY resize) off while covered.
 *  The slot's terminals also read it (RailCoveredContext) and take the hidden
 *  workspace path: output is held, not parsed, and the reveal on return runs
 *  the same catch-up a workspace switch does. `isWorkspaceVisible` stays true,
 *  so dialogs and the rest of the pane chrome are unaffected. Settings in
 *  inspect mode shrinks to a floating bar over live panes, so it does not count. */
export const selectRailCovered = (s: { appRoute: string; inspectModeActive: boolean }): boolean =>
  s.appRoute !== 'workspaces' && !s.inspectModeActive;

export function WorkspaceViewport() {
  // The ONE workspaces subscription. Confined here so the chrome (AppLayout)
  // stays out of the metadata-churn re-render path. `activeWorkspaceId` is
  // subscribed HERE too (not passed from AppLayout) so a workspace SWITCH
  // re-renders only this viewport — the chrome no longer subscribes to it
  // (2026-07-13 switch-lag fix; #437 covered the array but not the switch axis).
  const workspaces = useStore((s) => s.workspaces);
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const multiviewIds = useStore((s) => s.multiviewIds);
  const openBrowserTasks = useOpenBrowserTasks();
  const multiviewArrangement = useStore((s) => s.multiviewArrangement);
  // Cold-park (TASK-9): parked ids render a placeholder instead of PaneContainer.
  const parkedWorkspaceIds = useStore((s) => s.parkedWorkspaceIds);
  // A bot worker shown in the Bots page's worker panel mounts there, not
  // here: a terminal has one mount (one xterm per PTY), so its slot renders
  // as parked while that page shows it, and remounts (replaying from the
  // daemon) when the page goes.
  const hostedId = useStore(selectWorkerPanelHost);
  const railCovered = useStore(selectRailCovered);
  const paneGate = useStore((s) => s.paneGate);
  const setActiveWorkspace = useStore((s) => s.setActiveWorkspace);
  const removeMultiviewWorkspace = useStore((s) => s.removeMultiviewWorkspace);
  const t = useT();

  // The focus handoff that used to live here — activate a neighbour before
  // removing the active tile, so the grid gate doesn't collapse the whole view —
  // moved into removeMultiviewWorkspace (#752). The sidebar's Ctrl+click path
  // had no equivalent and lost the grid; keeping one copy in the store is what
  // stops the two from drifting apart again.

  // Fix 0 — while startup reconcile is in flight, show a placeholder. Chrome
  // stays mounted (it's AppLayout, not here) so the user sees wmux is alive.
  if (paneGate === 'pending') {
    return (
      <div
        className="flex-1 min-h-0 flex items-center justify-center text-sm"
        style={{ color: 'var(--text-sub2)' }}
      >
        {t('app.restoringPanes') || 'Restoring panes…'}
      </div>
    );
  }

  if (multiviewIds.length >= 2 && multiviewIds.includes(activeWorkspaceId)) {
    const tiles = multiviewIds
      .map((id) => workspaces.find((w) => w.id === id))
      .filter((ws): ws is Workspace => ws !== undefined);
    return (
      <div
        className="flex-1 min-h-0"
        style={{
          display: 'grid',
          // Holds the hidden slots below, which are out of the grid's flow.
          position: 'relative',
          // Track count comes from `tiles`, not `multiviewIds` — an id whose
          // workspace is gone is filtered out above, and counting it would
          // leave an empty column in the grid.
          ...multiviewGridStyle(tiles.length, multiviewArrangement),
          gap: '2px',
          backgroundColor: 'var(--bg-surface)',
        }}
      >
        {tiles.map((ws) => (
          <MultiviewWorkspaceSlot
            key={ws.id}
            workspace={ws}
            isActive={ws.id === activeWorkspaceId}
            multiviewCount={multiviewIds.length}
            arrangement={multiviewArrangement}
            onActivate={setActiveWorkspace}
            onRemove={removeMultiviewWorkspace}
            hostedElsewhere={ws.id === hostedId}
            railCovered={railCovered}
          />
        ))}
        {/* No other workspace is mounted here, but a bot's worker goes on in its tab. */}
        {workspaces.filter((ws) => !multiviewIds.includes(ws.id) && openBrowserTasks.has(ws.id) && holdsBotTab(ws)).map((ws) => (
          <WorkspaceSlot key={ws.id} workspace={ws} isActive={false} parked={parkedWorkspaceIds[ws.id] === true} />
        ))}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 relative">
      {workspaces.map((ws) => (
        <WorkspaceSlot
          key={ws.id}
          workspace={ws}
          isActive={ws.id === activeWorkspaceId}
          // Only the active slot shows, so only it takes the flag: a rail
          // toggle then re-renders one memoized slot, not all of them.
          railCovered={railCovered && ws.id === activeWorkspaceId}
          // Visible ⇒ never rendered as parked, regardless of the parked set.
          // activeWorkspaceId is assigned directly by several handoff paths
          // (removeWorkspace, loadSession) that
          // don't run the un-park action, so a parked id promoted to active
          // would otherwise render a blank viewport until the 30s sweep. This
          // render guard covers every current and future promotion path; the
          // slice still converges its state via the clears in those sites.
          parked={
            ws.id === hostedId || (
              parkedWorkspaceIds[ws.id] === true &&
              ws.id !== activeWorkspaceId &&
              !multiviewIds.includes(ws.id)
            )
          }
        />
      ))}
    </div>
  );
}
