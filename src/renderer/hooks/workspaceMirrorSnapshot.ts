// Pure builders for the WorkspaceMirror push payload (see
// ../../shared/workspaceMirror.ts and ../../main/workspace/WorkspaceMirror.ts).
//
// Extracted here — with no store/window imports — so the payload construction is
// unit-testable directly (the useWorkspaceMirrorPush hook itself pulls in the
// store/window and can't be imported under vitest). `findActivePtyId` /
// `collectOwnedPtyIds` were lifted out of useRpcBridge.ts so the mirror's `entries`
// payload is byte-identical to the `workspace.list` reply, with a single source
// of truth for the two helpers.

import type { AgentStatus, Pane, PaneLeaf, Workspace } from '../../shared/types';
import { getWorkspaceLeafPanes, getWorkspacePtyIds, type WorkspacePaneOwner } from '../../shared/paneUtils';
import type {
  WorkspaceListEntry,
  FleetSnapshot,
  FleetSnapshotPane,
  WorkspaceMirrorPushPayload,
} from '../../shared/workspaceMirror';
import { normalizeRoleBinding } from '../../shared/orchestratorRole';
import { isShadowWorkspaceId } from '../../shared/pcRail';
import { paneTag } from '../utils/paneNaming';
import type { StoreState } from '../stores';
import { selectFleetPanes, surfaceAttentionStatus, type FleetPane, type FleetSelectorState } from '../stores/selectors/fleet';

/**
 * The push builder's input: everything the fleet snapshot reads (below) plus
 * the role→model bindings the D2 resolution needs. Optional so states built for
 * fleet-only tests keep compiling — an absent map simply yields an empty
 * roleBindings payload (still COMPLETE: no roles bound means no bindings).
 *
 * INDEXED off StoreState (type-only import, same pattern as fleet.ts) so a
 * store field rename breaks compilation here instead of silently producing an
 * always-empty bindings map that main would trust as "nothing bound"
 * (3-way review: Claude+GLM).
 */
export type MirrorSnapshotState = FleetSnapshotState & {
  orchestratorRoleBindings?: StoreState['orchestratorRoleBindings'];
  sessionRestored?: StoreState['sessionRestored'];
  sessionLoadSettled?: StoreState['sessionLoadSettled'];
  sidebarPinnedIds?: StoreState['sidebarPinnedIds'];
  activeWorkspaceId?: StoreState['activeWorkspaceId'];
  surfaceGitBranch?: StoreState['surfaceGitBranch'];
  appRoute?: StoreState['appRoute'];
  botsWorkerPanel?: StoreState['botsWorkerPanel'];
};

/**
 * What `buildFleetSnapshots` reads: the fleet selector's state plus every map
 * that can testify a PTY belongs to an agent rather than to the human. All
 * optional so fleet-only fixtures keep compiling — a missing map is simply one
 * fewer piece of evidence, and the answer degrades to `undefined` (unknown),
 * never to a false "this is a shell".
 */
export type FleetSnapshotState = FleetSelectorState & {
  paneRole?: StoreState['paneRole'];
  resumeBindingByPtyId?: StoreState['resumeBindingByPtyId'];
  resumeHintByPtyId?: StoreState['resumeHintByPtyId'];
  agentAliveByPtyId?: StoreState['agentAliveByPtyId'];
  commandRunningByPtyId?: StoreState['commandRunningByPtyId'];
};

/**
 * Resolve the ptyId of a workspace's active pane + active surface.
 *
 * Used by the workspace.list RPC response so hook bridge scripts
 * (integrations/<agent>/bin/wmux-bridge.mjs) can resolve their hook
 * payload's cwd → workspace → activePtyId in a single round-trip.
 */
export function findActivePtyId(rootPane: Pane | undefined, activePaneId: string): string | null {
  if (!rootPane) return null;
  const findLeaf = (pane: Pane): PaneLeaf | null => {
    if (pane.type === 'leaf') return pane.id === activePaneId ? pane : null;
    for (const child of pane.children) {
      const found = findLeaf(child);
      if (found) return found;
    }
    return null;
  };
  const leaf = findLeaf(rootPane);
  if (!leaf) return null;
  const surface = leaf.surfaces.find((s) => s.id === leaf.activeSurfaceId);
  return surface?.ptyId ?? null;
}

