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

/** A pane on the visiting list, with where it sorts. */
export interface NeedingYouEntry {
  pane: FleetPane;
  /** 0 prompt, 1 blocked or waiting, 2 unread turn end. */
  tier: number;
  /** Newest activity stamp; 0 when none is known. */
  stamp: number;
}

/**
 * The panes "Go to next pane needing you" visits, in visiting order. It reads
 * the Fleet board's panes and the attention class Fleet sorts them by
 * (`fleetAttentionClass`):
 *   0. a permission or approval prompt (`awaiting_input`);
 *   1. an agent that is blocked or waiting on you: a question, a failed turn,
 *      or supervision that gave up;
 *   2. a turn that ended and has not been looked at (`complete`).
 * Within a tier, the pane that has waited longest comes first. A running pane
 * gone quiet (Fleet's "unconfirmed") asks nothing of you and is left out, and
 * so are remote rows: they are reached through their own host.
 */
export function panesNeedingYou(
  panes: readonly FleetPane[],
  ctx: Pick<FleetGroupContext, 'surfacePendingQuestion' | 'surfaceActivityAt' | 'surfaceOutputAt' | 'surfaceTurnOpenAt'>,
): NeedingYouEntry[] {
  const ranked: NeedingYouEntry[] = [];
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
  ranked.sort(compareEntries);
  return ranked;
}

// A pane with no stamp has no known wait: it goes after the dated ones.
const waitOrder = (stamp: number) => (stamp > 0 ? stamp : Number.POSITIVE_INFINITY);

function compareEntries(a: Pick<NeedingYouEntry, 'tier' | 'stamp'>, b: Pick<NeedingYouEntry, 'tier' | 'stamp'>): number {
  return a.tier - b.tier || waitOrder(a.stamp) - waitOrder(b.stamp);
}

/** Where the last jump landed, so the next press goes on from there. */
export type NeedingYouCursor = Pick<NeedingYouEntry, 'tier' | 'stamp'> & { ptyId: string };

const entryPty = (e: NeedingYouEntry) => fleetTargetPtyId(e.pane);

/**
 * The pane to go to next, so pressing again cycles:
 * - the focused pane is on the list: the one after it, wrapping round;
 * - it is not, but the last jump landed somewhere (`cursor`), the first pane
 *   that sorts after that place. Looking at a finished turn takes it off the
 *   list, and the next press still goes on rather than starting over;
 * - otherwise, the first pane.
 * Null when nothing needs you.
 */
export function pickNextNeedingYou(
  list: readonly NeedingYouEntry[],
  focusedPtyId: string | null,
  cursor: NeedingYouCursor | null = null,
): NeedingYouEntry | null {
  if (list.length === 0) return null;
  if (focusedPtyId) {
    const at = list.findIndex((e) => entryPty(e) === focusedPtyId || e.pane.ptyId === focusedPtyId);
    if (at >= 0) return list[(at + 1) % list.length];
  }
  if (cursor && cursor.ptyId === focusedPtyId) {
    const after = list.find((e) => compareEntries(e, cursor) > 0);
    return after ?? list[0];
  }
  return list[0];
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
  cursor: NeedingYouCursor | null = null,
): NeedingYouEntry | null {
  const { panes } = selectFleetBoard(state, { now, sortMode: 'attention' });
  return pickNextNeedingYou(panesNeedingYou(panes, state), focusedPtyId(state), cursor);
}
