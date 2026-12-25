// The panes that would go on by themselves after a restart but that nothing
// mounts: the automatic resume runs in a mounted pane, and a workspace outside
// the multiview grid on screen, a parked one and a stashed pane have none.

import type { StoreState } from '../index';
import type { PaneLeaf, Surface, Workspace } from '../../../shared/types';
import { getLeafPanes } from '../../../shared/paneUtils';
import { isShadowWorkspaceId } from '../../../shared/pcRail';
import { isTerminalSurfaceType, splitShownTerminal } from '../../components/Pane/surfaceKinds';
import { selectWorkerPanelHost } from '../slices/roomSlice';

type MountState = Pick<StoreState, 'workspaces' | 'activeWorkspaceId' | 'multiviewIds' | 'parkedWorkspaceIds' | 'appRoute' | 'botsWorkerPanel'>;

/** Whether the workspace's panes are mounted, shown or not (WorkspaceViewport's own rule). */
export function isWorkspaceMounted(state: MountState, workspaceId: string): boolean {
  if (selectWorkerPanelHost(state) === workspaceId) return true;
  const grid = state.multiviewIds;
  if (grid.length >= 2 && grid.includes(state.activeWorkspaceId)) return grid.includes(workspaceId);
  return workspaceId === state.activeWorkspaceId || grid.includes(workspaceId) || state.parkedWorkspaceIds[workspaceId] !== true;
}

export interface UnseenPane {
  workspace: Workspace;
  pane: PaneLeaf;
  /** The terminal the pane would draw: one per pane, as in a mounted one. */
  surface: Surface;
}

/** Every pane with a local terminal that nothing mounts. */
export function unseenPanes(state: MountState): UnseenPane[] {
  return state.workspaces.filter((ws) => !isShadowWorkspaceId(ws.id)).flatMap((workspace) => {
    const leaves = isWorkspaceMounted(state, workspace.id) ? [] : getLeafPanes(workspace.rootPane);
    for (const entry of workspace.stashedPanes ?? []) if (entry?.pane?.type === 'leaf') leaves.push(entry.pane);
    return leaves.flatMap((pane) => {
      const surface = splitShownTerminal(pane);
      return surface && isTerminalSurfaceType(surface.surfaceType) ? [{ workspace, pane, surface }] : [];
    });
  });
}