/**
 * All ptyIds a workspace OWNS (every leaf, every surface — visible or stashed).
 *
 * Workspace-wide, and it has to be (#977). This array is not just a wire field:
 * main's `resolvePtyIdForSignal` treats it as the MEMBERSHIP test for a hook's
 * `WMUX_PTY_ID`, and a miss falls through to the workspace's active pane. Scope
 * it to the visible tree and a stashed agent's every hook — turn-end, awaiting
 * input, resume binding — silently lands on whichever pane the user happens to
 * be looking at. That is a wrong answer delivered confidently, which is worse
 * than none.
 *
 * The field's own contract already said "the whole workspace"; this makes it
 * true. Visible leaves come first, so the `ptyIds[0]` fallbacks around
 * `resolvePtyIdForSignal` still land on an on-screen pane.
 */
export function collectOwnedPtyIds(ws: WorkspacePaneOwner): string[] {
  return getWorkspacePtyIds(ws);
}

/**
 * Build the `workspace.list`-shaped entries. MUST stay identical to the
 * renderer's `workspace.list` reply (useRpcBridge.ts) — both call this so the
 * mirror and the round-trip can never diverge.
 */
export function buildWorkspaceListEntries(workspaces: Workspace[]): WorkspaceListEntry[] {
  return workspaces.map((w) => ({
    id: w.id,
    name: w.name,
    metadata: {
      cwd: w.metadata?.cwd ?? null,
      gitBranch: w.metadata?.gitBranch ?? null,
      agentName: w.metadata?.agentName ?? null,
      agentStatus: w.metadata?.agentStatus ?? null,
      status: w.metadata?.status ?? null,
      progress: w.metadata?.progress ?? null,
    },
    startupCwd: w.profile?.startupCwd || null,
    // Phase 1 hook plugin support — bridge scripts resolve hook payload's
    // cwd → workspace → activePtyId. activePtyId is the active pane's active
    // surface; ptyIds is the union over the whole workspace.
    activePtyId: findActivePtyId(w.rootPane, w.activePaneId),
    ptyIds: collectOwnedPtyIds(w),
  }));
}

/**
 * Roll the fleet selector up into one FleetSnapshot per workspace — but
 * SURFACE-accurate, which is where this deliberately diverges from the cockpit.
 *
 * The UI rollup (`selectFleetPanes`, fleet.ts) returns one row per leaf pane:
 * ptyId is the ACTIVE surface, but agentStatus is the most-urgent attention
 * status rolled across ALL of the leaf's surfaces — correct for a pane CARD (a
 * background tab awaiting input must light the card). For the mirror it is
 * wrong: the heartbeat's `[fleet-snapshot]` prompt tells the orchestrator
 * "pane=<ptyId> state=<status> — verify then press", so pairing the active
 * surface's ptyId with a background tab's attention status would aim the brain
 * at the wrong terminal (possible mis-approval). UI lights the pane; actuation
 * must target the surface.
 *
 * So per leaf we emit:
 *   1. one row per surface that holds its OWN retained attention status
 *      (ptyId = THAT surface, agentStatus = its `surfaceAgentStatus` entry), and
 *   2. for the pane's ACTIVE surface, when it carries no attention entry of its
 *      own, one row with the pane-level non-attention status (running/idle) —
 *      so single-surface panes are byte-identical to before and the fleet tail
 *      counts stay meaningful.
 *
 * `isActivePane` stays true only for a row whose surface is the workspace's
 * active pane's ACTIVE surface (a background tab of the active pane is false).
 * `agentName` follows the same active-pane/active-surface fidelity rule.
 *
 * Reuse: `selectFleetPanes` supplies the per-leaf derived status + agentName;
 * running it again over the SAME state with the attention map emptied collapses
 * each pane to its non-attention derivation (metaStatus / hookRunning / idle),
 * which is exactly the base status the active surface must carry when a
 * background surface holds the attention.
 */
