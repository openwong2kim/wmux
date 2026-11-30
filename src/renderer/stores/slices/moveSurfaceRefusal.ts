// Issue #3547 — the rules that decide whether a tab (surface) may move to
// another pane, or out into a pane of its own, and where it lands.
//
// Pure: reads a slice of the store state and nothing else, so the menu can ask
// "would this be refused, and why" without touching the store, and the store
// action (paneSlice.moveSurface) runs the very same rules before it mutates.
//
// v1 table (the design comment on #3547), minus `held-browser`: that state lives
// in main only and is checked on the RPC path (PR 3). Two more renderer-side
// approximations are documented where they apply: chat-v2 pane claims (daemon
// only) and A2A exposures (main only).

import type { PaneLeaf, Surface, Workspace } from '../../../shared/types';
import type { PanePolicy } from '../../../shared/browserPolicy';
import type { A2aLinkOfferRecordV1, A2aLinkRecordV1 } from '../../../shared/a2aRemote';
import type { DropEdge } from '../../components/Pane/paneDrag';
import { findPane, getLeafPanes, getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { STASHABLE_SURFACE_TYPES } from '../../../shared/paneStash';
import { isShadowWorkspace } from '../shadowWorkspace';
import { isChatV2Covering } from '../../components/ChatV2/coverage';
import { isTerminalKindSurfaceType } from '../../components/Pane/surfaceKinds';
import { MAX_PANES_PER_WORKSPACE } from './paneLimits';

/** Which tab strip of a pane a surface belongs to (Pane.tsx: terminal column vs work area). */
export type SurfaceStrip = 'terminal' | 'work';

export type MoveTarget =
  /**
   * Into a pane's tab strip. `index` counts within that strip only (a pane in
   * split mode draws a terminal strip and a work strip), in `leaf.surfaces`
   * order, and is the tab's position AFTER the move. Omitted = after the last
   * tab of that strip.
   */
  | { kind: 'pane'; paneId: string; strip: SurfaceStrip; index?: number }
  /** Into a new pane created beside `paneId`, on `edge`. */
  | { kind: 'split'; paneId: string; edge: DropEdge };

export type MoveRefusal =
  | 'read-only'
  | 'surface-type'
  | 'agent'
  | 'chat'
  | 'remote-shared'
  | 'policy-locked'
  | 'stashed'
  | 'strip-mismatch'
  | 'cross-workspace'
  | 'pane-cap'
  | 'no-op'
  | 'not-ready'
  /** Unknown workspace, surface or target pane (a stale id, not a user error). */
  | 'not-found';

export type MoveResult = { ok: true } | { ok: false; reason: MoveRefusal };

export interface MoveContext {
  /**
   * Browser policies by pane id, fetched by the caller (they are reachable
   * only through async IPC). When absent the policy rule is skipped; a null
   * value means "that pane has no policy". A pane the move involves that has
   * NO key was not fetched (the layout changed between the fetch and the
   * move), so the move is refused as `not-ready`.
   */
  policies?: Record<string, PanePolicy | null | undefined>;
}

/** The part of the store these rules read. */
export interface MoveRefusalState {
  workspaces: Workspace[];
  readOnly?: boolean;
  paneGate?: 'pending' | 'ready';
  surfaceAgent?: Record<string, { name?: string } | undefined>;
  a2aRemote?: { links: A2aLinkRecordV1[]; offers: A2aLinkOfferRecordV1[] };
}

/** The strip a surface type draws in. Callers only ask for movable types. */
export function surfaceStrip(surfaceType: string | undefined): SurfaceStrip {
  return isTerminalKindSurfaceType(surfaceType) ? 'terminal' : 'work';
}

/**
 * Map a strip-relative insert index to a position in `surfaces` (the target
 * leaf's surfaces with the moving tab already removed). Inserting before the
 * strip's `index`-th tab keeps the other strip's tabs in their relative order;
 * past the end of the strip it goes right after the strip's last tab, or at the
 * end when the strip is empty.
 */
export function stripInsertPosition(
  surfaces: ReadonlyArray<{ surfaceType?: string }>,
  strip: SurfaceStrip,
  index: number | undefined,
): number {
  const positions: number[] = [];
  surfaces.forEach((s, i) => {
    if (surfaceStrip(s.surfaceType) === strip) positions.push(i);
  });
  const at = index === undefined ? positions.length : Math.max(0, Math.min(Math.floor(index), positions.length));
  if (at < positions.length) return positions[at];
  return positions.length > 0 ? positions[positions.length - 1] + 1 : surfaces.length;
}

interface Located {
  ws: Workspace;
  leaf: PaneLeaf;
  surface: Surface;
  /** The leaf sits in `ws.stashedPanes`, not in the layout. */
  stashed: boolean;
}

function locateSurface(state: MoveRefusalState, wsId: string, surfaceId: string): Located | 'no-ws' | null {
  const ws = state.workspaces.find((w) => w.id === wsId);
  if (!ws) return 'no-ws';
  for (const leaf of getLeafPanes(ws.rootPane)) {
    const surface = leaf.surfaces.find((s) => s.id === surfaceId);
    if (surface) return { ws, leaf, surface, stashed: false };
  }
  for (const entry of ws.stashedPanes ?? []) {
    const leaf = entry?.pane;
    const surface = leaf?.surfaces.find((s) => s.id === surfaceId);
    if (leaf && surface) return { ws, leaf, surface, stashed: true };
  }
  return null;
}

function isAgentSurface(state: MoveRefusalState, surface: Surface): boolean {
  if (surface.surfaceType === 'browser' || !surface.ptyId) return false;
  return !!state.surfaceAgent?.[surface.ptyId]?.name;
}

/**
 * Renderer approximation of "chat-v2 owns the source pane": any tab of the
 * pane is in chat view, or the chat-v2 view covers its PTY. The daemon's pane
 * claims (mid-handoff) are checked on the RPC path.
 */
function isChatPane(leaf: PaneLeaf): boolean {
  return leaf.surfaces.some((s) => s.viewMode === 'chat' || isChatV2Covering(s.ptyId));
}

const LIVE_OFFER_STATES: ReadonlySet<string> = new Set(['open', 'claimed']);

/**
 * The pane is shared with another PC: a link that has not ended, or a share
 * offer of ours still waiting to become one. Exposures live in main and are
 * checked on the RPC path.
 */
function isRemoteShared(state: MoveRefusalState, wsId: string, paneId: string): boolean {
  const remote = state.a2aRemote;
  if (!remote) return false;
  const linked = remote.links.some((l) =>
    l.state !== 'revoked' && l.state !== 'broken' && l.local.workspaceId === wsId && l.local.paneId === paneId);
  if (linked) return true;
  return remote.offers.some((o) =>
    o.side === 'out' && LIVE_OFFER_STATES.has(o.state) && o.end.workspaceId === wsId && o.end.paneId === paneId);
}

function policyActive(p: PanePolicy | null | undefined): p is PanePolicy {
  return !!p && p.protected === true;
}

function samePolicy(a: PanePolicy, b: PanePolicy | null | undefined): boolean {
  if (!policyActive(b)) return false;
  return a.profileId === b.profileId
    && !!a.needsConfirm === !!b.needsConfirm
    && JSON.stringify(a.hosts) === JSON.stringify(b.hosts);
}

function hasKey(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Reasons that hold for the tab no matter where it goes (before identity rules). */
function baseRefusal(state: MoveRefusalState, wsId: string, surfaceId: string): MoveRefusal | Located {
  const ws = state.workspaces.find((w) => w.id === wsId);
  if (!ws) return 'not-found';
  if (state.readOnly || isShadowWorkspace(ws)) return 'read-only';
  if (state.paneGate !== 'ready') return 'not-ready';
  const loc = locateSurface(state, wsId, surfaceId);
  if (loc === null || loc === 'no-ws') return 'not-found';
  if (loc.stashed) return 'stashed';
  if (!STASHABLE_SURFACE_TYPES.has(loc.surface.surfaceType ?? 'terminal')) return 'surface-type';
  return loc;
}

/**
 * Rules tied to the PANE's identity (principal, chat-v2, links, browser
 * policy). They apply neither to the whole-pane shortcut, which keeps the pane
 * id, nor to a reorder inside the source pane.
 * `destPaneId` null = the destination is a new pane (no policy).
 */
function identityRefusal(
  state: MoveRefusalState,
  loc: Located,
  ctx: MoveContext | undefined,
  destPaneId: string | null,
): MoveRefusal | null {
  // A reorder inside the source pane keeps the tab in its pane: none of the
  // pane-identity rules apply.
  if (destPaneId === loc.leaf.id) return null;
  if (isAgentSurface(state, loc.surface)) return 'agent';
  if (isChatPane(loc.leaf)) return 'chat';
  if (isRemoteShared(state, loc.ws.id, loc.leaf.id)) return 'remote-shared';
  const policies = ctx?.policies;
  if (policies) {
    // Fetched for other panes than the ones involved now: the layout moved
    // under the caller, so refuse rather than skip the policy rule.
    if (!hasKey(policies, loc.leaf.id)) return 'not-ready';
    if (destPaneId !== null && !hasKey(policies, destPaneId)) return 'not-ready';
    const src = policies[loc.leaf.id];
    if (policyActive(src)) {
      const dest = destPaneId === null ? null : policies[destPaneId];
      if (!samePolicy(src, dest)) return 'policy-locked';
    }
  }
  return null;
}

/**
 * The tab's own reasons, independent of the target: read-only/shadow,
 * not-ready, stashed source, surface type, agent, chat, remote-shared, and
 * (when policies are supplied) a protected source pane. The menu uses it to
 * disable the move items. A protected source is reported as locked here even
 * though a pane with the identical policy would accept it; per-target answers
 * come from {@link getMoveRefusal}.
 */
export function getSurfaceOwnRefusal(
  state: MoveRefusalState,
  wsId: string,
  surfaceId: string,
  ctx?: MoveContext,
): MoveRefusal | null {
  const base = baseRefusal(state, wsId, surfaceId);
  if (typeof base === 'string') return base;
  return identityRefusal(state, base, ctx, null);
}

/**
 * Whether moving the tab is the whole-pane shortcut: its pane holds only this
 * tab and it is dropped on an edge of ANOTHER pane, so the pane itself moves
 * (paneSlice.movePane) and keeps its id.
 */
export function isWholePaneMove(leaf: PaneLeaf, target: MoveTarget): boolean {
  return target.kind === 'split' && leaf.surfaces.length === 1 && target.paneId !== leaf.id;
}

/** Why `moveSurface` would refuse this move, or null when it would go ahead. */
export function getMoveRefusal(
  state: MoveRefusalState,
  wsId: string,
  surfaceId: string,
  target: MoveTarget,
  ctx?: MoveContext,
): MoveRefusal | null {
  const base = baseRefusal(state, wsId, surfaceId);
  if (typeof base === 'string') return base;
  const loc = base;
  const { ws, leaf, surface } = loc;

  // Target pane: in this workspace's layout, its stash, another workspace, or nowhere.
  const liveTarget = findPane(ws.rootPane, target.paneId);
  if (!liveTarget || liveTarget.type !== 'leaf') {
    if ((ws.stashedPanes ?? []).some((e) => e?.pane?.id === target.paneId)) return 'stashed';
    const elsewhere = state.workspaces.some((w) => w.id !== ws.id
      && getWorkspaceLeafPanes(w).some((l) => l.id === target.paneId));
    return elsewhere ? 'cross-workspace' : 'not-found';
  }

  const strip = surfaceStrip(surface.surfaceType);
  if (target.kind === 'pane') {
    if (target.strip !== strip) return 'strip-mismatch';
    if (liveTarget.id === leaf.id) {
      // Compare within the strip: the strips draw separately, so a tab that
      // keeps its strip position has not moved even if a tab of the other
      // strip sits between it and its neighbours in `leaf.surfaces`.
      const stripTabs = leaf.surfaces.filter((s) => surfaceStrip(s.surfaceType) === strip);
      const current = stripTabs.findIndex((s) => s.id === surface.id);
      const last = stripTabs.length - 1;
      const requested = target.index === undefined ? last : Math.max(0, Math.min(Math.floor(target.index), last));
      if (requested === current) return 'no-op';
    }
    return identityRefusal(state, loc, ctx, liveTarget.id);
  }

  // kind: 'split'
  if (liveTarget.id === leaf.id && leaf.surfaces.length === 1) return 'no-op';
  if (isWholePaneMove(leaf, target)) return null;
  if (getWorkspaceLeafPanes(ws).length >= MAX_PANES_PER_WORKSPACE) return 'pane-cap';
  return identityRefusal(state, loc, ctx, null);
}
