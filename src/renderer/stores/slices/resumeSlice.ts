// Resume-hint state slice (X6 Feature ②) — renderer-side mirror of the daemon's
// per-boot "this interactive pane was an agent before recovery" hint, keyed by
// ptyId. Drives the one-click "Resume Claude" pill on a recovered shell pane.
//
// All fields are TRANSIENT (never enter buildSessionData). Hydrated from
// `pty.list` on mount/reconnect (the daemon only sets `resumeAgent` for sessions
// RECOVERED this boot — never live reconnects, so the pill can't paste into a
// running agent). Cleared the moment the offer goes stale: the pill is clicked
// or dismissed, the user types into the pane, or the agent is detected live
// again (it relaunched).

import type { StateCreator } from 'zustand';
import type { StoreState } from '../index';
import type { AgentSlug } from '../../../shared/events';
import type { ResumeBinding } from '../../../shared/agentResume';
import {
  asRecoveryAgentSlug,
  mergeDeadPaneRecovery,
  type DeadPaneRecovery,
} from '../../../shared/ptyRecovery';
import type { Surface } from '../../../shared/types';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { saveSessionNow } from '../../utils/sessionSaveBridge';

export interface ResumeSlice {
  /**
   * Recovery offers rebound to a replacement pty. Kept separately so the
   * daemon's normal 15-second hydration (which does not list dead tombstones)
   * cannot erase the offer before the user accepts or dismisses it.
   */
  deadPaneRecoveryOfferByPtyId: Record<string, DeadPaneRecovery>;

  /**
   * Stage a known-dead session before clearing its surface ptyId. Staged on
   * the surface itself (`surface.pendingRecovery`, #2398), so it is saved with
   * the session until the replacement is created.
   */
  stageDeadPaneRecovery: (surfaceId: string, recovery: DeadPaneRecovery, previousPtyId?: string) => void;

  /** Move staged metadata onto the freshly-created replacement pty. */
  completeDeadPaneRecovery: (surfaceId: string, ptyId: string) => void;

  /** Per-ptyId resume hint (agent slug). Absent key = no pill for this pane. */
  resumeHintByPtyId: Record<string, AgentSlug>;

  /**
   * #1464: ptys whose offer was consumed (clicked, dismissed, typed-into or
   * the agent relaunched). hydrateResume skips them, so a later pty.list
   * snapshot — which still reports the hint, the daemon is never told about a
   * dismiss — cannot bring the pill back. The pill is an in-flow row now, so
   * re-showing it would also resize a terminal that may be running the agent.
   */
  resumeConsumedByPtyId: Record<string, true>;

  /**
   * X6 ③: per-ptyId resume binding (origin session id + cwd + permission mode),
   * surfaced alongside the slug for panes recovered-this-boot whose captured cwd
   * still matches (the daemon enforces that guard). Present → the pill can build
   * `--resume <id>` for the EXACT conversation; absent → the pill falls back to
   * cwd-relative `--continue`.
   */
  resumeBindingByPtyId: Record<string, ResumeBinding>;

  /** Ptys that have emitted their first data (shell prompt drawn) since mount.
   *  The resume pill is only clickable once its pane is here — guards against
   *  pasting `claude --continue` before the recovered pipe is writable (EI6). */
  ptyReadyByPtyId: Record<string, true>;

  /** Mark a pty interactive (first PTY data received). */
  markPtyReady: (ptyId: string) => void;

  /** The daemon went away: every pane is ready again only once its reattached pipe sends data (#3028). */
  forgetPtyReady: () => void;

  /**
   * A recovered pane whose last agent was one of the operator's custom agents
   * (stem and name): its session picker may be offered. Spent and cleared the
   * same way the registry hint is (resumeConsumedByPtyId).
   */
  resumeCustomHintByPtyId: Record<string, { stem: string; name: string }>;

  /** Replace the custom hints from a `pty.list` snapshot, skipping consumed ptys. */
  hydrateResumeCustom: (snapshot: Record<string, { stem: string; name: string }>) => void;

  /**
   * Offer a resume for a recovered agent pane, as the answer to its start says.
   * hydrateResume runs once per connection, and misses a pane that starts
   * later. One that was used or dismissed is not offered again.
   */
  setResumeHint: (ptyId: string, agent: AgentSlug, binding?: ResumeBinding) => void;

  /** Drop one pane's hint — clicked, dismissed, typed-into, or agent relaunched. */
  clearResumeHint: (ptyId: string) => void;

  /**
   * Replace the whole map from a `pty.list` snapshot. The daemon only reports
   * `resumeAgent` for sessions recovered-this-boot whose agent has NOT been
   * re-detected, so replacing on every hydrate drops a hint the moment the
   * agent relaunches. A pty whose offer was already consumed is skipped
   * (resumeConsumedByPtyId) — the daemon isn't told about a dismiss.
   */
  hydrateResume: (snapshot: Record<string, AgentSlug>) => void;

  /**
   * A new daemon recovered the panes again: its offers are new, so forget the
   * old daemon's hints and consumed marks. The next hydrate brings the hints
   * back as a change, which the auto-resume in each pane runs on.
   */
  resetResumeOffers: () => void;