export function buildFleetSnapshots(state: FleetSnapshotState, ts: number): FleetSnapshot[] {
  // Pane-level derived row per leaf (active-surface ptyId, agentName, cwd,
  // isActivePane) — the canonical selector, keyed by paneId.
  const derivedByPane = new Map<string, FleetPane>();
  // #1343 — the mirror is the DECK's view, and the deck commands what it sees:
  // a remote pane is drivable only through its own host's input API, so an
  // `input.send` or an approval aimed at one would go nowhere and the
  // completion gate would wait on a session this desktop cannot end. The
  // callers hand this function the whole live store, so withholding
  // `remoteWorkspaces` has to be explicit — a type that merely omits the field
  // does not strip it at runtime. The rail's down rule goes with it: this
  // view never resolved a remote row, so it keeps them as it always has.
  const localOnly = { ...state, remoteWorkspaces: undefined, downHostIds: undefined, outdatedRemoteKeys: undefined, pcRailHostStatus: undefined, pcRailFeeds: undefined };
  for (const p of selectFleetPanes(localOnly)) derivedByPane.set(p.paneId, p);
  // Attention-stripped base status per leaf: the same selector with no retained
  // attention statuses collapses each pane to running/idle (its non-attention
  // derivation). This is what the active surface carries when the attention
  // actually belongs to a background surface.
  const baseByPane = new Map<string, AgentStatus>();
  // #1168 — the pending-question map is a SECOND attention source inside the
  // selector, so stripping only `surfaceAgentStatus` would leave a blocked pane
  // reporting `awaiting_input` as its non-attention base status. Both go.
  // #1509 — so does the third: an open dialog in the lifecycle status. Its
  // entries stay (the selector still needs each pane's agent NAME); only the
  // status is neutralized.
  const surfaceAgentNoAttention: FleetSelectorState['surfaceAgent'] = {};
  for (const [ptyId, agent] of Object.entries(localOnly.surfaceAgent ?? {})) {
    surfaceAgentNoAttention[ptyId] = agent.status === 'awaiting_input' ? { ...agent, status: 'idle' } : agent;
  }
  for (const p of selectFleetPanes({
    ...localOnly,
    surfaceAgentStatus: {},
    surfacePendingQuestion: {},
    surfaceAgent: surfaceAgentNoAttention,
  })) {
    baseByPane.set(p.paneId, p.agentStatus);
  }

  // Is this PTY an agent, as opposed to the human's own shell? Per-PTY, so
  // unlike `agentName` (active-pane only) it answers for background workers
  // too — the deck's gates read it to tell a delegated agent from a zsh the
  // operator typed into.
  //
  // THREE-STATE on purpose. `false` disarms both gates for the pane, so it is
  // only ever returned for a pane positively known to be a shell; a pane we
  // simply have not learned about yet (the detection window) answers
  // `undefined`, and the gates read that as "assume agent" — the behaviour
  // they shipped with. Evidence, most to least direct:
  //   - `surfaceAgent` has an entry (the #850 detector identity). Membership,
  //     not `.name`: a status-only broadcast can create a nameless entry, and
  //     a nameless agent is still an agent.
  //   - a retained attention status (awaiting_input / waiting / complete /
  //     error). These come only from agent lifecycle broadcasts — a shell
  //     never produces one.
  //   - a transcript-derived pending question (#1168).
  //   - a resume binding or hint: the daemon knows an agent SESSION for this
  //     pty. This is what survives a daemon restart or an uncatalogued agent
  //     whose detector never re-matched.
  //   - process truth (`agentAliveByPtyId === true`, AgentProcessTracker).
  //   - a bound orchestrator role on the pane (fan-out lanes are agents by
  //     construction).
  // The one negative: OSC 133 prompt state exists for this pty, i.e. the
  // daemon has watched an interactive SHELL own it and print prompts, and
  // nothing above ever attributed an agent to it.
  const agentIdentity = (ptyId: string, paneId: string): boolean | undefined => {
    if (!ptyId) return undefined;
    if (state.surfaceAgent && ptyId in state.surfaceAgent) return true;
    if (state.surfaceAgentStatus[ptyId] !== undefined) return true;
    if (state.surfacePendingQuestion?.[ptyId]?.trim()) return true;
    if (state.resumeBindingByPtyId?.[ptyId] || state.resumeHintByPtyId?.[ptyId]) return true;
    if (state.agentAliveByPtyId?.[ptyId] === true) return true;
    if (state.paneRole?.[paneId]) return true;
    if (state.commandRunningByPtyId?.[ptyId] !== undefined) return false;
    return undefined;
  };

  const byWs = new Map<string, FleetSnapshot>();
  for (const ws of state.workspaces) {
    // Workspace-OWNED, not visible-only (#977): selectFleetPanes already walks
    // the stash, and a snapshot that dropped those rows told the deck's
    // heartbeat and completion gate that a workspace with a running stashed
    // worker was quiescent — the gate would finish over an agent mid-task.
    for (const leaf of getWorkspaceLeafPanes(ws)) {
      const derived = derivedByPane.get(leaf.id);
      if (!derived) continue; // selectFleetPanes emits every leaf → always present
      let snap = byWs.get(ws.id);
      if (!snap) {
        snap = { workspaceId: ws.id, ts, panes: [] };
        byWs.set(ws.id, snap);
      }
      const activePtyId = derived.ptyId; // selector's active-surface pty ('' if unspawned)
      const emitted = new Set<string>();
      // (1) One row per surface holding its OWN retained attention status.
      for (const s of leaf.surfaces) {
        if (!s.ptyId) continue;
        // #1168 — a pending question is an attention source in its own right,
        // promoted here for the same reason selectFleetPanes promotes it. The
        // stripped base pass below cannot carry it (that pass exists to produce
        // the NON-attention status), so without this the mirror is the one
        // consumer the fix misses — and it is the expensive one to miss: a stop
        // that asks a question writes `complete` and the question in ONE
        // broadcast, so the row read `complete` and `reasonFor` never called the
        // pane blocked. The deck heartbeat and the completion gate then treat a
        // workspace waiting on an answer as quiescent, which is the same class
        // of error the #977 note below describes. It also emits a row for a
        // question that OUTLIVED its retained status — focusing the pane clears
        // `surfaceAgentStatus` but not the question.
        // #1509 — and an open dialog the user already looked at: the shared
        // helper reads it from the pane's lifecycle status.
        const att = surfaceAttentionStatus(state, s.ptyId);
        if (att === undefined) continue;
        const isActiveSurface = s.id === leaf.activeSurfaceId;
        const row: FleetSnapshotPane = {
          ptyId: s.ptyId,
          // agentName is workspace-level (active-pane derived) → only the active
          // pane's ACTIVE surface may carry it; null everywhere else.
          agentName: derived.isActivePane && isActiveSurface ? (derived.agentName ?? null) : null,
          agentStatus: att,
          isActivePane: derived.isActivePane && isActiveSurface,
        };
        // Omitted, never `false`, when the identity is unknown — see agentIdentity.
        const surfaceIsAgent = agentIdentity(s.ptyId, leaf.id);
        if (surfaceIsAgent !== undefined) row.isAgent = surfaceIsAgent;
        if (s.cwd !== undefined) row.cwd = s.cwd;
        snap.panes.push(row);
        emitted.add(s.ptyId);
      }
      // (2) Active surface's own row with the pane-level non-attention status,
      //     unless it already emitted an attention row of its own above.
      if (!emitted.has(activePtyId)) {
        const out: FleetSnapshotPane = {
          ptyId: activePtyId,
          agentName: derived.agentName ?? null,
          agentStatus: baseByPane.get(leaf.id) ?? 'idle',
          isActivePane: derived.isActivePane,
        };
        const paneIsAgent = agentIdentity(activePtyId, leaf.id);
        if (paneIsAgent !== undefined) out.isAgent = paneIsAgent;
        if (derived.cwd !== undefined) out.cwd = derived.cwd;
        snap.panes.push(out);
      }
    }
  }
  return [...byWs.values()];
}

