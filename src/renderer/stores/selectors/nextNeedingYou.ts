import { findLeaf } from '../../../shared/paneUtils';
import type { Workspace } from '../../../shared/types';
import {
  fleetAttentionClass,
  fleetTargetPtyId,
  newestPaneStamp,
  selectFleetBoard,
  type FleetBoardState,
  type FleetGroupContext,
  type FleetPane,
} from './fleet';

/**
 * The panes "Go to next pane needing you" visits, in visiting order. It reads
 * the Fleet board's panes and its attention classes, so it never disagrees
 * with the Needs you section about who is waiting:
 *   0. a permission or approval prompt (`awaiting_input`);
 *   1. an agent that is blocked or waiting on you: a question, a failed turn,
 *      or supervision that gave up;
 *   2. a turn that ended and has not been looked at (`complete`).
 * Within a tier, the pane that has waited longest comes first. Remote rows are
 * left out: they are reached through their own host, not a local pane.
 */
export function panesNeedingYou(
  panes: readonly FleetPane[],
  ctx: Pick<FleetGroupContext, 'surfacePendingQuestion' | 'surfaceActivityAt' | 'surfaceOutputAt' | 'surfaceTurnOpenAt'>,
): FleetPane[] {
  const ranked: { pane: FleetPane; tier: number; stamp: number }[] = [];
  for (const pane of panes) {
    if (pane.remote) continue;
    const target = fleetTargetPtyId(pane);
    if (!target) continue;
    const question = ctx.surfacePendingQuestion?.[target]?.trim() || undefined;
    const cls = fleetAttentionClass(pane, question);
    let tier: number;
    if (cls === 'needsYou' && pane.agentStatus === 'awaiting_input' && pane.supervision?.status !== 'stopped') tier = 0;
    else if (cls === 'needsYou' || cls === 'error') tier = 1;
    else if (cls === 'finished') tier = 2;
    else continue;
    ranked.push({ pane, tier, stamp: newestPaneStamp(target, ctx) });
  }
  // A pane with no stamp has no known wait: it goes after the dated ones.
  const order = (stamp: number) => (stamp > 0 ? stamp : Number.POSITIVE_INFINITY);
  ranked.sort((a, b) => a.tier - b.tier || order(a.stamp) - order(b.stamp));
  return ranked.map((r) => r.pane);
}

/**
 * The pane to go to next: the one after the focused pane in visiting order,
 * wrapping round, so pressing again cycles. From a pane that is not on the
 * list, the first one. Null when nothing needs you.
 */
export function pickNextNeedingYou(list: readonly FleetPane[], focusedPtyId: string | null): FleetPane | null {
  if (list.length === 0) return null;
  const at = focusedPtyId ? list.findIndex((p) => fleetTargetPtyId(p) === focusedPtyId || p.ptyId === focusedPtyId) : -1;
  return list[(at + 1) % list.length];
}

/** The pty of the focused pane's active tab in the shown workspace, if any. */
export function focusedPtyId(state: { workspaces: Workspace[]; activeWorkspaceId: string }): string | null {
  const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
  if (!ws) return null;
  const leaf = findLeaf(ws.rootPane, ws.activePaneId);
  const surface = leaf?.surfaces.find((s) => s.id === leaf.activeSurfaceId);
  return surface?.ptyId || null;
}

/** The next pane needing you, read from the live board. */
export function selectNextPaneNeedingYou(
  state: FleetBoardState & { activeWorkspaceId: string },
  now: number,
): FleetPane | null {
  const { panes } = selectFleetBoard(state, { now, sortMode: 'attention' });
  return pickNextNeedingYou(panesNeedingYou(panes, state), focusedPtyId(state));
}