  /** Replace the binding map from a `pty.list` snapshot (parallel to hydrateResume). */
  hydrateResumeBindings: (snapshot: Record<string, ResumeBinding>) => void;

  /**
   * OSC 133 shell state per ptyId — true = a foreground command owns the PTY
   * (e.g. a live `claude`), false = at a shell prompt. Absent key = the daemon
   * sent no value (shell integration off) → the resume chip falls back to its
   * activity heuristic. The AUTHORITATIVE gate for the persistent resume chip.
   */
  commandRunningByPtyId: Record<string, boolean>;

  /** Replace the OSC 133 map from a `pty.list` snapshot. */
  hydrateCommandRunning: (snapshot: Record<string, boolean>) => void;

  /**
   * Process-truth agent liveness per ptyId (daemon AgentProcessTracker) —
   * true = the pane's agent process is observed alive, false = it was observed
   * and DIED (the alive→dead edge), absent = never attributed. Sits between
   * OSC 133 and the activity heuristic in the resume chip's busy gate, so a
   * quiet-but-alive agent on a no-integration pane no longer surfaces the chip
   * mid-session.
   */
  agentAliveByPtyId: Record<string, boolean>;

  /** Replace the agent-liveness map from a `pty.list` snapshot. */
  hydrateAgentAlive: (snapshot: Record<string, boolean>) => void;

  /**
   * #2408: recovered ptys whose agent the daemon's screen tier sighted since
   * the restart (`resumeAgentOnScreen`): true while it is on screen, which
   * hides the pill only (the hint and its binding stay, and the pill is back
   * once a snapshot reports false); false while it is gone or not read yet.
   * Absent key = no sighting reported (an older daemon too).
   */
  resumeAgentOnScreenByPtyId: Record<string, boolean>;

  /** Replace the on-screen sighting map from a `pty.list` snapshot. */
  hydrateResumeAgentOnScreen: (snapshot: Record<string, boolean>) => void;
}

/** The surface with this id anywhere a workspace owns it, stashed panes included. */
function findSurfaceDraft(draft: StoreState, surfaceId: string): Surface | undefined {
  for (const ws of draft.workspaces) {
    for (const leaf of getWorkspaceLeafPanes(ws)) {
      const surface = leaf.surfaces.find((s) => s.id === surfaceId);
      if (surface) return surface;
    }
  }
  return undefined;
}

export const createResumeSlice: StateCreator<
  StoreState,
  [['zustand/immer', never]],
  [],
  ResumeSlice