/**
 * ptyId → resolved role binding for every surface whose pane carries a bound
 * role — the SAME resolution the `input.findOwnerWorkspace` reply performs
 * (paneRole[leaf.id] → orchestratorRoleBindings[role], normalized), so the
 * mirror and the round-trip can never disagree on a binding. The map is
 * COMPLETE by construction: a ptyId absent from it has no binding.
 *
 * That completeness is why the walk below is workspace-OWNED (#977). The
 * ownership entries beside this map already list a stashed pane's ptys, and
 * resolveRoleBindingForPty treats absence as authoritative exactly when the
 * same snapshot owns the pty — so a visible-only walk here answered "unbound"
 * for a role-bound stashed pane, and input.send skipped the enforced model.
 */
export function buildRoleBindings(state: MirrorSnapshotState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const paneRole = state.paneRole ?? {};
  const bindings = state.orchestratorRoleBindings ?? {};
  // Fast exit for the common case (no roles bound anywhere): skip the
  // ws×leaf×surface walk this builder otherwise pays on every mirror push.
  if (Object.keys(paneRole).length === 0 || Object.keys(bindings).length === 0) return out;
  for (const w of state.workspaces) {
    for (const leaf of getWorkspaceLeafPanes(w)) {
      const role = paneRole[leaf.id];
      if (!role) continue;
      const binding = normalizeRoleBinding(bindings[role]);
      if (!binding) continue;
      for (const s of leaf.surfaces) {
        if (s.ptyId) out[s.ptyId] = binding;
      }
    }
  }
  return out;
}

