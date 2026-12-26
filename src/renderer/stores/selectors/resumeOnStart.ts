// Whether a workspace's Claude Code and Codex panes go on by themselves after
// a restart. The one place that decides it: a workspace's own choice (its row
// menu) wins, and without one the app setting `claudeResumeOnStart` counts.

import type { StoreState } from '../index';
import { findWorkspaceSurfaceById, findWorkspaceSurfaceByPtyId } from '../../utils/paneTraversal';

export interface ResumeOnStart {
  enabled: boolean;
  /** Claude Code comes back in `bypassPermissions` when it ran in it. */
  keepBypass: boolean;
}

/**
 * Asked by whatever the caller knows. A pty or a surface is looked up where it
 * is now (stashed panes included), so a pane moved into another workspace
 * follows that one. A pane no workspace holds follows the app setting.
 *
 * Read it when it is needed (`useStore.getState()`), never subscribed to by a
 * pane: switching it on must not type into a pane already showing the pill.
 */
export function resumeOnStartFor(
  state: Pick<StoreState, 'workspaces' | 'claudeResumeOnStart'>,
  at: { workspaceId: string } | { surfaceId: string } | { ptyId: string },
): ResumeOnStart {
  const workspace = state.workspaces.find((ws) => (
    'workspaceId' in at ? ws.id === at.workspaceId
      : 'surfaceId' in at ? findWorkspaceSurfaceById(ws, at.surfaceId) !== null
        : findWorkspaceSurfaceByPtyId(ws, at.ptyId) !== null
  ));
  const own = workspace?.resumeAgentsOnStart;
  return {
    enabled: own ?? state.claudeResumeOnStart === true,
    // Only the choice made on this very workspace; the app setting alone never
    // brings an agent back without its permission questions.
    keepBypass: own === true,
  };
}