> = (set, get) => ({
  resumeHintByPtyId: {},
  resumeCustomHintByPtyId: {},
  resumeConsumedByPtyId: {},
  resumeBindingByPtyId: {},
  commandRunningByPtyId: {},
  agentAliveByPtyId: {},
  resumeAgentOnScreenByPtyId: {},
  ptyReadyByPtyId: {},
  deadPaneRecoveryOfferByPtyId: {},

  stageDeadPaneRecovery: (surfaceId, recovery, previousPtyId) => set((draft: StoreState) => {
    if (!surfaceId) return;
    const surface = findSurfaceDraft(draft, surfaceId);
    if (!surface) return;
    const previous = surface.pendingRecovery
      ?? (previousPtyId ? draft.deadPaneRecoveryOfferByPtyId[previousPtyId] : undefined);
    surface.pendingRecovery = mergeDeadPaneRecovery(previous, recovery);
    if (previousPtyId && draft.deadPaneRecoveryOfferByPtyId[previousPtyId]) {
      delete draft.deadPaneRecoveryOfferByPtyId[previousPtyId];
      delete draft.resumeHintByPtyId[previousPtyId];
      delete draft.resumeBindingByPtyId[previousPtyId];
    }
  }),

  completeDeadPaneRecovery: (surfaceId, ptyId) => {
    let completed = false;
    set((draft: StoreState) => {
      if (!surfaceId || !ptyId) return;
      const surface = findSurfaceDraft(draft, surfaceId);
      const recovery = surface?.pendingRecovery;
      // Only a replacement that actually landed consumes the descriptor.
      if (!surface || !recovery || surface.ptyId !== ptyId) return;
      delete surface.pendingRecovery;
      completed = true;

      const agent = recovery.resumeAgent ?? asRecoveryAgentSlug(recovery.resumeBinding?.agent);
      if (!agent) return;
      draft.deadPaneRecoveryOfferByPtyId[ptyId] = recovery;
      draft.resumeHintByPtyId[ptyId] = agent;
      if (recovery.resumeBinding) {
        draft.resumeBindingByPtyId[ptyId] = recovery.resumeBinding;
      }
    });
    // The binding was saved the moment it landed (updateSurfacePtyId), with
    // the descriptor still on the surface. Save again so a restart before the
    // next save cannot bring the old session's recovery back beside the live
    // replacement (#2398). Gated like persistBindingNow.
    if (completed && get().paneGate === 'ready') saveSessionNow();
  },

  markPtyReady: (ptyId) => {
    // Hot path (fed per output-adjacent event from useTerminal): bail before
    // set() when already ready so the immer/update machinery doesn't run at
    // all for the steady-state repeat call.
    if (get().ptyReadyByPtyId[ptyId]) return;
    set((draft: StoreState) => {
      draft.ptyReadyByPtyId[ptyId] = true;
    });
  },

  forgetPtyReady: () => {
    if (Object.keys(get().ptyReadyByPtyId).length === 0) return;
    set((draft: StoreState) => {
      draft.ptyReadyByPtyId = {};
    });
  },

  setResumeHint: (ptyId, agent, binding) => set((draft: StoreState) => {
    if (draft.resumeConsumedByPtyId[ptyId]) return;
    draft.resumeHintByPtyId[ptyId] = agent;
    if (binding) draft.resumeBindingByPtyId[ptyId] = binding;
  }),

  clearResumeHint: (ptyId) => set((draft: StoreState) => {
    // Clear the binding together with the hint — the pill goes away as a unit
    // (clicked, dismissed, typed-into, or agent relaunched).
    if (draft.resumeHintByPtyId[ptyId]) {
      delete draft.resumeHintByPtyId[ptyId];
      draft.resumeConsumedByPtyId[ptyId] = true;
    }
    if (draft.resumeCustomHintByPtyId[ptyId]) {
      delete draft.resumeCustomHintByPtyId[ptyId];
      draft.resumeConsumedByPtyId[ptyId] = true;
    }
    if (draft.resumeBindingByPtyId[ptyId]) delete draft.resumeBindingByPtyId[ptyId];
    if (draft.deadPaneRecoveryOfferByPtyId[ptyId]) delete draft.deadPaneRecoveryOfferByPtyId[ptyId];
  }),

  hydrateResume: (snapshot) => set((draft: StoreState) => {
    draft.resumeHintByPtyId = {};
    for (const [ptyId, agent] of Object.entries(snapshot)) {
      if (!draft.resumeConsumedByPtyId[ptyId]) draft.resumeHintByPtyId[ptyId] = agent;
    }
    for (const [ptyId, recovery] of Object.entries(draft.deadPaneRecoveryOfferByPtyId)) {
      const agent = recovery.resumeAgent ?? asRecoveryAgentSlug(recovery.resumeBinding?.agent);
      if (agent) draft.resumeHintByPtyId[ptyId] = agent;
    }
  }),

  resetResumeOffers: () => set((draft: StoreState) => {
    draft.resumeHintByPtyId = {};
    draft.resumeCustomHintByPtyId = {};
    draft.resumeConsumedByPtyId = {};
  }),

  hydrateResumeCustom: (snapshot) => set((draft: StoreState) => {
    draft.resumeCustomHintByPtyId = {};
    for (const [ptyId, offer] of Object.entries(snapshot)) {
      if (!draft.resumeConsumedByPtyId[ptyId]) draft.resumeCustomHintByPtyId[ptyId] = { stem: offer.stem, name: offer.name };
    }
  }),

  hydrateResumeBindings: (snapshot) => set((draft: StoreState) => {
    draft.resumeBindingByPtyId = { ...snapshot };
    for (const [ptyId, recovery] of Object.entries(draft.deadPaneRecoveryOfferByPtyId)) {
      if (recovery.resumeBinding) draft.resumeBindingByPtyId[ptyId] = recovery.resumeBinding;
    }
  }),

  hydrateCommandRunning: (snapshot) => set((draft: StoreState) => {
    // A shell back at its prompt closes the pane's open turn. `commandRunning`
    // is the OSC 133 signal `isPaneAgentBusy` ranks FIRST — above process truth
    // — and a shell that is printing its own prompt cannot be mid-turn: the
    // agent the operator exited, or the one that died on a network error with
    // no turn-end hook, is no longer the thing owning this PTY. It is also the
    // only settle signal that needs no attribution, which is what makes it the
    // one that fires: `agentAliveByPtyId` is empty on panes the daemon's
    // process tracker never resolved, so the `agent.processExit` path never
    // reaches them and the latch held 'running' for minutes.
    //
    // Only a REPORTED `false` counts. A pty missing from the snapshot has no
    // shell integration at all (the daemon sends no value), and reading that
    // silence as "at a prompt" would settle every hook-governed pane on a
    // machine whose shell emits no markers. `surfaceActivityAt` is untouched:
    // it is evidence about when the pane was last heard from, not the claim.
    for (const ptyId of Object.keys(draft.surfaceTurnOpenAt)) {
      if (snapshot[ptyId] === false) {
        delete draft.surfaceTurnOpenAt[ptyId];
        if (draft.surfaceTurnOpenByDaemon) delete draft.surfaceTurnOpenByDaemon[ptyId];
      }
    }
    draft.commandRunningByPtyId = { ...snapshot };
  }),

  hydrateAgentAlive: (snapshot) => set((draft: StoreState) => {
    draft.agentAliveByPtyId = { ...snapshot };
  }),

  hydrateResumeAgentOnScreen: (snapshot) => set((draft: StoreState) => {
    draft.resumeAgentOnScreenByPtyId = { ...snapshot };
  }),
});