/**
 * ptyId → paneId for every surface of every pane, stashed panes included
 * (per-pane Chrome profiles). COMPLETE by construction, so main can resolve a
 * calling PTY's pane locally and prune bindings of panes that are gone — which
 * is exactly why the walk is workspace-OWNED: a visible-only map would make a
 * stashed pane's binding look orphaned.
 */
export function buildPanePtys(workspaces: Workspace[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const w of workspaces) {
    for (const leaf of getWorkspaceLeafPanes(w)) {
      for (const s of leaf.surfaces) {
        if (s.ptyId) out[s.ptyId] = leaf.id;
      }
    }
  }
  return out;
}

/** paneId → auto tag (`#w1-2`) for every pane, stashed panes included (see `paneTags`). */
export function buildPaneTags(workspaces: Workspace[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const w of workspaces) {
    for (const leaf of getWorkspaceLeafPanes(w)) out[leaf.id] = paneTag(w, leaf);
  }
  return out;
}

/** Every pane id in the layout, stashed panes included (see `paneIds`). */
export function buildPaneIds(workspaces: Workspace[]): string[] {
  return workspaces.flatMap((w) => getWorkspaceLeafPanes(w).map((leaf) => leaf.id));
}

/** Assemble the full push payload from the live store state at `now()`. */
export function buildWorkspaceMirrorPayload(
  state: MirrorSnapshotState,
  now: () => number = Date.now,
): WorkspaceMirrorPushPayload {
  const ts = now();
  // The PC rail's shadow workspaces show another computer's panes: main and
  // the daemon never see them (no workspace_list row, fan-out target or pane).
  if (state.workspaces.some((w) => isShadowWorkspaceId(w.id))) {
    state = { ...state, workspaces: state.workspaces.filter((w) => !isShadowWorkspaceId(w.id)) };
  }
  return {
    ts,
    entries: buildWorkspaceListEntries(state.workspaces),
    fleets: buildFleetSnapshots(state, ts),
    roleBindings: buildRoleBindings(state),
    panePtys: buildPanePtys(state.workspaces),
    paneIds: buildPaneIds(state.workspaces),
    paneTags: buildPaneTags(state.workspaces),
    sessionRestored: state.sessionRestored === true,
    sessionLoadSettled: state.sessionLoadSettled === true,
    pinnedIds: [...(state.sidebarPinnedIds ?? [])],
    viewed: buildViewed(state),
    // The worker the Bots page shows beside its chat, while Bots is the page.
    ...(state.appRoute === 'bots' && state.botsWorkerPanel?.workspaceId ? { panelWorkspaceId: state.botsWorkerPanel.workspaceId } : {}),
  };
}

/** The active workspace, its active pane, and that pane's ACTIVE surface's
 *  own cwd and branch — what the human is looking at. Workspace metadata is
 *  not used: it holds whichever surface reported last. A value this surface
 *  never reported is omitted. Undefined when no workspace is active. */
export function buildViewed(state: MirrorSnapshotState): WorkspaceMirrorPushPayload['viewed'] {
  const ws = state.activeWorkspaceId
    ? state.workspaces.find((w) => w.id === state.activeWorkspaceId)
    : undefined;
  if (!ws) return undefined;
  const leaf = getWorkspaceLeafPanes(ws).find((p) => p.id === ws.activePaneId);
  const surface = leaf?.surfaces.find((s) => s.id === leaf.activeSurfaceId);
  const isTerminal = !!surface && (!surface.surfaceType || surface.surfaceType === 'terminal');
  const cwd = isTerminal && surface.cwd ? surface.cwd : undefined;
  const branch = isTerminal && surface.ptyId ? state.surfaceGitBranch?.[surface.ptyId] : undefined;
  return {
    workspaceId: ws.id,
    paneId: ws.activePaneId || null,
    ...(cwd ? { cwd } : {}),
    ...(branch ? { branch } : {}),
  };
}
