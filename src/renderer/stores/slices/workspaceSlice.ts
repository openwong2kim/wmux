import { isPhoneWorkspaceId, PHONE_WORKSPACE_REQUEST_LIMIT } from '../../../shared/phoneWorkspaceRequests';
import { clampPrFixCycleCap } from '../../../shared/prFixCycleCap';
import { clampReviewNudgeHoldMinutes } from '../../../shared/reviewNudgeHold';
import type { StateCreator } from 'zustand';
import { sanitizeClaudeEffort } from '../../../shared/claudeModels';
import type { StoreState } from '../index';
import { createWorkspace, clonePaneTreeFresh, assignPaneOrdinals, generateId, BUILTIN_TEMPLATES, DEFAULT_PREFIX_CONFIG, buildDefaultCustomKeybindings, upgradeDefaultKeybindingsForPlatform, TERMINAL_STATES, NOTIFICATION_CATEGORIES, type ArchivedWorkspace, type Pane, type PaneLeaf, PROMPT_CACHE_TTL_MAX_MINUTES, type PromptCacheTtlMinutes, type SessionData, type StashedPane, type SurfaceHandoff, type Workspace, type WorkspaceMetadata, type WorkspaceProfile } from '../../../shared/types';
import { normalizeStarPromptState } from '../../../shared/starPrompt';
import { normalizeWorkspaceProfile } from '../../../shared/workspaceProfile';
import { builtinOwning, effectiveBindings, overridesFromDisabledCombos, sanitizeShortcutOverrides } from '../../../shared/keymap';
import { normalizeWorkspaceColor, type WorkspaceColorId } from '../../../shared/workspaceColors';
import { normalizeWorkspaceGroups, resolveWorkspaceGroupId } from '../../../shared/workspaceGroups';
import type { A2aRemoteSpawnedBy } from '../../../shared/a2aSpawn';
import { parseRemoteSpawnedBy, type RemoteSpawnedWorkspace } from '../../utils/remoteSpawnedBy';
import { normalizeRoleBindings } from '../../../shared/orchestratorRole';
import { getPresetById } from '../../../shared/layoutPresets';
import { companyPresetTree, companySeatsError, type CompanyWorkspaceInput } from '../../../shared/companyPreset';
import { setLocale as i18nSetLocale, t as i18nT, detectSupportedLocale, type Locale } from '../../i18n';
import { applyCustomCssVars, migrateCustomThemeColors } from '../../themes';
import { migrateThemePrefs, resolveThemeMode, systemPrefersDark } from '../../themeMode';
import { resetInspectState, extractLayout, buildPaneFromLayout, siteGuidesAutoEnablePatch } from './uiSlice';
import { sanitizeFontFamily } from '../../utils/terminalFont';
import { sanitizeTerminalCursorStyle } from '../../../shared/terminalCursor';
import { sanitizeImagePasteMode } from '../../../shared/imagePaste';
import { MULTIVIEW_ARRANGEMENTS } from '../../utils/multiviewGrid';
import { parseMultiviewGroups, promoteMultiviewGroup, pruneSavedMultiviewGroups } from '../../utils/multiviewGroups';
import { publishWorkspaceMetadataChanged, publishA2aTask } from '../../events/publisher';
import { retentionMigrationDone, markRetentionMigrationDone } from '../retentionMigration';
import { decUnread } from './notificationSlice';
import { ADDRESSABLE_NAME_MAX, workspaceNameRefusal, type NameRefusal } from '../../utils/addressableNames';
import type { TranslationKey } from '../../i18n/locales/en';
import { mergeDeadPaneRecovery, normalizeDeadPaneRecovery, type DeadPaneRecovery } from '../../../shared/ptyRecovery';
import { stashedPaneLiveness } from '../../../shared/paneStash';
import { chatViewFirstAskFromSession } from '../../components/Chat/chatViewFirstAsk';
import { resolveFinishedPane } from '../../../shared/finishedPane';
import { resolveAttentionBlink, resolveAttentionBlinkFinished, resolveAttentionRemindMs } from '../../components/Sidebar/attentionBlink';
import { resolveWindowGlass } from '../../utils/windowGlass';
import { restorePcRail } from './pcRailSlice';
import { LOCAL_PC_ID, isShadowWorkspaceId } from '../../../shared/pcRail';
import {
  buildShadowWorkspace,
  findRemoteSurface,
  reconcileShadowWorkspace,
  shadowBinding,
  shadowsToEvict,
} from '../shadowWorkspace';
import { clampFileTreeWidth } from '../../utils/fileTreeLayout';
import { isSleepPreventionMode } from '../../../shared/sleepPrevention';
import { parseWorkspaceCompany, type WorkspaceCompany } from '../../../shared/company';
import { clampSidebarWidth, dropOwnerFoldKeys, movePinned, pinnedFirst, pruneTaskGroupExpanded, resolveSidebarSortMode, sortModeMigratedToAttention, unpinNestedTasks } from '../../utils/sidebarLayout';
import { SIBLING_COLLISION_INTERVAL_CHOICES_MIN } from '../../../shared/siblingCollision';
import {
  collectLeafIds,
  getLeafPanes,
  getWorkspaceLeafPanes,
  getWorkspacePtyIds,
} from '../../../shared/paneUtils';

/** Collect all leaf panes from a pane tree (canonical walk, aliased locally). */
const collectLeafPanes = getLeafPanes;

/** A leaf's working directory: its active terminal's cwd, else the first
 *  terminal's that has one, else ''. */
function leafCwd(leaf: PaneLeaf): string {
  const isTerminal = (s: PaneLeaf['surfaces'][number]) => (s.surfaceType ?? 'terminal') === 'terminal' && !!s.cwd;
  const active = leaf.surfaces.find((s) => s.id === leaf.activeSurfaceId);
  if (active && isTerminal(active)) return active.cwd;
  return leaf.surfaces.find(isTerminal)?.cwd ?? '';
}

/**
 * Cold-park (TASK-9) may unmount a whole pane tree ONLY for a terminal-only
 * workspace. Unmounting one that holds a browser (live webview session),
 * editor (unsaved local scratch edits), or diff/git/review surface would lose
 * that state — unlike a terminal, whose bytes live in the daemon ring and
 * replay on reveal. A parked mixed workspace keeps its tree mounted and
 * unmounts only its terminals (WorkspaceSlot). Terminal-only means every
 * surface is a terminal (surfaceType absent defaults to terminal).
 */
/**
 * Cold-park convergence helper: drop a workspace's parked / idle-clock entries.
 * Called wherever activeWorkspaceId is assigned OUTSIDE setActiveWorkspace
 * (removeWorkspace, loadSession) so a promoted-to-visible workspace's park
 * state converges immediately instead of lingering until the next sweep. Guarded for stores/tests without the cold-park maps.
 */
/** The UI language a session restores to. */
export function sessionLocaleOf(data: Pick<SessionData, 'locale'>): Locale {
  if (data.locale) return data.locale as Locale;
  // No locale in session.json: either a genuinely first-ever run, or a
  // session.json written before this field existed. Either way the
  // user has never made an explicit choice, so detect once from the
  // OS locale (falling back to English) rather than silently sitting
  // on the hardcoded 'en' default. A user who DOES pick a language in
  // Settings gets `data.locale` populated from then on (setLocale
  // writes it), so this branch never re-fires for them.
  // `typeof window` guard, not a bare reference: loadSession also runs
  // under node-environment suites (workspaceColor, workspaceProjections,
  // paneOrdinal, remoteWorkspacesSlice) where `window` does not exist at
  // all, so a bare read is a ReferenceError — the same reason the
  // preload half of this feature guards `typeof navigator`.
  return detectSupportedLocale(
    (typeof window !== 'undefined' ? window.electronAPI?.systemLocale : undefined) ?? '',
  );
}

export function clearColdParkEntry(
  state: { parkedWorkspaceIds?: Record<string, true>; lastVisibleAt?: Record<string, number> },
  id: string,
): void {
  if (state.parkedWorkspaceIds && state.parkedWorkspaceIds[id]) delete state.parkedWorkspaceIds[id];
  if (state.lastVisibleAt && state.lastVisibleAt[id] !== undefined) delete state.lastVisibleAt[id];
}

/**
 * Task 6 (Remote Workspace Attach) — same convention as clearColdParkEntry:
 * call at EVERY site that assigns activeWorkspaceId, so selecting/promoting
 * a local workspace always drops any remote mirror selection. Without this,
 * WorkspaceCenter (which checks activeRemoteKey first) keeps showing a remote
 * mirror while the sidebar highlights the newly-active local workspace.
 * Guarded for stores/tests without the remoteWorkspacesSlice mounted.
 */
export function clearRemoteSelection(state: { activeRemoteKey?: string | null }): void {
  if (state.activeRemoteKey !== undefined && state.activeRemoteKey !== null) state.activeRemoteKey = null;
}

/**
 * #1086 — THE one place that makes a local workspace the visible surface.
 *
 * `activeWorkspaceId` and `activeRemoteKey` are independent fields and
 * WorkspaceCenter checks the remote one FIRST, so an assignment that forgets
 * `clearRemoteSelection` leaves the mirror on screen while the sidebar
 * highlights the local row — the user's click looks swallowed and only a
 * SECOND selection (which does run the clear) gets them back. The convention
 * of "remember to call the two helpers at every assignment site" is what kept
 * failing: it was documented but unenforceable, and new sites (orphan-session
 * adopt) shipped without it.
 *
 * So: never write `state.activeWorkspaceId = …` directly — call this. Both
 * companion clears are idempotent and guarded for stores/tests mounted
 * without the cold-park maps or the remoteWorkspacesSlice, so this is safe
 * everywhere. A guard test (activeWorkspaceIdAssignment.guard.test.ts) fails
 * the build if a raw assignment reappears anywhere in src/renderer.
 */
export function activateLocalWorkspace(
  state: {
    activeWorkspaceId: string;
    parkedWorkspaceIds?: Record<string, true>;
    lastVisibleAt?: Record<string, number>;
    activeRemoteKey?: string | null;
    multiviewIds?: string[];
    multiviewSavedGroups?: string[][];
  },
  id: string,
): void {
  state.activeWorkspaceId = id; // guard-allow — the one legal assignment (see the guard test)
  clearColdParkEntry(state, id);
  clearRemoteSelection(state);
  // A member of a saved multiview group brings its grid back, however it was
  // activated (sidebar, Ctrl+N, a notification, an agent).
  promoteMultiviewGroup(state, id);
}

/**
 * Drop multiview members whose workspace is gone, and disband a group left with
 * fewer than two. Call from every path where workspaces disappear — the same set
 * clearColdParkEntry covers (removeWorkspace, loadSession) — because they fail
 * the same way: the grid gate counts `multiviewIds` while the tiles are
 * filtered against live workspaces, so one live member plus one stale id
 * renders a one-tile "grid" with full multiview chrome that nothing but
 * Ctrl+Shift+G dismisses (#751).
 * Guarded for stores/tests mounted without uiSlice.
 */
export function pruneMultiviewMembership(state: {
  workspaces: Workspace[];
  multiviewIds?: string[];
  multiviewSavedGroups?: string[][];
}): void {
  const liveIds = new Set(state.workspaces.map((w) => w.id));
  // The saved groups fail the same way once one of them is put on screen.
  pruneSavedMultiviewGroups(state, liveIds);
  if (!state.multiviewIds || state.multiviewIds.length === 0) return;
  const live = state.multiviewIds.filter((id) => liveIds.has(id));
  state.multiviewIds = live.length <= 1 ? [] : live;
}

/**
 * Validate a persisted `StashedPane.origin` (#977).
 *
 * session.json is user-editable and can come from a newer build, so every field
 * is checked rather than trusted — a bad `direction` would build a branch in an
 * axis that does not exist, and a `sizes` array of the wrong length is exactly
 * the sizes/children mismatch that renders every survivor one slot off.
 * Returns undefined when anything is off, which degrades unstash to the
 * active-pane fallback instead of failing it.
 */
function normalizeStashOrigin(
  raw: unknown,
  wsId: string,
  paneId: string,
): StashedPane['origin'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Partial<NonNullable<StashedPane['origin']>>;
  if (typeof o.anchorPaneId !== 'string' || o.anchorPaneId.length === 0) {
    console.warn(`[wmux:stash] dropping origin on ws=${wsId} pane=${paneId}: bad anchorPaneId`);
    return undefined;
  }
  if (o.direction !== 'horizontal' && o.direction !== 'vertical') {
    console.warn(`[wmux:stash] dropping origin on ws=${wsId} pane=${paneId}: bad direction`);
    return undefined;
  }
  if (typeof o.sourceFirst !== 'boolean') {
    console.warn(`[wmux:stash] dropping origin on ws=${wsId} pane=${paneId}: bad sourceFirst`);
    return undefined;
  }
  const sizes = o.sizes;
  if (sizes !== undefined) {
    const usable =
      Array.isArray(sizes)
      && sizes.length === 2
      && sizes.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
    if (!usable) {
      // Keep the placement, drop the proportions — attachBeside already falls
      // back to [50,50] for anything that is not exactly two entries.
      console.warn(`[wmux:stash] dropping origin sizes on ws=${wsId} pane=${paneId}`);
      return { anchorPaneId: o.anchorPaneId, direction: o.direction, sourceFirst: o.sourceFirst };
    }
  }
  return {
    anchorPaneId: o.anchorPaneId,
    direction: o.direction,
    sourceFirst: o.sourceFirst,
    ...(sizes ? { sizes: [...sizes] } : {}),
  };
}

export function isTerminalOnlyWorkspace(ws: Workspace): boolean {
  // Workspace-wide (#977): a stashed browser surface still belongs to this
  // workspace, and cold-parking on the strength of the visible tree alone would
  // unload it under an eligibility test that never looked at it.
  for (const leaf of getWorkspaceLeafPanes(ws)) {
    for (const s of leaf.surfaces) {
      if (s.surfaceType !== undefined && s.surfaceType !== 'terminal') return false;
    }
  }
  return true;
}

/**
 * Build a non-colliding "<base> (copy)" / "<base> (copy N)" name for a
 * duplicate. An existing copy-suffix on the source is stripped first so
 * duplicating a copy yields "Foo (copy 2)" rather than "Foo (copy) (copy)".
 * Locale-neutral by design — mirrors the hardcoded "Workspace N" scheme used
 * by addWorkspace.
 */
function nextCopyName(base: string, existing: string[]): string {
  const taken = new Set(existing);
  const root = base.replace(/ \(copy(?: \d+)?\)$/, '') || base;
  const first = `${root} (copy)`;
  if (!taken.has(first)) return first;
  let n = 2;
  while (taken.has(`${root} (copy ${n})`)) n++;
  return `${root} (copy ${n})`;
}

export interface WorkspaceSlice {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  /** P2 — global high-water for stable Workspace.wsOrdinal allocation. Never
   *  decremented; persisted in SessionData so numbers survive restart. */
  nextWorkspaceOrdinal: number;
  // ─── Cold-park (TASK-9) — renderer-only, NOT persisted ───────────────────
  // Hidden workspaces idle past a threshold are "parked": WorkspaceViewport
  // renders a placeholder instead of PaneContainer, unmounting their terminals
  // (daemon PTY + store row survive). These maps are deliberately NOT part of
  // workspace metadata — metadata mutations publish over the RPC bus, and park
  // state is a local view concern that must never leave this renderer.
  /** Wall-clock ms a workspace was last visible (stamped when it goes hidden).
   *  Absent while a workspace is visible. */
  lastVisibleAt: Record<string, number>;
  /** Set membership (id → true) of currently cold-parked workspaces. */
  parkedWorkspaceIds: Record<string, true>;
  /** Immediately un-park a workspace (called synchronously on reveal so the
   *  same frame renders PaneContainer, not the placeholder). */
  unparkWorkspace: (id: string) => void;
  /** Idempotent periodic sweep: stamps newly-hidden workspaces, parks those
   *  idle past `thresholdMs`, and un-parks/clears any that are visible now.
   *  Visible = activeWorkspaceId OR a multiview member. Pure w.r.t. current
   *  state — safe to call on any cadence. */
  sweepColdPark: (nowTs: number, thresholdMs: number) => void;
  /** Create and activate a new workspace. An optional `profile` is normalized
   * (dropSecretKeys) and attached in the SAME immer set, so pane #1 spawns with
   * profile.startupCwd already present instead of a home fallback (#515). */
  addWorkspace: (name?: string, profile?: WorkspaceProfile, requestedId?: string) => void;
  addWorkspaceWithPreset: (presetId: string, name?: string) => void;
  /**
   * A company workspace from a preset (shared/companyPreset.ts): a pane per
   * seat in the preset layout, each seeded with its name, what it owns and its
   * launch line, and the CEO seat set before any agent starts. The seeds land
   * in the same update as the tree, so the pane funnel never sees a seat
   * without its seed. False when the input is not a valid company.
   */
  addCompanyWorkspace: (input: CompanyWorkspaceInput) => boolean;
  /**
   * "Add a seat on this PC…": a pane for a seat main has made (hireSeat), split
   * from the company's last staff pane (the CEO's when it has none) and
   * seeded with its name, what it owns, its launch line and folder, so the
   * pane funnel names it and starts its agent as it does a preset seat's. The
   * company comes forward first: the funnel starts only the active
   * workspace's panes, and the split then moves the focus to the new pane.
   * The new pane's id, or false: no company with a CEO pane, or the pane cap
   * (splitPane says so).
   */
  hireCompanySeat: (workspaceId: string, seat: { label: string; owns: string; command: string; cwd?: string; launchEnv?: Record<string, string> }) => string | false;
  /**
   * Duplicate an existing workspace's LAYOUT (pane tree, with fresh ids and
   * cleared ptyIds → new panes spawn their own PTYs) and its PROFILE (env +
   * startup command, re-normalized through the save-boundary secret policy).
   * The clone is named "<name> (copy [N])", inserted right after the source, and
   * activated. The company record is intentionally NOT copied.
   * No-op if the id is unknown.
   */
  duplicateWorkspace: (id: string) => void;
  removeWorkspace: (id: string) => void;
  // #1011 — Active → Archived → Permanently Deleted.
  archivedWorkspaces: ArchivedWorkspace[];
  phoneWorkspaceRequestIds: string[];
  /** Snapshot the configuration, then tear the workspace down exactly like
   *  Close (sessions die; the sidebar goes quiet; the config survives). */
  archiveWorkspace: (id: string) => void;
  /** Bring a snapshot back as a LIVE workspace: fresh ids, same name, color,
   *  profile, pane arrangement and w<N> ordinal. */
  restoreArchivedWorkspace: (archivedId: string) => void;
  /** Destroy the snapshot forever. */
  deleteArchivedWorkspace: (archivedId: string) => void;
  setActiveWorkspace: (id: string) => void;
  /** PC rail: when each shadow workspace was last active (memory only; LRU input). */
  shadowUsedAt: Record<string, number>;
  /** PC rail: per shadow, the host sessions it has shown (memory only), so a tab closed here is not re-added. */
  shadowKnownSessions: Record<string, string[]>;
  /**
   * PC rail: open one workspace of a web-paired computer from its feed row.
   * An open shadow is activated; otherwise one is built from the host's
   * layout, activated, and the least recently used shadows past the limit
   * are closed. Returns the shadow id, or null when the row cannot be shown.
   */
  openShadowWorkspace: (hostId: string, remoteWorkspaceId: string) => string | null;
  /** PC rail: apply the host's current rows to its open shadows (membership, names, close). */
  reconcileShadowWorkspaces: (hostId: string) => void;
  /** PC rail: close a shadow. Its tabs only detach; nothing on the host is closed. */
  closeShadowWorkspace: (id: string) => void;
  /**
   * Rename a workspace. Its name is an address (`#name` scoping), so a name
   * another local workspace has, a pane tag (w1-2), one with zero-width or
   * text-direction characters, an empty one or one over the length cap is
   * refused (utils/addressableNames.ts):
   * the name stays and a toast says why. Returns whether it was renamed.
   */
  renameWorkspace: (id: string, name: string) => boolean;
  updateWorkspaceMetadata: (id: string, metadata: Partial<WorkspaceMetadata>) => void;
  /**
   * Set (or clear) a workspace's process profile. Deliberately does NOT publish
   * a metadata-change event — profile values may be secret-adjacent and must
   * not travel the metadata event/RPC bus. Pass undefined (or an empty profile)
   * to clear. Applies to NEW panes only; existing PTYs are untouched.
   */
  setWorkspaceProfile: (id: string, profile: WorkspaceProfile | undefined) => void;
  /**
   * Set (or clear with undefined) the workspace's visual color tag. Purely a
   * sidebar label — no process, agent or git meaning is attached, so this
   * deliberately publishes no metadata event. Unknown ids are dropped by
   * normalizeWorkspaceColor rather than stored.
   */
  setWorkspaceColor: (id: string, color: WorkspaceColorId | undefined) => void;
  /**
   * Whether the workspace's agents go on by themselves after a restart: the
   * person's choice in its row menu, and nothing else may make it (it can bring
   * Claude Code back in `bypassPermissions`). Off while the app setting is off
   * is no choice of its own, so it forgets the earlier one.
   */
  setWorkspaceResumeAgents: (id: string, on: boolean) => void;
  /**
   * Make the workspace a company, change its seats, or (undefined) dissolve
   * it. A workspace that already is one keeps its company id, so tasks and
   * records that name it still match after the CEO or mission changes.
   */
  setWorkspaceCompany: (id: string, company: Omit<WorkspaceCompany, 'v' | 'id'> | undefined) => void;
  /** Mark a workspace as started by another PC (remote spawn); kept for its life. */
  setWorkspaceRemoteSpawnedBy: (id: string, by: A2aRemoteSpawnedBy) => void;
  /** `pin` is the drop target's pin state; omitted keeps the row's own. */
  reorderWorkspace: (fromIndex: number, toIndex: number, pin?: boolean) => void;
  loadSession: (data: SessionData) => void;
  /**
   * Fix 0 fallback action. Clears every ptyId-keyed piece of renderer state
   * in one atomic immer set: terminal surface ptyId across all workspaces +
   * nested split panes, floatingPanePtyId and terminalBookmarks. Called from AppLayout startup when scrollback
   * restore is off, and from its catch only when no daemon holds sessions
   * (local mode), so Terminal.tsx self-create receives a consistent blank
   * slate and external RPC handlers don't have stale pty-keyed maps lying
   * around. A daemon-mode reconcile failure keeps the bindings unconfirmed
   * instead (#2398): clearing them self-created shells beside live sessions.
   */
  clearAllPtyState: () => void;
  /**
   * Fix 0 round 3 follow-up — surgical clear for a single dead ptyId.
   * useTerminal calls this when `pty.reconnect` returns { success: false }
   * (session died between AppLayout's liveness check and Terminal mount).
   * Clearing the surface ptyId triggers re-mount with externalPtyId='',
   * which falls into Terminal.tsx's self-create path. Without this, the
   * Terminal sits with a stale ptyId forever and reproduces input-mute.
   * Optional recovery metadata is staged on the matched surface first.
   */
  clearSurfacePtyIdByPty: (ptyId: string, recovery?: DeadPaneRecovery) => void;
}

/**
 * #1011 — recursive shape check for a persisted archive tree. Restore feeds it
 * straight to buildPaneFromLayout, so a malformed nested child (hand-edited
 * session.json) must be rejected at hydration, not throw on the restore click.
 */
function isArchivedLayoutNode(node: unknown, depth: number): boolean {
  if (depth > 32 || typeof node !== 'object' || node === null) return false;
  const n = node as { type?: unknown; direction?: unknown; sizes?: unknown; children?: unknown };
  if (n.type === 'leaf') return true;
  return n.type === 'branch'
    && (n.direction === 'horizontal' || n.direction === 'vertical')
    && Array.isArray(n.sizes) && n.sizes.every((s) => typeof s === 'number' && Number.isFinite(s))
    && Array.isArray(n.children) && n.children.length > 0
    && n.children.every((c) => isArchivedLayoutNode(c, depth + 1));
}

/** The copy a shadow's placeholders use, for a host named `name`. */
function shadowCopy(name: string) {
  return {
    browserNotShown: i18nT('pcRail.browserNotShown', { name }),
    openElsewhere: (workspace: string) => i18nT('pcRail.openElsewhere', { workspace }),
    terminal: 'Terminal',
  };
}

const WORKSPACE_RENAME_REFUSAL_KEY: Record<NameRefusal, TranslationKey> = {
  empty: 'workspace.renameRefused.empty',
  'too-long': 'workspace.renameRefused.tooLong',
  'hidden-chars': 'workspace.renameRefused.hiddenChars',
  'pane-tag': 'workspace.renameRefused.paneTag',
  taken: 'workspace.renameRefused.taken',
};

export const createWorkspaceSlice: StateCreator<StoreState, [['zustand/immer', never]], [], WorkspaceSlice> = (set, get) => {
  const initial = createWorkspace('Workspace 1', 1);
  return {
    workspaces: [initial],
    activeWorkspaceId: initial.id,
    archivedWorkspaces: [],
    phoneWorkspaceRequestIds: [],
    nextWorkspaceOrdinal: 2,
    shadowUsedAt: {},
    shadowKnownSessions: {},
    lastVisibleAt: {},
    parkedWorkspaceIds: {},

    unparkWorkspace: (id) => set((state: StoreState) => {
      if (state.parkedWorkspaceIds[id]) delete state.parkedWorkspaceIds[id];
      // It's about to be visible — drop its idle stamp so the clock restarts
      // only once it goes hidden again.
      if (state.lastVisibleAt[id] !== undefined) delete state.lastVisibleAt[id];
    }),

    sweepColdPark: (nowTs, thresholdMs) => set((state: StoreState) => {
      const visible = new Set<string>([state.activeWorkspaceId, ...state.multiviewIds]);
      for (const ws of state.workspaces) {
        const id = ws.id;
        if (visible.has(id)) {
          // Visible now — never parked, no idle clock running.
          if (state.parkedWorkspaceIds[id]) delete state.parkedWorkspaceIds[id];
          if (state.lastVisibleAt[id] !== undefined) delete state.lastVisibleAt[id];
          continue;
        }
        // Already parked. A workspace that holds (or later gains) a browser,
        // editor or diff surface parks too: WorkspaceSlot keeps its pane tree
        // mounted and unmounts only its terminals, so those surfaces keep
        // their live state and a new one mounts while the workspace is parked.
        if (state.parkedWorkspaceIds[id]) continue;
        const since = state.lastVisibleAt[id];
        if (since === undefined) {
          // First time we observe it hidden — start the idle clock. (Covers
          // restored-but-never-viewed workspaces, which have no stamp.)
          state.lastVisibleAt[id] = nowTs;
        } else if (nowTs - since >= thresholdMs) {
          state.parkedWorkspaceIds[id] = true;
        }
      }
    }),

    addWorkspace: (name, profile, requestedId) => set((state: StoreState) => {
      if (requestedId) {
        if (!isPhoneWorkspaceId(requestedId) || state.workspaces.some(w => w.id === requestedId) ||
            state.phoneWorkspaceRequestIds.includes(requestedId) ||
            state.phoneWorkspaceRequestIds.length >= PHONE_WORKSPACE_REQUEST_LIMIT) return;
        // This ledger and the workspace are committed in the same state/session.
        // Closing a workspace never makes its request eligible for creation again.
        state.phoneWorkspaceRequestIds.push(requestedId);
      }
      let wsName = name;
      if (!wsName) {
        const usedNumbers = new Set(
          state.workspaces
            .map((w: Workspace) => {
              const m = w.name.match(/^Workspace (\d+)$/);
              return m ? parseInt(m[1], 10) : null;
            })
            .filter((n): n is number => n !== null),
        );
        let n = 1;
        while (usedNumbers.has(n)) n++;
        wsName = `Workspace ${n}`;
      }
      const wsOrdinal = state.nextWorkspaceOrdinal ?? 1;
      const ws = createWorkspace(wsName, wsOrdinal);
      if (requestedId) ws.id = requestedId;
      // #515: attach the profile BEFORE activation (same set) so pane #1's PTY
      // create sees profile.startupCwd. Editor/save boundary → dropSecretKeys.
      if (profile) {
        const normalized = normalizeWorkspaceProfile(profile, { dropSecretKeys: true });
        if (normalized) ws.profile = normalized;
      }
      state.nextWorkspaceOrdinal = wsOrdinal + 1;
      state.workspaces.push(ws);
      // Glance board: a new workspace holds the top slot for a few minutes.
      if (state.sidebarNewAt) state.sidebarNewAt[ws.id] = Date.now();
      activateLocalWorkspace(state, ws.id);
    }),

    addWorkspaceWithPreset: (presetId, name) => set((state: StoreState) => {
      const preset = getPresetById(presetId);
      if (!preset) return;

      let wsName = name;
      if (!wsName) {
        const usedNumbers = new Set(
          state.workspaces
            .map((w: Workspace) => {
              const m = w.name.match(/^Workspace (\d+)$/);
              return m ? parseInt(m[1], 10) : null;
            })
            .filter((n): n is number => n !== null),
        );
        let n = 1;
        while (usedNumbers.has(n)) n++;
        wsName = `Workspace ${n}`;
      }

      const rootPane = preset.createRootPane();
      const leaves = collectLeafPanes(rootPane);
      const wsOrdinal = state.nextWorkspaceOrdinal ?? 1;
      const ws: Workspace = {
        id: generateId('ws'),
        name: wsName,
        rootPane,
        activePaneId: leaves[0]?.id || rootPane.id,
        wsOrdinal,
        // P2: number the preset's leaves fresh 1..n.
        nextPaneOrdinal: assignPaneOrdinals(rootPane, 1),
      };
      state.nextWorkspaceOrdinal = wsOrdinal + 1;
      state.workspaces.push(ws);
      // Glance board: a new workspace holds the top slot for a few minutes.
      if (state.sidebarNewAt) state.sidebarNewAt[ws.id] = Date.now();
      activateLocalWorkspace(state, ws.id);
    }),

    addCompanyWorkspace: (input) => {
      if (companySeatsError(input.seats, input.ceo, { made: true }) || get().workspaces.some((w: Workspace) => w.id === input.id)) return false;
      set((state: StoreState) => {
        const { root, leaves } = companyPresetTree(input.seats.length);
        // The CEO takes the left pane; the other seats fill the rest in order.
        const order = [input.ceo, ...input.seats.map((_, i) => i).filter((i) => i !== input.ceo)];
        const leafOf = (seat: number) => leaves[order.indexOf(seat)];
        const company = parseWorkspaceCompany({
          v: 1,
          id: generateId('co'),
          coordinatorPaneId: leafOf(input.ceo).id,
          mission: input.mission?.trim(),
          standingOrders: input.standingOrders?.trim(),
        });
        const wsOrdinal = state.nextWorkspaceOrdinal ?? 1;
        const ws: Workspace = {
          id: input.id,
          name: input.name,
          rootPane: root,
          activePaneId: leafOf(input.ceo).id,
          wsOrdinal,
          nextPaneOrdinal: assignPaneOrdinals(root, 1),
          ...(input.cwd ? { profile: { startupCwd: input.cwd } } : {}),
          ...(company ? { company } : {}),
        };
        input.seats.forEach((seat, i) => {
          const owns = seat.owns.trim();
          const cwd = seat.cwd ?? input.cwd;
          state.projectPaneSeed[leafOf(i).id] = {
            label: seat.label,
            ...(seat.command ? { command: seat.command } : {}),
            ...(cwd ? { cwd } : {}),
            ...(seat.command && seat.launchEnv ? { launchEnv: seat.launchEnv } : {}),
            ...(owns ? { role: owns } : {}),
          };
        });
        state.nextWorkspaceOrdinal = wsOrdinal + 1;
        state.workspaces.push(ws);
        if (state.sidebarNewAt) state.sidebarNewAt[ws.id] = Date.now();
        activateLocalWorkspace(state, ws.id);
      });
      return true;
    },

    hireCompanySeat: (workspaceId, seat) => {
      const ws = get().workspaces.find((w: Workspace) => w.id === workspaceId);
      const ceo = ws?.company?.coordinatorPaneId;
      if (!ws || !ceo) return false;
      const leaves = collectLeafPanes(ws.rootPane);
      const staff = leaves.filter((l) => l.id !== ceo);
      const target = staff[staff.length - 1] ?? leaves.find((l) => l.id === ceo);
      if (!target) return false;
      set((state: StoreState) => {
        activateLocalWorkspace(state, workspaceId);
      });
      // Staff stack below one another, right of the CEO, as a preset lays them out.
      const paneId = get().splitPane(target.id, staff.length > 0 ? 'vertical' : 'horizontal', workspaceId);
      if (!paneId) return false;
      // Same tick as the split: the funnel runs after this returns.
      const owns = seat.owns.trim();
      set((state: StoreState) => {
        state.projectPaneSeed[paneId] = {
          label: seat.label,
          command: seat.command,
          ...(seat.cwd ? { cwd: seat.cwd } : {}),
          ...(seat.launchEnv ? { launchEnv: seat.launchEnv } : {}),
          ...(owns ? { role: owns } : {}),
        };
      });
      return paneId;
    },

    // #1011 — Active → Archived → Deleted. Archiving snapshots the
    // configuration, then delegates the teardown to removeWorkspace so every
    // invariant of Close (a2a force-fail, ring/recovery cleanup, multiview
    // pruning, promotion) stays in exactly one place. PTY disposal is the
    // CALLER's job, same as Close — the sidebar path disposes everything the
    // workspace owns (stashed panes included) before calling here.
    archiveWorkspace: (id) => {
      const ws = get().workspaces.find((w: Workspace) => w.id === id);
      // Same protection as removeWorkspace: never archive the last workspace.
      if (!ws || get().workspaces.length <= 1) return;
      // A shadow is another computer's workspace: there is nothing here to archive.
      if (isShadowWorkspaceId(id)) return;
      const color = normalizeWorkspaceColor(ws.color);
      const snapshot: ArchivedWorkspace = {
        id: generateId('arch'),
        name: ws.name,
        ...(color ? { color } : {}),
        ...(ws.profile ? { profile: ws.profile } : {}),
        ...(ws.resumeAgentsOnStart !== undefined ? { resumeAgentsOnStart: ws.resumeAgentsOnStart } : {}),
        tree: extractLayout(ws.rootPane),
        // extractLayout keeps only the shape (it also saves layout templates,
        // which must not carry paths), so each leaf's directory travels here.
        leafCwds: collectLeafPanes(ws.rootPane).map(leafCwd),
        archivedAt: Date.now(),
      };
      get().removeWorkspace(id);
      // Push only when the removal actually happened. Today both guards read
      // the same synchronous store, but a future refusal condition inside
      // removeWorkspace must not produce a live+archived duplicate.
      if (!get().workspaces.some((w: Workspace) => w.id === id)) {
        set((state: StoreState) => {
          state.archivedWorkspaces.push(snapshot);
        });
      }
    },

    // Fresh ids on the way back: the snapshot's LayoutNode carries no pane
    // ids, and the workspace itself mints a new id + a FRESH ordinal, so a
    // restored workspace can never collide with a live auto-name or A2A
    // address. The NAME (what the user actually recognizes) is preserved.
    restoreArchivedWorkspace: (archivedId) => {
      const archived = get().archivedWorkspaces.find((a) => a.id === archivedId);
      if (!archived) return;
      set((state: StoreState) => {
        // Fresh ordinal from the true FREE high-water: the counter, or one
        // past the highest live ordinal when a fixture/backfilled session
        // left the counter sitting at a live workspace's number. A restored
        // w<N> must never collide with a live one.
        const maxLive = state.workspaces.reduce((m, w) => Math.max(m, w.wsOrdinal ?? 0), 0);
        const highWater = Math.max(state.nextWorkspaceOrdinal ?? 1, maxLive + 1);
        const ws = createWorkspace(archived.name, highWater);
        const rootPane = buildPaneFromLayout(archived.tree);
        const leaves = collectLeafPanes(rootPane);
        ws.nextPaneOrdinal = assignPaneOrdinals(rootPane, 1);
        ws.rootPane = rootPane;
        ws.activePaneId = leaves[0]?.id ?? rootPane.id;
        // Reopen each terminal where it was: the restored leaves are empty, and
        // without a seed the funnel opens them in the startup directory (~).
        // Same leaf order as the archive (both walk the tree depth-first).
        leaves.forEach((leaf, i) => {
          const cwd = archived.leafCwds?.[i];
          if (typeof cwd === 'string' && cwd) state.projectPaneSeed[leaf.id] = { cwd };
        });
        const color = normalizeWorkspaceColor(archived.color);
        if (color) ws.color = color;
        // Same sanitize policy every other profile-entry path runs
        // (loadSession normalizes live profiles; duplicateWorkspace
        // dropSecretKeys) — the snapshot is session.json, i.e. hand-editable.
        if (archived.profile) {
          ws.profile = normalizeWorkspaceProfile(archived.profile) ?? undefined;
        }
        if (typeof archived.resumeAgentsOnStart === 'boolean') ws.resumeAgentsOnStart = archived.resumeAgentsOnStart;
        state.nextWorkspaceOrdinal = highWater + 1;
        state.workspaces.push(ws);
        // Glance board: a new workspace holds the top slot for a few minutes.
        if (state.sidebarNewAt) state.sidebarNewAt[ws.id] = Date.now();
        // A restore while a remote mirror is showing must actually land on the
        // restored workspace — activateLocalWorkspace is the single site that
        // guarantees it (see its doc comment).
        activateLocalWorkspace(state, ws.id);
        state.archivedWorkspaces = state.archivedWorkspaces.filter((a) => a.id !== archivedId);
      });
    },

    deleteArchivedWorkspace: (archivedId) => set((state: StoreState) => {
      state.archivedWorkspaces = state.archivedWorkspaces.filter((a) => a.id !== archivedId);
    }),

    duplicateWorkspace: (id) => set((state: StoreState) => {
      // A clone of a shadow would spawn local shells from another computer's layout.
      if (isShadowWorkspaceId(id)) return;
      const idx = state.workspaces.findIndex((w: Workspace) => w.id === id);
      if (idx === -1) return;
      const src = state.workspaces[idx];

      const rootPane = clonePaneTreeFresh(src.rootPane);

      // Preserve the active pane by structural position: clonePaneTreeFresh
      // walks panes in the same order, so the source's active-pane index maps
      // onto the clone's leaves directly.
      const srcLeaves = collectLeafPanes(src.rootPane);
      const newLeaves = collectLeafPanes(rootPane);
      const activeIdx = srcLeaves.findIndex((p) => p.id === src.activePaneId);
      const activePaneId = newLeaves[activeIdx >= 0 ? activeIdx : 0]?.id ?? rootPane.id;

      // Re-normalize the cloned profile through the editor/save policy
      // (dropSecretKeys) so a copy never silently re-persists a secret-named
      // env value the source happened to retain from a pre-policy load.
      const profile = src.profile
        ? normalizeWorkspaceProfile({ ...src.profile, env: src.profile.env ? { ...src.profile.env } : undefined }, { dropSecretKeys: true })
        : undefined;

      const wsOrdinal = state.nextWorkspaceOrdinal ?? 1;
      const ws: Workspace = {
        id: generateId('ws'),
        name: nextCopyName(src.name, state.workspaces.map((w: Workspace) => w.name)),
        rootPane,
        activePaneId,
        wsOrdinal,
        // P2: the clone gets a FRESH 1..n pane sequence (clonePaneTreeFresh
        // intentionally drops source ordinals), so the duplicate's names don't
        // alias the source's.
        nextPaneOrdinal: assignPaneOrdinals(rootPane, 1),
        ...(profile ? { profile } : {}),
        // #3069 — the copy is listed next to its source, under the same group.
        ...(src.groupId ? { groupId: src.groupId } : {}),
        // `color` is deliberately NOT carried over (owner decision, 2026-08-17).
        // The tag exists to tell workspaces apart; handing the copy the same one
        // would make the two rows identical at the exact moment they sit next to
        // each other, which defeats the label. The copy starts untagged and the
        // user assigns it — unlike `profile` above, which is configuration the
        // duplicate genuinely needs in order to behave like its source.
        // Nor is `resumeAgentsOnStart`: each workspace is chosen for itself.
      };
      state.nextWorkspaceOrdinal = wsOrdinal + 1;
      // Insert right after the source for intuitive placement, then activate.
      // A copy is not pinned, so it goes no higher than the top of the rest.
      const pinnedCount = state.workspaces.filter((w: Workspace) => state.sidebarPinnedIds?.includes(w.id)).length;
      state.workspaces.splice(Math.max(idx + 1, pinnedCount), 0, ws);
      // Glance board: a new workspace holds the top slot for a few minutes.
      if (state.sidebarNewAt) state.sidebarNewAt[ws.id] = Date.now();
      activateLocalWorkspace(state, ws.id);
    }),

    // NOTE: PTY cleanup is the caller's responsibility (see Sidebar.handleClose, useKeyboard Ctrl+Shift+W)
    removeWorkspace: (id) => {
      // A8: this workspace hosts the receiver side of any task delegated TO it.
      // It's going away, so fail its in-flight (non-terminal) received tasks —
      // otherwise the sender sees them stuck 'working' forever (silent break).
      // Collect the failed (id, from, to) inside the transaction, then emit the
      // a2a.task pointer AFTER it (review A8 P1) so a CROSS-process sender
      // (LanLink / separate window / durable inbox) also learns, not just
      // same-process queryTasks pollers.
      const failed: { id: string; from: string; to: string }[] = [];
      // R2: decide whether the removal will actually happen ahead of the
      // transaction — the same condition as the in-set() guards (last-workspace
      // protection, nonexistent id).
      // Shadows are another computer's workspaces: they never count as one of
      // the operator's, and closing one is never refused by this guard.
      const removingShadow = isShadowWorkspaceId(id);
      const visibleCount = (ws: readonly Workspace[]): number =>
        ws.filter((w) => !isShadowWorkspaceId(w.id)).length;
      const willRemove =
        (removingShadow || visibleCount(get().workspaces) > 1) && get().workspaces.some((w: Workspace) => w.id === id);
      set((state: StoreState) => {
        if (!removingShadow && visibleCount(state.workspaces) <= 1) return;
        const idx = state.workspaces.findIndex((w: Workspace) => w.id === id);
        if (idx === -1) return;
        const closedAt = new Date().toISOString();
        for (const task of Object.values(state.a2aTasks ?? {})) {
          if (
            task.metadata.to.workspaceId === id &&
            !(TERMINAL_STATES as readonly string[]).includes(task.status.state)
          ) {
            // Intentional teardown FORCE-fail: bypasses validateTransition (which
            // forbids submitted/input-required → failed) because the receiver is
            // gone — any non-terminal received task can no longer make progress.
            task.status = {
              state: 'failed',
              message: {
                kind: 'message',
                messageId: `wsclose-${task.id}`,
                role: 'agent', // synthetic teardown notice (no 'system' role in the A2A schema)
                parts: [
                  { kind: 'text', text: 'Receiver workspace closed before completing this task.' },
                ],
              },
              timestamp: closedAt,
            };
            task.metadata.updatedAt = closedAt;
            failed.push({
              id: task.id,
              from: task.metadata.from.workspaceId,
              to: task.metadata.to.workspaceId,
            });
          }
        }
      // Drop ring state for every leaf pane in the removed workspace. closePane
      // covers the user-driven path; this mirrors the same invariant for
      // workspace-level deletion (Sidebar X, Ctrl+Shift+W, SettingsPanel reset)
      // so stale paneIds can't render a phantom ring after their tree is gone.
      if (state.paneNotificationRing) {
        const removedWs = state.workspaces[idx];
        for (const leaf of getWorkspaceLeafPanes(removedWs)) {
          delete state.paneNotificationRing[leaf.id];
        }
      }
      // J3 F4: 이 ws가 태스크 워크스페이스(paneGroupId=이 ws id)였다면 이탈 뱃지·
      // onExhausted 매핑을 evict(무한 성장 방지). departed는 ws id 키, registry는
      // ptyId 키라 제거 ws의 모든 surface ptyId를 훑는다. workTaskSlice 없이 조립된
      // 최소 목 스토어(단위 테스트)에선 두 맵이 부재하므로 존재 가드.
      if (state.departedPaneGroups) delete state.departedPaneGroups[id];
      if (state.taskPtyRegistry) {
        const removedWs = state.workspaces[idx];
        for (const pid of getWorkspacePtyIds(removedWs)) delete state.taskPtyRegistry[pid];
      }
      // #650 recovery offers rebound to a replacement pty are transient but
      // hydration-sticky. A removed workspace must evict the ones rebound to
      // its ptys, otherwise the normal list poll intentionally keeps them alive
      // forever. (A pending hand-off lives on its surface and goes with it.)
      {
        const removedWs = state.workspaces[idx];
        const allSurfaces = getWorkspaceLeafPanes(removedWs).flatMap((leaf) =>
          leaf.surfaces.map((s) => ({ id: s.id, ptyId: s.ptyId })),
        );
        for (const surface of allSurfaces) {
          if (surface.ptyId && state.deadPaneRecoveryOfferByPtyId?.[surface.ptyId]) {
            delete state.deadPaneRecoveryOfferByPtyId[surface.ptyId];
            delete state.resumeHintByPtyId[surface.ptyId];
            delete state.resumeBindingByPtyId[surface.ptyId];
          }
        }
      }
      // Order matters: capture the group BEFORE pruning so the promotion below
      // can still tell who this workspace's neighbours in the grid were.
      const mvBefore = state.multiviewIds ? [...state.multiviewIds] : [];
      state.workspaces.splice(idx, 1);
      // Drop it from the multiview group too (#751). This does NOT contradict
      // the "multiviewIds is intentionally preserved" note in setActiveWorkspace
      // — that is about switching AWAY from a group, which the user can undo by
      // clicking a member. A removed workspace can never come back.
      pruneMultiviewMembership(state);
      if (state.activeWorkspaceId === id) {
        // Promote a surviving GRID MEMBER when one exists. Promoting by array
        // position alone can land on a workspace outside the group, and the
        // render gate needs the active workspace to be a member — so closing
        // the active tile from the sidebar would take every remaining tile with
        // it. That is the same collapse #752 fixed for the toggle paths; this is
        // the third entry point into it.
        const mvNow = state.multiviewIds ?? [];
        let next: string | undefined;
        if (mvNow.length >= 2) {
          const i = mvBefore.indexOf(id);
          const neighbor = i >= 0 ? (mvBefore[i + 1] ?? mvBefore[i - 1]) : undefined;
          next = neighbor && mvNow.includes(neighbor) ? neighbor : mvNow[0];
        }
        // Promotion is an activation like any other: the helper un-parks the
        // promoted workspace and drops any remote mirror selection, so the user
        // actually lands on it instead of on a mirror that stayed on top.
        // Never promote a shadow: closing a workspace must not land the user
        // on another computer's. The last local one the PC rail remembers
        // wins, then the nearest local one.
        const remembered = state.pcRail?.lastWorkspaceByPc?.local;
        const locals = state.workspaces.filter((w) => !isShadowWorkspaceId(w.id));
        const nearest = locals.length > 0
          ? (locals.find((w) => w.id === remembered)
            ?? state.workspaces.slice(Math.min(idx, state.workspaces.length - 1)).find((w) => !isShadowWorkspaceId(w.id))
            ?? locals[locals.length - 1]).id
          : state.workspaces[Math.min(idx, state.workspaces.length - 1)].id;
        activateLocalWorkspace(state, next && !isShadowWorkspaceId(next) ? next : nearest);
      }
      // D-teardown: removing a workspace (sidebar X, Ctrl+Shift+W, kill-pane)
      // unmounts the marked-region DOM the inspect overlay queries. setActiveWorkspace
      // already tears inspect down on a switch; mirror that here so killing/closing
      // the workspace while inspecting can't leave a stale overlay dangling.
      if (state.inspectModeActive) resetInspectState(state);
      if (removingShadow && state.shadowUsedAt?.[id] !== undefined) delete state.shadowUsedAt[id];
      if (removingShadow && state.shadowKnownSessions?.[id] !== undefined) delete state.shadowKnownSessions[id];
      });
      // Cross-process failure pointer (publishA2aTask), so the teardown is
      // visible beyond same-process queryTasks (review A8 P1). NOTE: this is a
      // SECOND a2a.task emitter — emitA2aTaskEvent is the primary one but not the
      // only one (§6.M PR-C review, Codex). Teardown force-fail carries no
      // verified evidence (the receiver is gone; the daemon-native force-fail
      // synthesizes evidence with items:[] → grade 0), so stamp verifiedItemCount
      // = 0 here to keep the cross-process event consistent with the daemon canon.
      for (const f of failed) publishA2aTask(f.from, f.to, f.id, 'failed', 'updated', undefined, 0);
      // R2: clean up the dead workspace's channel member rows + principals (a
      // cross-cutting teardown at the same spot as the a2a force-fail).
      // Fire-and-forget — cleanup is idempotent, and even if it fails the stale
      // backfill / TTL reaper will converge.
      // Optional call: the minimal test store has no channels slice (in the
      // production store it always exists — same convention as the
      // paneNotificationRing guard).
      // A shadow never had channel members, principals, missions or fan-out
      // state here, and its id must not reach the daemon as a workspace.
      if (willRemove && !removingShadow) {
        // The task supervisor grant naming it ends in main, whatever the channel purge does.
        void (typeof window !== 'undefined' ? window.electronAPI?.fanout?.taskSupervisorWorkspaceClosed?.(id) : undefined)?.catch(() => undefined);
        void get().purgeMembershipDaemon?.({ workspaceId: id });
        void get().principalMarkStaleWorkspaceDaemon?.(id);
        // Missions are bound to the lifetime of their fan-out workspace: when
        // the workspace goes, the mission closes, which archives its mission
        // channel into the collapsed group. The CHANNEL SURVIVES — closing a
        // mission never deletes its record. Optional call (the minimal test
        // store has no workTask slice) and fire-and-forget: the sidebar's
        // visibility rule reads workspace existence directly, so it is already
        // correct whether or not this RPC lands.
        void get().closeMissionForRemovedWorkspace?.(id);
        // #1481 — sidebar display state keyed by this workspace goes with it.
        get().pruneFanoutFor?.(id);
        const foldKeys = Object.keys(get().sidebarTaskGroupExpanded ?? {});
        if (foldKeys.some((k) => k === id || k.endsWith(`:${id}`) || k.includes(`:${id}:`))) {
          set((s: StoreState) => { dropOwnerFoldKeys(s.sidebarTaskGroupExpanded, id); });
        }
        // Glance board: a removed workspace keeps no pin, bookmark or
        // new-workspace hold.
        if (get().sidebarPinnedIds?.includes(id) || get().sidebarBookmarkedIds?.includes(id)
          || get().sidebarNewAt?.[id] !== undefined) {
          set((s: StoreState) => {
            s.sidebarPinnedIds = s.sidebarPinnedIds.filter((p) => p !== id);
            s.sidebarBookmarkedIds = (s.sidebarBookmarkedIds ?? []).filter((b) => b !== id);
            delete s.sidebarNewAt[id];
          });
        }
        // NOTE: deliberately NOT `clearMissionsFor(id)`. That bucket is keyed by
        // the fan-out PARENT, and its tasks' child workspaces routinely outlive
        // the parent — wiping it would hide live missions from the sidebar AND
        // leave `closeMissionForRemovedWorkspace` unable to find those tasks when
        // the children are deleted later. The orphan bucket is harmless: it is
        // capped per workspace, `selectLiveMissions` filters rows by child
        // workspace existence, and the poll only revisits a closed owner while the
        // fan-out audit log still names it (#1481 — so its orphaned tasks can be
        // told apart from detached ones and closed), so it stays bounded.
      }
    },

    openShadowWorkspace: (hostId, remoteWorkspaceId) => {
      const st = get();
      const host = st.pcRailHosts?.find((h) => h.id === hostId);
      const row = st.pcRailFeeds?.[hostId]?.workspaces.find((w) => w.id === remoteWorkspaceId);
      if (!host || !row) return null;
      // The local workspace to come back to when the shadow closes.
      if (st.activeWorkspaceId && !isShadowWorkspaceId(st.activeWorkspaceId)) st.rememberPcWorkspace?.(LOCAL_PC_ID, st.activeWorkspaceId);
      const open = st.workspaces.find((w) => {
        const b = shadowBinding(w);
        return !!b && b.hostId === hostId && b.remoteId === remoteWorkspaceId;
      });
      if (open) {
        st.setActiveWorkspace(open.id);
        return open.id;
      }
      const ws = buildShadowWorkspace(hostId, row, shadowCopy(host.label || hostId), (sessionId) => {
        const hit = findRemoteSurface(st, hostId, sessionId);
        return hit ? (st.workspaces.find((w) => w.id === hit.workspaceId)?.name ?? hit.workspaceId) : null;
      });
      if (!ws) return null;
      set((state: StoreState) => {
        if (state.workspaces.some((w) => w.id === ws.id)) return;
        state.workspaces.push(ws);
        if (state.shadowKnownSessions) state.shadowKnownSessions[ws.id] = row.panes.map((p) => p.sessionId);
      });
      get().setActiveWorkspace(ws.id);
      const after = get();
      const shadowIds = after.workspaces.filter((w) => isShadowWorkspaceId(w.id)).map((w) => w.id);
      for (const id of shadowsToEvict(shadowIds, after.activeWorkspaceId, after.shadowUsedAt ?? {})) {
        get().closeShadowWorkspace(id);
      }
      return ws.id;
    },

    reconcileShadowWorkspaces: (hostId) => {
      const st = get();
      const rows = st.pcRailFeeds?.[hostId]?.workspaces;
      // No feed yet (or the host was unpaired): nothing to reconcile against
      // until the roster drops it, and a missing feed never closes anything.
      if (!rows) return;
      const toClose: string[] = [];
      const updates: { id: string; rootPane: Pane; activePaneId: string; name: string }[] = [];
      const known: Record<string, string[]> = {};
      const copy = shadowCopy(st.pcRailHosts?.find((h) => h.id === hostId)?.label || hostId);
      // Sessions a shadow of this pass is about to show: the duplicate-attach
      // guard must see them before the store does.
      const claimed = new Map<string, string>();
      for (const ws of st.workspaces) {
        const b = shadowBinding(ws);
        if (!b || b.hostId !== hostId) continue;
        const row = rows.find((r) => r.id === b.remoteId) ?? null;
        const elsewhere = (sessionId: string): string | null => {
          const mine = claimed.get(sessionId);
          if (mine !== undefined) return mine;
          const hit = findRemoteSurface(st, hostId, sessionId);
          if (hit) return st.workspaces.find((w) => w.id === hit.workspaceId)?.name ?? hit.workspaceId;
          claimed.set(sessionId, ws.name);
          return null;
        };
        const result = reconcileShadowWorkspace(ws, hostId, row, new Set(st.shadowKnownSessions?.[ws.id] ?? []), elsewhere, copy);
        if (result.kind === 'close') toClose.push(ws.id);
        else if (result.kind === 'update') updates.push({ id: ws.id, rootPane: result.rootPane, activePaneId: result.activePaneId, name: result.name });
        // Every session the row lists is now shown, closed here, or just added.
        const listed = row ? row.panes.map((p) => p.sessionId) : [];
        const prev = st.shadowKnownSessions?.[ws.id] ?? [];
        if (result.kind !== 'close' && (listed.length !== prev.length || listed.some((id, i) => id !== prev[i]))) known[ws.id] = listed;
      }
      if (updates.length > 0 || Object.keys(known).length > 0) {
        set((state: StoreState) => {
          if (state.shadowKnownSessions) Object.assign(state.shadowKnownSessions, known);
          for (const u of updates) {
            const ws = state.workspaces.find((w) => w.id === u.id);
            if (!ws) continue;
            if (ws.rootPane !== u.rootPane) ws.rootPane = u.rootPane;
            ws.activePaneId = u.activePaneId;
            if (ws.name !== u.name) ws.name = u.name;
          }
        });
      }
      for (const id of toClose) get().closeShadowWorkspace(id);
    },

    closeShadowWorkspace: (id) => {
      if (!isShadowWorkspaceId(id)) return;
      // Non-owned tabs only detach (their components unmount); removeWorkspace
      // never issues REMOTE_SESSION_CLOSE, and no caller here disposes anything.
      get().removeWorkspace(id);
    },

    setActiveWorkspace: (id) => set((state: StoreState) => {
      if (!state.workspaces.some((w: Workspace) => w.id === id)) return;
      // Cold-park (TASK-9): the outgoing workspace is about to go hidden — start
      // its idle clock. The incoming one is un-parked synchronously in this same
      // mutation so WorkspaceViewport renders PaneContainer (not the placeholder)
      // on the very next frame. The outgoing stamp is skipped if it stays visible
      // as a multiview member.
      if (state.parkedWorkspaceIds && state.lastVisibleAt) {
        const prev = state.activeWorkspaceId;
        if (prev && prev !== id && !(state.multiviewIds ?? []).includes(prev)) {
          state.lastVisibleAt[prev] = Date.now();
        }
        if (state.parkedWorkspaceIds[id]) delete state.parkedWorkspaceIds[id];
        if (state.lastVisibleAt[id] !== undefined) delete state.lastVisibleAt[id];
      }
      activateLocalWorkspace(state, id);
      if (isShadowWorkspaceId(id)) {
        if (state.shadowUsedAt) state.shadowUsedAt[id] = Date.now();
      } else if (state.pcRail && state.pcRail.activePcId !== LOCAL_PC_ID) {
        // PC rail: choosing one of this computer's workspaces (Ctrl+N, the
        // palette, a notification, an agent) selects this computer too, so
        // the centre shows it instead of keeping it active behind another's.
        state.pcRail.activePcId = LOCAL_PC_ID;
      }
      // D-teardown: a workspace switch invalidates any marked-region queries
      // the inspect overlay is holding, so exit inspect explicitly rather than
      // letting it dangle against a now-unmounted DOM (inspect is preserved as
      // a stale no-target mode otherwise). Inlined into this draft via the
      // shared reset helper so the switch stays a single atomic mutation.
      if (state.inspectModeActive) resetInspectState(state);
      // Auto-mark this workspace's notifications as read on activation.
      // Without this the unread badge keeps climbing whenever the user
      // switches around without clicking into a specific terminal (the
      // per-Pane click handler is the only other read trigger).
      // Guarded for unit tests that exercise workspaceSlice without the
      // notification slice mounted.
      if (Array.isArray(state.notifications)) {
        for (const n of state.notifications) {
          if (n.workspaceId === id && !n.read) {
            n.read = true;
            // Keep the O(S) unread index in sync — bypassing it here left ghost
            // unread badges after visiting a workspace (Sprint-1 selector).
            // Guarded for tests that mount workspaceSlice without the index.
            if (n.surfaceId && state.unreadBySurfaceId) {
              decUnread(state.unreadBySurfaceId, n.surfaceId);
            }
          }
        }
      }
      // Same lifecycle clear for the visual ring — once a workspace is
      // activated and its notifications auto-mark as read, the per-pane
      // ring state must also collapse, otherwise rings stay 'glow'
      // forever on the newly visible workspace. paneSlice is also
      // guarded for tests that mount workspaceSlice in isolation.
      if (state.paneNotificationRing) {
        const activatedWs = state.workspaces.find((w: Workspace) => w.id === id);
        if (activatedWs) {
          for (const pid of collectLeafIds(activatedWs.rootPane)) {
            delete state.paneNotificationRing[pid];
          }
        }
      }
      // multiviewIds is intentionally preserved here. AppLayout renders the
      // grid only when activeWorkspaceId is part of multiviewIds, so switching
      // to a non-multiview workspace shows its single view while the saved
      // group survives — clicking any member restores the grid. A member of
      // another group swaps that group in (activateLocalWorkspace). Explicit
      // disband still works via the ✕ button or Ctrl+Shift+G (clearMultiview).
    }),

    renameWorkspace: (id, name) => {
      const { workspaces } = get();
      if (!workspaces.some((w) => w.id === id)) return false;
      const refusal = workspaceNameRefusal(workspaces, id, name);
      if (refusal) {
        get().pushToast({ level: 'warn', message: i18nT(WORKSPACE_RENAME_REFUSAL_KEY[refusal], { max: ADDRESSABLE_NAME_MAX }) });
        return false;
      }
      set((state: StoreState) => {
        const ws = state.workspaces.find((w: Workspace) => w.id === id);
        if (ws) ws.name = name;
      });
      return true;
    },

    updateWorkspaceMetadata: (id, metadata) => {
      let publishPayload: { wsId: string; full: WorkspaceMetadata; patch: Partial<WorkspaceMetadata> } | null = null;
      set((state: StoreState) => {
        const ws = state.workspaces.find((w: Workspace) => w.id === id);
        if (!ws) return;
        if (!ws.metadata) ws.metadata = {};
        Object.assign(ws.metadata, metadata);
        publishPayload = { wsId: ws.id, full: { ...ws.metadata }, patch: metadata };
      });
      if (publishPayload) {
        const p = publishPayload as { wsId: string; full: WorkspaceMetadata; patch: Partial<WorkspaceMetadata> };
        publishWorkspaceMetadataChanged(p.wsId, p.full, p.patch);
      }
    },

    setWorkspaceProfile: (id, profile) => set((state: StoreState) => {
      const ws = state.workspaces.find((w: Workspace) => w.id === id);
      if (!ws) return;
      // This is the editor/save boundary, so enforce the secret-name policy
      // (dropSecretKeys) in addition to dropping invalid/reserved entries. Load
      // is intentionally NOT dropSecretKeys (non-destructive — see loadSession).
      const normalized = normalizeWorkspaceProfile(profile, { dropSecretKeys: true });
      if (normalized) {
        ws.profile = normalized;
      } else {
        delete ws.profile;
      }
    }),

    setWorkspaceColor: (id, color) => set((state: StoreState) => {
      const ws = state.workspaces.find((w: Workspace) => w.id === id);
      if (!ws) return;
      const normalized = normalizeWorkspaceColor(color);
      if (normalized) {
        ws.color = normalized;
      } else {
        delete ws.color;
      }
    }),

    setWorkspaceResumeAgents: (id, on) => set((state: StoreState) => {
      const ws = state.workspaces.find((w: Workspace) => w.id === id);
      if (!ws || isShadowWorkspaceId(id)) return;
      if (on || state.claudeResumeOnStart) ws.resumeAgentsOnStart = on;
      else delete ws.resumeAgentsOnStart;
    }),

    setWorkspaceCompany: (id, company) => set((state: StoreState) => {
      const ws = state.workspaces.find((w: Workspace) => w.id === id);
      if (!ws) return;
      if (!company) {
        delete ws.company;
        // The board goes with the company; a pane holding nothing else keeps
        // it, and it says the workspace is no longer a company.
        for (const leaf of getWorkspaceLeafPanes(ws)) {
          if (leaf.surfaces.every((s) => s.surfaceType === 'board')) continue;
          leaf.surfaces = leaf.surfaces.filter((s) => s.surfaceType !== 'board');
          if (!leaf.surfaces.some((s) => s.id === leaf.activeSurfaceId)) leaf.activeSurfaceId = leaf.surfaces[0].id;
        }
        return;
      }
      const record = parseWorkspaceCompany({
        v: 1,
        id: ws.company?.id ?? generateId('co'),
        coordinatorPaneId: company.coordinatorPaneId,
        mission: company.mission?.trim(),
        standingOrders: company.standingOrders?.trim(),
      });
      if (record) ws.company = record;
    }),

    setWorkspaceRemoteSpawnedBy: (id, by) => set((state: StoreState) => {
      const ws = state.workspaces.find((w: Workspace) => w.id === id) as RemoteSpawnedWorkspace | undefined;
      if (ws) ws.remoteSpawnedBy = { ...by };
    }),

    reorderWorkspace: (fromIndex, toIndex, pin) => set((state: StoreState) => {
      // The pinned group stays a prefix of the stored order; a drop beside a
      // pinned row pins, beside an unpinned one unpins (sidebarLayout.movePinned).
      const r = movePinned(state.workspaces, state.sidebarPinnedIds ?? [], fromIndex, toIndex, pin);
      if (!r) return;
      state.workspaces = r.items;
      if (state.sidebarPinnedIds) state.sidebarPinnedIds = r.pinnedIds;
      // The rail has no nesting, so a drop there can try to pin a task.
      unpinNestedTasks(state);
    }),

    loadSession: (data: SessionData) => set((state: StoreState) => {
      // PC rail: a shadow is a projection of another computer and is never
      // restored, even from a hand-edited session file.
      if (Array.isArray(data.workspaces) && data.workspaces.some((w) => isShadowWorkspaceId(w?.id))) {
        const workspaces = data.workspaces.filter((w) => !isShadowWorkspaceId(w?.id));
        data = {
          ...data,
          workspaces,
          activeWorkspaceId: isShadowWorkspaceId(data.activeWorkspaceId) ? (workspaces[0]?.id ?? '') : data.activeWorkspaceId,
        };
      }
      state.phoneWorkspaceRequestIds = [...new Set([
        ...state.phoneWorkspaceRequestIds,
        ...(Array.isArray(data.phoneWorkspaceRequestIds) ? data.phoneWorkspaceRequestIds.filter(isPhoneWorkspaceId) : []),
        ...(Array.isArray(data.workspaces) ? data.workspaces.map(w => w.id).filter(isPhoneWorkspaceId) : []),
      ])].slice(0, PHONE_WORKSPACE_REQUEST_LIMIT);
      // PC rail: optional `pcRail` field, parsed (and shadow ids refused) by the
      // shared parser. Ahead of the empty-workspace return below.
      if (data.pcRail !== undefined) restorePcRail(state, data.pcRail);
      // Site guides are restored ahead of the empty-workspace return below:
      // that return would otherwise skip the saved marker while the session
      // still counts as loaded, and the Chrome auto-enable would override a
      // user who turned guides off.
      // Default OFF; only an explicit persisted true opts in.
      if (typeof data.siteGuidesEnabled === 'boolean') {
        state.siteGuidesEnabled = data.siteGuidesEnabled;
      }
      if (typeof data.siteGuidesAutoEnabled === 'boolean') {
        state.siteGuidesAutoEnabled = data.siteGuidesAutoEnabled;
      }
      // The saved values just replaced the store's. If the backend boot read
      // already landed, run the Chrome auto-enable now; otherwise
      // hydrateBrowserBackend runs it when it arrives.
      state.sessionSettingsLoaded = true;
      if (state.browserBackendHydrated) Object.assign(state, siteGuidesAutoEnablePatch(state));

      // Secret guard, ahead of the empty-workspace return below. Strict
      // boolean: an absent or malformed value keeps the guard on.
      if (typeof data.prStatusEnabled === 'boolean') {
        state.prStatusEnabled = data.prStatusEnabled;
        window.electronAPI.settings.setPrStatusEnabled?.(data.prStatusEnabled);
      }
      if (typeof data.prFixCycleCap === 'number') {
        state.prFixCycleCap = clampPrFixCycleCap(data.prFixCycleCap);
        window.electronAPI.settings.setPrFixCycleCap?.(state.prFixCycleCap);
      }
      if (typeof data.reviewNudgeHoldMinutes === 'number') {
        state.reviewNudgeHoldMinutes = clampReviewNudgeHoldMinutes(data.reviewNudgeHoldMinutes);
        window.electronAPI.settings.setReviewNudgeHoldMinutes?.(state.reviewNudgeHoldMinutes);
      }
      if (typeof data.spellcheckEnabled === 'boolean') {
        state.spellcheckEnabled = data.spellcheckEnabled;
        window.electronAPI.settings.setSpellcheckEnabled?.(data.spellcheckEnabled);
      }
      if (typeof data.secretGuardEnabled === 'boolean') {
        state.secretGuardEnabled = data.secretGuardEnabled;
        window.electronAPI.settings.setSecretGuardEnabled?.(data.secretGuardEnabled);
      }
      // Sibling collision watch: absent or malformed keeps the defaults (on, 2 min).
      if (typeof data.siblingCollisionWatch === 'boolean') state.siblingCollisionWatch = data.siblingCollisionWatch;
      if (typeof data.siblingCollisionIntervalMin === 'number'
        && (SIBLING_COLLISION_INTERVAL_CHOICES_MIN as readonly number[]).includes(data.siblingCollisionIntervalMin)) {
        state.siblingCollisionIntervalMin = data.siblingCollisionIntervalMin;
      }

      // Keep the computer awake: an unknown value keeps the default. Main
      // hears of it from utils/sleepPreventionBridge.ts.
      if (isSleepPreventionMode(data.sleepPreventionMode)) {
        state.sleepPreventionMode = data.sleepPreventionMode;
      }

      // Window glass, ahead of the empty-workspace return below. On Windows
      // main built the window from the saved level (session.json) and the
      // glass sync sends the store's level once the session is loaded, so a
      // skipped restore would turn a saved Off back into the default Soft.
      if (data.windowGlass !== undefined) {
        state.windowGlass = resolveWindowGlass(data.windowGlass);
        document.documentElement.setAttribute('data-glass-level', state.windowGlass);
      }

      // Windows taskbar overlay, ahead of the empty-workspace return below:
      // sessionSettingsLoaded is already true, so a skipped restore would let
      // the StatusBar send the default "on" for someone who turned it off.
      if (typeof data.taskbarBadgeEnabled === 'boolean') state.taskbarBadgeEnabled = data.taskbarBadgeEnabled;
      // Open the Inbox on launch, ahead of the empty-workspace return: the
      // launch check reads it right after this restore.
      if (typeof data.inboxOnLaunch === 'boolean') state.inboxOnLaunch = data.inboxOnLaunch;

      // Prompt-cache lifetimes, ahead of the empty-workspace return: a skipped
      // restore would let the next save write the defaults over them.
      if (data.promptCacheTtlMinutes && typeof data.promptCacheTtlMinutes === 'object') {
        const ttl: PromptCacheTtlMinutes = {};
        for (const [slug, minutes] of Object.entries(data.promptCacheTtlMinutes)) {
          if (typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= 0 && minutes <= PROMPT_CACHE_TTL_MAX_MINUTES) {
            ttl[slug as keyof PromptCacheTtlMinutes] = minutes;
          }
        }
        state.promptCacheTtlMinutes = ttl;
      }

      // Link warnings, ahead of the empty-workspace return for the same reason.
      // Default ON; only an explicit persisted false opts out.
      if (typeof data.linkWarningEnabled === 'boolean') state.linkWarningEnabled = data.linkWarningEnabled;
      if (typeof data.remoteLinkWarningEnabled === 'boolean') state.remoteLinkWarningEnabled = data.remoteLinkWarningEnabled;

      // How a finished pane blinks, ahead of the empty-workspace return for the same reason.
      state.finishedPaneMode = resolveFinishedPane(data.finishedPaneMode);

      if (!data.workspaces || data.workspaces.length === 0) return;

      // Cold-park is renderer-only and non-persisted. loadSession replaces the
      // whole workspace list, so any parked/idle-clock entry keyed to an id no
      // longer in the new list would linger forever (the sweep only iterates
      // current workspaces). Reset both maps — the sweep re-derives park state
      // for the restored workspaces from scratch.
      state.parkedWorkspaceIds = {};
      state.lastVisibleAt = {};

      // Security + correctness: sanitize surfaces.
      //
      // HISTORICAL CONTEXT (Pre-Fix-0):
      //   This slice force-cleared every surface.ptyId = '' on load
      //   to dodge a Pane→Terminal propagation race: AppLayout
      //   reconcile would fallback-create a new PTY, call
      //   updateSurfacePtyId(newId), but the store update did not
      //   reach Terminal before the user's first keystroke. That
      //   keystroke went to the old ptyId, which the daemon no
      //   longer had a SessionPipe for, and `pty.write` dropped it
      //   silently ("PTY_WRITE drop reason=no-live-session-pipe").
      //   Terminal looked alive (PTY init output flowed in) but was
      //   input-dead. The wipe pushed every surface into the
      //   well-tested Terminal.tsx self-create path, at the cost of
      //   silently breaking scrollback restore for v2.8.x-v2.9.0.
      //
      // FIX 0 CONTRACT (current):
      //   Saved ptyIds are preserved here. AppLayout owns the
      //   reconcile cycle: it gates PaneContainer mount on a
      //   generation-tokened, AbortController-cancellable reconcile
      //   pass that either matches each saved ptyId to a live
      //   daemon session (reconnect, scrollback preserved) or
      //   clears the ptyId (Terminal self-create on mount). By the
      //   time Terminal mounts, ptyId is final. The
      //   store→Pane→Terminal race is impossible because mount
      //   happens AFTER the gate resolves.
      //
      //   AppLayout's reconcile no longer fallback-creates
      //   replacement PTYs (the original race source). It only
      //   reconnects-or-clears. Fresh PTY creation is owned
      //   entirely by Terminal.tsx — the well-tested path stays
      //   well-tested.
      //
      //   On a reconcile failure (abort, timeout, RPC reject) with a
      //   daemon, AppLayout's catch KEEPS every saved ptyId and marks
      //   it unconfirmed (#2398): a timeout says nothing about whether
      //   a session is alive, and wiping them self-created duplicate
      //   shells beside sessions the daemon still ran. A late
      //   reconcile and each Terminal's own reattach then confirm or
      //   clear them on an authoritative answer. Only with no daemon
      //   (local mode, where no pty outlives the app) does the catch
      //   call store.clearAllPtyState(), the explicit, logged,
      //   generation-guarded form of the historical wipe.
      //
      //   Side state (floatingPanePtyId, terminalBookmarks) is also
      //   cleared by
      //   clearAllPtyState — see workspaceSlice.clearAllPtyState
      //   below for the cross-slice fan-out.
      //
      //   External RPC handlers (useRpcBridge)
      //   guard on uiSlice.paneGate === 'ready' to prevent
      //   stale-ptyId writes during the pending window.
      //
      // Browser URL scheme sanitization stays here — it is an
      // orthogonal security boundary unrelated to ptyId lifecycle.
      const BLOCKED_URL_SCHEMES = ['javascript:', 'data:', 'vbscript:', 'file:'];
      const sanitizePanes = (pane: Pane) => {
        if (pane.type === 'leaf') {
          // 2026-07-20 워크스페이스 헤더 승격으로 페인 surface 폐지, 구 세션 정리:
          // git·review는 이제 페인 탭이 아니라 워크스페이스 헤더 탭+중앙 표면으로
          // 산다(surfaceType 유니온은 하위호환 위해 유지). 이미 저장된 세션에 남은
          // git/review surface를 여기서 걸러낸다 — 안 그러면 폐지된 렌더 분기가 없어
          // 빈 탭으로 남는다. activeSurfaceId가 걸러진 surface를 가리키면 재조정한다.
          const before = pane.surfaces;
          const filtered = before.filter(
            (s) => s.surfaceType !== 'git' && s.surfaceType !== 'review',
          );
          if (filtered.length !== before.length) {
            pane.surfaces = filtered;
            if (!filtered.some((s) => s.id === pane.activeSurfaceId)) {
              pane.activeSurfaceId = filtered[0]?.id ?? '';
            }
          }
          for (const s of pane.surfaces) {
            // Strip dangerous browserUrl schemes that could execute code on load
            if (s.browserUrl) {
              const normalized = s.browserUrl.trim().toLowerCase();
              if (BLOCKED_URL_SCHEMES.some((scheme) => normalized.startsWith(scheme))) {
                s.browserUrl = 'about:blank';
              }
            }
            // #2398 — a staged dead-pane recovery is replayed into pty.create,
            // so it gets the same validation as a fresh daemon tombstone.
            if (s.pendingRecovery !== undefined) {
              const recovery = normalizeDeadPaneRecovery(s.pendingRecovery);
              if (recovery) s.pendingRecovery = recovery;
              else delete s.pendingRecovery;
            }
            // A handoff record read from disk: times that are numbers, a hex
            // commit, or no record at all.
            if (s.handoff !== undefined) {
              const h = s.handoff as Partial<SurfaceHandoff> | null;
              if (!h || !Number.isFinite(h.at) || !Number.isFinite(h.resetsAt)) delete s.handoff;
              else s.handoff = {
                at: h.at as number,
                resetsAt: h.resetsAt as number,
                ...(typeof h.head === 'string' && /^[0-9a-f]{7,64}$/i.test(h.head) ? { head: h.head } : {}),
                ...(typeof h.noteHead === 'string' && h.noteHead ? { noteHead: h.noteHead.slice(0, 200) } : {}),
              };
            }
          }
        } else {
          for (const child of pane.children) sanitizePanes(child);
        }
      };
      for (const ws of data.workspaces) sanitizePanes(ws.rootPane);

      // ── Stashed panes (#977) ─────────────────────────────────────────────
      // session.json is user-editable and can come from a newer build, so the
      // array is validated entry by entry rather than trusted. A malformed
      // entry is DROPPED with a warning instead of failing the load: the whole
      // point of the feature is that a stashed pane is recoverable, and losing
      // the entire session over one bad row would be the opposite.
      for (const ws of data.workspaces) {
        const raw = (ws as { stashedPanes?: unknown }).stashedPanes;
        if (raw === undefined) continue;
        if (!Array.isArray(raw)) {
          console.warn(`[wmux:stash] dropping stashedPanes on ws=${ws.id}: not an array`);
          delete ws.stashedPanes;
          continue;
        }
        // Duplicate/collision guards (review). session.json is hand-editable:
        // a stashed id that ALSO lives in the visible tree would be reconciled
        // and rendered twice, and a duplicated ordinal makes two panes share an
        // auto-name — which is the A2A address. Duplicate ids are dropped (the
        // stash copy loses; the visible one is the one on screen), colliding
        // ordinals are reassigned past the workspace's high-water mark.
        const visibleLeaves = getLeafPanes(ws.rootPane);
        const visibleIds = new Set(visibleLeaves.map((l) => l.id));
        const seenStashIds = new Set<string>();
        const usedOrdinals = new Set<number>();
        let ordinalHigh = 0;
        for (const l of visibleLeaves) {
          if (typeof l.ordinal === 'number') {
            usedOrdinals.add(l.ordinal);
            if (l.ordinal > ordinalHigh) ordinalHigh = l.ordinal;
          }
        }
        const kept: StashedPane[] = [];
        for (const entry of raw as unknown[]) {
          const candidate = entry as Partial<StashedPane> | null;
          const pane = candidate?.pane as PaneLeaf | undefined;
          if (!pane || pane.type !== 'leaf' || typeof pane.id !== 'string' || !Array.isArray(pane.surfaces)) {
            console.warn(`[wmux:stash] dropping malformed stash entry on ws=${ws.id}`);
            continue;
          }
          if (pane.surfaces.length === 0) {
            // canStashPaneSurfaces refuses an empty pane at stash time for the
            // same reason this boundary must: the roster builds its row from a
            // surface, so an empty stashed pane is an unreachable ghost holding
            // an ordinal and a slot against the pane cap.
            console.warn(`[wmux:stash] dropping empty stash entry on ws=${ws.id} pane=${pane.id}`);
            continue;
          }
          if (visibleIds.has(pane.id) || seenStashIds.has(pane.id)) {
            console.warn(`[wmux:stash] dropping duplicate stash entry on ws=${ws.id} pane=${pane.id}`);
            continue;
          }
          seenStashIds.add(pane.id);
          if (typeof pane.ordinal === 'number' && usedOrdinals.has(pane.ordinal)) {
            const next = ordinalHigh + 1;
            console.warn(`[wmux:stash] reassigning colliding ordinal on ws=${ws.id} pane=${pane.id}: ${pane.ordinal} -> ${next}`);
            pane.ordinal = next;
          }
          if (typeof pane.ordinal === 'number') {
            usedOrdinals.add(pane.ordinal);
            if (pane.ordinal > ordinalHigh) ordinalHigh = pane.ordinal;
          }
          // The same pass the visible tree gets — a blocked browser URL scheme
          // or a retired git/review surface must not survive in the stash just
          // because it was off-screen when the rule landed.
          sanitizePanes(pane);
          // The origin is a HINT, not the pane. A malformed one costs the user
          // a placement ("next to the active pane" instead of "next to its
          // former neighbour"); dropping the whole entry over it would cost
          // them a running session. So it is validated separately and only it
          // is discarded.
          const origin = normalizeStashOrigin(candidate?.origin, ws.id, pane.id);
          kept.push({
            pane,
            ...(origin ? { origin } : {}),
            stashedAt: typeof candidate?.stashedAt === 'number' ? candidate.stashedAt : Date.now(),
          });
        }
        if (kept.length > 0) ws.stashedPanes = kept;
        else delete ws.stashedPanes;
      }

      // Sanitize each workspace profile from the (untrusted) saved session:
      // drop invalid env keys/values, reserved WMUX_* keys, and collapse an
      // empty profile so it doesn't linger as `{ env: {} }`. Deliberately NOT
      // dropSecretKeys — load is non-destructive, so a secret-named key saved
      // before the policy keeps working until the user re-saves the profile
      // (the editor flags it and drops it on save). Dropping here would
      // silently delete working config without un-storing the plaintext value.
      for (const ws of data.workspaces) {
        if (ws.profile === undefined) continue;
        const normalized = normalizeWorkspaceProfile(ws.profile);
        if (normalized) ws.profile = normalized;
        else delete ws.profile;
      }

      // #1135: listening ports are a LIVE fact about running processes, never
      // a saved one. A session written while a dev server was up otherwise
      // restores its chip verbatim, and the daemon's PortWatcher never
      // contradicts it — its very first observation of an empty port set for a
      // session is deliberately a no-op ("nothing to clear"), so a stale chip
      // survived full app restarts. Drop it on load; the surfacePorts map that
      // feeds the union starts empty anyway.
      for (const ws of data.workspaces) {
        if (ws.metadata?.listeningPorts !== undefined) delete ws.metadata.listeningPorts;
        // The PR status and git sync are live readings too: restored as
        // saved, an old PR's failing run would light the Git rail dot after a
        // restart, and a pane that never reports again would keep it forever.
        // main pushes fresh ones as the panes report.
        if (ws.metadata?.pr !== undefined) delete ws.metadata.pr;
        if (ws.metadata?.gitSync !== undefined) delete ws.metadata.gitSync;
        // The old company mode stamped these; a company is its own record,
        // so a saved 'ceo' or 'lead' never comes back as one.
        const legacy = ws as Workspace & { companyRole?: unknown; companyDeptName?: unknown };
        delete legacy.companyRole;
        delete legacy.companyDeptName;
        const company = parseWorkspaceCompany(ws.company);
        if (company) ws.company = company;
        else delete ws.company;
      }

      state.workspaces = data.workspaces;
      // #1011 — archived snapshots hydrate shape-guarded: a hand-edited or
      // downgrade-round-tripped session file must not crash the load. Entries
      // without a usable id/tree are dropped, not guessed at.
      state.archivedWorkspaces = Array.isArray(data.archivedWorkspaces)
        ? data.archivedWorkspaces.filter(
            (a): a is ArchivedWorkspace =>
              !!a && typeof a.id === 'string' && typeof a.name === 'string'
              && typeof a.archivedAt === 'number'
              && isArchivedLayoutNode(a.tree, 0),
          )
        : [];
      // The previous session's grid cannot describe this one's workspaces; its
      // saved groups can, shape-checked against them. Activation then puts the
      // active workspace's group back on screen.
      state.multiviewIds = [];
      state.multiviewSavedGroups = parseMultiviewGroups(data.multiviewGroups, new Set(state.workspaces.map((w) => w.id)));
      activateLocalWorkspace(state, data.activeWorkspaceId);
      state.sidebarVisible = data.sidebarVisible;

      // ── P2 hydration backfill (checklist F) ──────────────────────────────
      // Pre-P2 sessions (and any drift) lack ordinals. Assign them here,
      // atomically within this same `set`, so the first split/duplicate after
      // load observes correct high-water counters and pane names stay stable.
      //
      // Pane ordinals: backfill a tree missing any leaf ordinal via DFS;
      // otherwise recompute the per-ws high-water from live leaves so a saved
      // nextPaneOrdinal can never sit below the actual max (which would recycle
      // a number on the next split).
      for (const ws of state.workspaces) {
        // Workspace-wide (#977): a stashed pane holding the highest ordinal
        // would otherwise be invisible to the high-water recompute, and the
        // next split would reissue its number — two panes called `w1-4`, with
        // the auto name doubling as the A2A address.
        const wsLeaves = getWorkspaceLeafPanes(ws);
        // Backfill ONLY leaves missing an ordinal, numbering them PAST the current
        // max — a partial gap (e.g. one freshly-added leaf) must NOT renumber panes
        // that already have stable ordinals, which would shuffle their auto-names
        // and any labels keyed off them (CodeRabbit review). When every leaf already
        // has one this just recomputes the high-water; when all are missing (pre-P2)
        // it assigns 1..N in the same DFS order as assignPaneOrdinals.
        let maxLeaf = wsLeaves.reduce(
          (m, l) => Math.max(m, typeof l.ordinal === 'number' ? l.ordinal : 0),
          0,
        );
        for (const l of wsLeaves) {
          if (typeof l.ordinal !== 'number') {
            maxLeaf += 1;
            l.ordinal = maxLeaf;
          }
        }
        ws.nextPaneOrdinal = Math.max(ws.nextPaneOrdinal ?? 0, maxLeaf + 1);
      }
      // Workspace ordinals: honor existing wsOrdinals, assign any missing past
      // the high-water, then persist the advanced global counter.
      let nextWs = data.nextWorkspaceOrdinal ?? 1;
      for (const ws of state.workspaces) {
        if (typeof ws.wsOrdinal === 'number') nextWs = Math.max(nextWs, ws.wsOrdinal + 1);
      }
      for (const ws of state.workspaces) {
        if (typeof ws.wsOrdinal !== 'number') {
          ws.wsOrdinal = nextWs;
          nextWs += 1;
        }
      }
      state.nextWorkspaceOrdinal = nextWs;

      // Color tags: session.json is user-editable and may come from a newer
      // build, so an unknown id is dropped rather than rendered. Dropping (not
      // rejecting the load) keeps a stray value from costing the user a session.
      for (const ws of state.workspaces) {
        const color = normalizeWorkspaceColor(ws.color);
        if (color) ws.color = color;
        else delete ws.color;
        // Fail closed: only an explicit boolean is a choice.
        if (typeof ws.resumeAgentsOnStart !== 'boolean') delete ws.resumeAgentsOnStart;
      }
      // Remote-spawn provenance: same hand-editable file, same rule. A value
      // that is not exactly one is dropped so the header chip never shows it.
      for (const ws of state.workspaces as RemoteSpawnedWorkspace[]) {
        if (ws.remoteSpawnedBy === undefined) continue;
        const by = parseRemoteSpawnedBy(ws.remoteSpawnedBy);
        if (by) ws.remoteSpawnedBy = by;
        else delete ws.remoteSpawnedBy;
      }

      // Restore user preferences. Migrate legacy 37-field customThemeColors
      // shape to the new 10-token + xtermPaletteId form (idempotent).
      const migratedCustomTheme = data.customThemeColors
        ? migrateCustomThemeColors(data.customThemeColors)
        : null;
      if (migratedCustomTheme) {
        state.customThemeColors = migratedCustomTheme;
      }
      if (data.theme) {
        // Light, Dark or System with a theme for each; a session saved before
        // modes existed keeps its theme as a fixed mode (themeMode.ts).
        const prefs = migrateThemePrefs(data, migratedCustomTheme, 'tint');
        const theme = resolveThemeMode(prefs, systemPrefersDark());
        state.themeMode = prefs.themeMode;
        state.lightTheme = prefs.lightTheme;
        state.darkTheme = prefs.darkTheme;
        state.theme = theme;
        document.documentElement.setAttribute('data-theme-mode', prefs.themeMode);
        document.documentElement.setAttribute('data-theme', theme);
        if (theme === 'custom' && migratedCustomTheme) {
          applyCustomCssVars(migratedCustomTheme);
        }
      }
      // The caller has loaded this language's table (AppLayout), so the
      // switch shows it at once.
      const locale = sessionLocaleOf(data);
      state.locale = locale;
      i18nSetLocale(locale);
      if (data.terminalFontSize != null) state.terminalFontSize = data.terminalFontSize;
      // UI scale: clamp on load so a hand-edited session.json (e.g. uiScale: 5)
      // can't leave the store, the Settings readout (Math.round(x*100)%), and
      // the next save diverging from what main actually applies — main's
      // applyUiZoom clamps the real zoom, but without this the stored/displayed
      // value drifts (5 → "500%" readout, re-saved as 5). Bounds mirror
      // UI_ZOOM_MIN/MAX in src/main/window/uiZoom.ts. Absent/invalid → default 1.
      if (typeof data.uiScale === 'number' && Number.isFinite(data.uiScale)) {
        state.uiScale = Math.min(1.6, Math.max(0.8, data.uiScale));
      }
      // Sanitize on load too — session.json is untrusted (hand-editable), and
      // this path bypasses setTerminalFontFamily's write-time sanitize. Keeps
      // the "stored value is always clean" invariant (terminalFont.ts) intact
      // so a poisoned font string can't round-trip back to disk or reach a CSS
      // sink that forgets to re-sanitize.
      if (data.terminalFontFamily) {
        state.terminalFontFamily = sanitizeFontFamily(data.terminalFontFamily) || 'Cascadia Code';
      }
      if (data.terminalCursorStyle !== undefined) {
        state.terminalCursorStyle = sanitizeTerminalCursorStyle(data.terminalCursorStyle);
      }
      if (data.imagePasteMode !== undefined) {
        state.imagePasteMode = sanitizeImagePasteMode(data.imagePasteMode);
      }
      if (data.defaultShell) state.defaultShell = data.defaultShell;
      // #1103 — null-clears to undefined (wsl.exe's system default).
      state.defaultWslDistro = typeof data.defaultWslDistro === 'string' && data.defaultWslDistro
        ? data.defaultWslDistro
        : undefined;
      // Re-push the choice to main so pty.create injects `-d <distro>` from
      // the very first pane (the mirror is main-side and does not survive a
      // main restart on its own). Guarded: loadSession also runs in node-env
      // tests where `window` does not exist.
      if (typeof window !== 'undefined') {
        window.electronAPI?.settings?.setDefaultWslDistro?.(state.defaultWslDistro ?? null);
        // The default shell too: main predicts a fan-out task pane's shell from it.
        window.electronAPI?.settings?.setDefaultShell?.(state.defaultShell ?? null);
      }
      if (typeof data.deckBrainModel === 'string') state.deckBrainModel = data.deckBrainModel;
      state.deckBrainEffort = sanitizeClaudeEffort(data.deckBrainEffort);
      // D2 — re-normalize on load (session.json is hand-editable / untrusted).
      state.orchestratorRoleBindings = normalizeRoleBindings(data.orchestratorRoleBindings);
      // Fail closed to raw mode: only an explicit true enables full power.
      state.deckBrainFullPower = data.deckBrainFullPower === true;
      // Brain vendor. Fail closed to the default: only known ids are restored.
      //
      // The marker — not the value — decides whether a recorded 'claude' is a
      // CHOICE. AppLayout has always serialized deckBrainVendor unconditionally,
      // so "absent" describes no real install: every pre-migration session on
      // disk carries a literal 'claude' regardless of whether its user ever
      // opened Settings. Keying off the value alone would therefore pin the
      // entire existing install base to the SDK brain and leave the new default
      // reaching new profiles only.
      //
      // Pre-migration (no marker): 'claude' is read as the OLD DEFAULT and
      // upgraded once. 'hermes'/'claude-pty' were only ever reachable by an
      // explicit pick, so they are kept. Non-destructive — sessions are keyed
      // per vendor and nothing is cleared, so Settings restores the exact SDK
      // conversation. Post-migration: every recorded vendor is authoritative,
      // which is what lets a user pick the SDK brain back and keep it.
      const recordedVendor = data.deckBrainVendor;
      const explicitlyPicked = recordedVendor === 'hermes' || recordedVendor === 'claude-pty';
      // Strict boolean, like deckBrainFullPower above: session.json is
      // hand-editable, and a truthy non-boolean (`"false"`) would otherwise
      // pass as a migrated marker and lock a legacy 'claude' in as a choice.
      const alreadyMigrated = data.deckBrainVendorMigrated === true;
      state.deckBrainVendor = alreadyMigrated
        ? (recordedVendor === 'claude' || explicitlyPicked ? recordedVendor : 'claude-pty')
        : (explicitlyPicked ? recordedVendor : 'claude-pty');
      // Loading a session always leaves the profile migrated — the next save
      // records it, so the one-shot upgrade cannot run twice.
      state.deckBrainVendorMigrated = true;
      // Fail closed to hidden: only an explicit boolean shows the (frozen)
      // human channel UI.
      if (typeof data.channelsTabVisible === 'boolean') {
        state.channelsTabVisible = data.channelsTabVisible;
      }
      // Titlebar wall-clock — default OFF; only an explicit boolean applies,
      // so a session written before this setting existed keeps the default.
      if (typeof data.titlebarClockVisible === 'boolean') {
        state.titlebarClockVisible = data.titlebarClockVisible;
      }
      // Always-on memory/CPU chips — default OFF, same rule as the clock.
      if (typeof data.titlebarVitalsAlwaysVisible === 'boolean') {
        state.titlebarVitalsAlwaysVisible = data.titlebarVitalsAlwaysVisible;
      }
      // Pane action cluster — default ON; only an explicit false hides it.
      if (typeof data.paneActionsVisible === 'boolean') {
        state.paneActionsVisible = data.paneActionsVisible;
      }
      // Chat view — default OFF while experimental; only an explicit true enables it.
      if (typeof data.chatViewEnabled === 'boolean') {
        state.chatViewEnabled = data.chatViewEnabled;
      }
      state.chatViewFirstAsk = chatViewFirstAskFromSession(data);
      // Opt-in `+` — default OFF, so only an explicit true shows it. A session
      // written before this setting existed has no field, and must not be read
      // as consent to break one pane = one terminal.
      if (typeof data.paneNewTerminalButton === 'boolean') {
        state.paneNewTerminalButton = data.paneNewTerminalButton;
      }
      // Where a clicked terminal file link opens; an unknown value keeps the default.
      if (data.terminalOpenFileLinksIn === 'os' || data.terminalOpenFileLinksIn === 'wmux') {
        state.terminalOpenFileLinksIn = data.terminalOpenFileLinksIn;
      }
      // Experimental memory opt-ins: only an explicit true turns them on.
      if (data.terminalCompactScrollback === true) state.terminalCompactScrollback = true;
      if (data.terminalSharedWebgl === true) state.terminalSharedWebgl = true;
      if (data.terminalWongtty === true) state.terminalWongtty = true;
      if (data.a2aTerminalNames === true) state.a2aTerminalNames = true;
      if (data.splitInheritsCwd != null) state.splitInheritsCwd = data.splitInheritsCwd;
      if (data.closeTabOnShellExit != null) state.closeTabOnShellExit = data.closeTabOnShellExit;
      if (data.imeResidueGuardEnabled != null) state.imeResidueGuardEnabled = data.imeResidueGuardEnabled;
      // Fail closed: only an explicit boolean is applied. A corrupted /
      // hand-edited value (e.g. the string "false") must not toggle the
      // retention/resync path either way.
      // #517 — fail closed like the retention flag: only an explicit boolean.
      if (typeof data.browserLightweightMode === 'boolean') {
        state.browserLightweightMode = data.browserLightweightMode;
      }
      if (typeof data.browserDiscardHidden === 'boolean') {
        state.browserDiscardHidden = data.browserDiscardHidden;
      }
      // Default ON; only an explicit persisted false opts out.
      if (typeof data.siteMemoryEnabled === 'boolean') {
        state.siteMemoryEnabled = data.siteMemoryEnabled;
      }
      let retentionMigrationApplied = false;
      if (typeof data.hiddenPaneRetentionEnabled === 'boolean') {
        if (data.hiddenPaneRetentionEnabled === false && !retentionMigrationDone()) {
          // One-shot default-flip migration (app-weight P0-1, 2026-07-16):
          // every pre-flip build persisted the old `false` DEFAULT into
          // session.json, so a bare default change reaches nobody. A persisted
          // `false` without the ledger marker is treated as that old default
          // and flipped ON exactly once; the ledger (localStorage — survives
          // old-build session rewrites, see retentionMigration.ts) then makes
          // any later OFF permanent. Accepted, documented ambiguity: a
          // deliberate pre-flip OFF is flipped once too — Settings hatch +
          // release note cover it.
          console.log('[wmux:hidden-retention] one-shot default-ON migration applied (persisted false, no ledger marker)');
          state.hiddenPaneRetentionEnabled = true;
          retentionMigrationApplied = true;
          // One-time post-upgrade notice (DX review): the flip must be
          // announced, not discovered through a confusing reveal. setTimeout
          // escapes the immer set(); the action button is the escape hatch.
          setTimeout(() => {
            get().pushToast({
              message: i18nT('retention.migratedNotice'),
              level: 'info',
              action: {
                label: i18nT('retention.migratedNoticeTurnOff'),
                onClick: () => get().setHiddenPaneRetentionEnabled(false),
              },
            });
          }, 0);
        } else {
          state.hiddenPaneRetentionEnabled = data.hiddenPaneRetentionEnabled;
        }
      }
      // Stamp the ledger after a session load has been processed by a
      // default-ON build — from here on, persisted values are authoritative
      // user state. When a migration flip was applied JUST NOW, the flipped
      // value only exists in memory until the first session save lands (5 s
      // autosave / reconcile save); stamping immediately would make a crash
      // in that window lose the flip forever — disk still says false, ledger
      // says migrated (codex, PR #470). Defer the stamp past the first save
      // with wide margin; a crash inside the window simply re-runs the
      // idempotent migration next boot. A deliberate OFF inside the window is
      // protected regardless — the Settings setter stamps immediately.
      if (retentionMigrationApplied) {
        setTimeout(() => markRetentionMigrationDone(), 30_000);
      } else {
        markRetentionMigrationDone();
      }
      // Cold-park (TASK-9): default ON; only an explicit persisted false opts out.
      if (typeof data.coldParkEnabled === 'boolean') state.coldParkEnabled = data.coldParkEnabled;
      // #1641: default ON; only an explicit persisted false opts out.
      if (typeof data.inlineImagesEnabled === 'boolean') state.inlineImagesEnabled = data.inlineImagesEnabled;
      // #1947: default ON; only an explicit persisted false opts out.
      if (typeof data.plainDragSelectEnabled === 'boolean') state.plainDragSelectEnabled = data.plainDragSelectEnabled;
      if (typeof data.startupDirectory === 'string') state.startupDirectory = data.startupDirectory.trim();
      if (data.scrollbackLines != null) state.scrollbackLines = data.scrollbackLines;
      if (data.scrollbackRestoreEnabled != null) state.scrollbackRestoreEnabled = data.scrollbackRestoreEnabled;
      // Fail closed: only an explicit boolean enables this security-sensitive
      // YOLO flag. A malformed persisted value (e.g. the string "false") must
      // not become truthy and silently auto-approve bypassPermissions execs.
      if (typeof data.a2aAutoApproveExecute === 'boolean') {
        state.a2aAutoApproveExecute = data.a2aAutoApproveExecute;
      }
      if (data.sidebarPosition) state.sidebarPosition = data.sidebarPosition;
      if (typeof data.sidebarAttentionFirst === 'boolean') {
        state.sidebarAttentionFirst = data.sidebarAttentionFirst;
      }
      state.sidebarShowExplorerButton = typeof data.sidebarShowExplorerButton === 'boolean' ? data.sidebarShowExplorerButton : true;
      state.sidebarShowCopyInfoButton = typeof data.sidebarShowCopyInfoButton === 'boolean' ? data.sidebarShowCopyInfoButton : true;
      state.sidebarShowPorts = typeof data.sidebarShowPorts === 'boolean' ? data.sidebarShowPorts : true;
      if (typeof data.sidebarShowPaneCoordinates === 'boolean') {
        state.sidebarShowPaneCoordinates = data.sidebarShowPaneCoordinates;
      }
      state.attentionBlink = resolveAttentionBlink(data.attentionBlink);
      state.attentionBlinkRemindMs = resolveAttentionRemindMs(data.attentionBlinkRemindMs);
      state.attentionBlinkFinished = resolveAttentionBlinkFinished(data.attentionBlinkFinished);
      // #1481 — the sort mode supersedes the attention flag; a session that
      // predates it carries only the flag, which maps onto 'attention'.
      state.sidebarSortMode = resolveSidebarSortMode(data);
      state.sidebarSortModeChosen = data.sidebarSortModeChosen === true;
      state.sidebarSortMigrated = sortModeMigratedToAttention(data);
      {
        const liveIds = new Set((data.workspaces ?? []).map((w) => w.id));
        state.sidebarPinnedIds = Array.isArray(data.sidebarPinnedIds)
          ? [...new Set(data.sidebarPinnedIds.filter((id): id is string => typeof id === 'string' && liveIds.has(id)))]
          : [];
        // Bookmarks: only ids of workspaces this session restores, once each.
        state.sidebarBookmarkedIds = Array.isArray(data.sidebarBookmarkedIds)
          ? [...new Set(data.sidebarBookmarkedIds.filter((id): id is string => typeof id === 'string' && liveIds.has(id)))]
          : [];
        // Pinned to top (2026-09-26): a pin used to hold a row's manual slot
        // in the Attention order. Sessions saved then keep their pins, and the
        // pinned rows move up into the group in the order they had.
        if (state.sidebarPinnedIds.length > 0) {
          state.workspaces = pinnedFirst(state.workspaces, new Set(state.sidebarPinnedIds));
          // A pin on a nested task (set under the old slot rule, whose menu
          // did not check task rows) is dropped: here if nesting is already
          // known, else when missions or lineage land (workTaskSlice).
          unpinNestedTasks(state);
        }
      }
      // #3069 — sidebar groups: well-formed entries only, and a workspace keeps
      // its groupId only while that group exists (a hand-edited or stale id
      // drops the row back to the top level instead of hiding it).
      state.workspaceGroups = normalizeWorkspaceGroups(data.workspaceGroups);
      state.workspaceGroupRenamingId = null;
      {
        const groupIds = new Set(state.workspaceGroups.map((g) => g.id));
        for (const ws of state.workspaces) {
          const groupId = resolveWorkspaceGroupId(ws.groupId, groupIds);
          if (groupId) ws.groupId = groupId;
          else delete ws.groupId;
        }
      }
      state.sidebarAttentionFirst = state.sidebarSortMode === 'attention';
      if (data.sidebarWidth !== undefined) state.sidebarWidth = clampSidebarWidth(data.sidebarWidth);
      if (typeof data.fileTreeVisible === 'boolean') state.fileTreeVisible = data.fileTreeVisible;
      if (data.fileTreeWidth !== undefined) state.fileTreeWidth = clampFileTreeWidth(data.fileTreeWidth);
      // Dismissed pending questions, kept only for ptyIds this session still
      // binds (a hand-edited or stale entry is dropped, never trusted).
      const dismissed: Record<string, string> = {};
      const savedDismissed = data.surfaceDismissedQuestion;
      if (savedDismissed && typeof savedDismissed === 'object') {
        const ptyIds = new Set<string>();
        for (const ws of data.workspaces ?? []) {
          for (const leaf of getWorkspaceLeafPanes(ws)) {
            for (const surf of leaf.surfaces) if (surf.ptyId) ptyIds.add(surf.ptyId);
          }
        }
        for (const [ptyId, question] of Object.entries(savedDismissed)) {
          if (ptyIds.has(ptyId) && typeof question === 'string' && question) dismissed[ptyId] = question;
        }
      }
      state.surfaceDismissedQuestion = dismissed;
      state.sidebarTaskGroupExpanded = pruneTaskGroupExpanded(
        data.sidebarTaskGroupExpanded,
        new Set((data.workspaces ?? []).map((w) => w.id)),
        (ownerId) => {
          const ws = (data.workspaces ?? []).find((w) => w.id === ownerId);
          return ws ? getWorkspaceLeafPanes(ws).map((leaf) => leaf.id) : [];
        },
      );
      // Whitelisted, not a bare truthiness check: a forward-version session file
      // that names a fourth arrangement must not park an unknown string in the
      // store, where the settings control would render with nothing selected.
      if (data.multiviewArrangement && MULTIVIEW_ARRANGEMENTS.includes(data.multiviewArrangement)) {
        state.multiviewArrangement = data.multiviewArrangement;
      }
      if (data.notificationSoundEnabled != null) state.notificationSoundEnabled = data.notificationSoundEnabled;
      // Whitelist + dedupe on the way in: a corrupted or forward-version
      // session file must not park unknown strings in the store, where the
      // Settings UI can't show them and every save writes them back out.
      // Copy rather than aliasing the caller's array (immer autoFreeze would
      // otherwise freeze the SessionData object the caller still holds).
      if (Array.isArray(data.mutedNotificationCategories)) {
        state.mutedNotificationCategories = [
          ...new Set(
            data.mutedNotificationCategories.filter((c) => NOTIFICATION_CATEGORIES.includes(c)),
          ),
        ];
        window.electronAPI.settings.setMutedNotificationCategories(
          state.mutedNotificationCategories,
        );
      }
      if (data.toastEnabled != null) {
        state.toastEnabled = data.toastEnabled;
        window.electronAPI.settings.setToastEnabled(data.toastEnabled);
      }
      if (data.notificationRingEnabled != null) state.notificationRingEnabled = data.notificationRingEnabled;
      // #2294 — only an explicit boolean turns an effect off; a session that
      // predates the fields keeps the defaults. The opacity is clamped the
      // same way the setter clamps it.
      if (typeof data.paneRingEnabled === 'boolean') state.paneRingEnabled = data.paneRingEnabled;
      if (typeof data.paneFlashEnabled === 'boolean') state.paneFlashEnabled = data.paneFlashEnabled;
      if (typeof data.taskbarFlashEnabled === 'boolean') state.taskbarFlashEnabled = data.taskbarFlashEnabled;
      if (typeof data.paneGlowOpacity === 'number' && Number.isFinite(data.paneGlowOpacity)) {
        state.paneGlowOpacity = Math.min(1, Math.max(0.6, data.paneGlowOpacity));
      }
      if (typeof data.anthropicUsageEnabled === 'boolean') {
        state.anthropicUsageEnabled = data.anthropicUsageEnabled;
        window.electronAPI.usage.setEnabled(data.anthropicUsageEnabled);
      }
      if (typeof data.usageLimitAutoResume === 'boolean') {
        state.usageLimitAutoResume = data.usageLimitAutoResume;
      }
      if (typeof data.claudeResumeOnStart === 'boolean') {
        state.claudeResumeOnStart = data.claudeResumeOnStart;
      }
      if (data.fleetLayout === 'list' || data.fleetLayout === 'board') {
        state.fleetLayout = data.fleetLayout;
      }
      if (data.fleetGroupBy === 'status' || data.fleetGroupBy === 'device') {
        state.fleetGroupBy = data.fleetGroupBy;
      }
      // Whitelisted like everything else a hand-editable, cross-version
      // session file carries: only configurable actions (they have a Settings
      // row to undo the change from) and combos the matcher can press.
      if (data.shortcutOverrides !== undefined) {
        state.shortcutOverrides = sanitizeShortcutOverrides(data.shortcutOverrides);
      } else if (Array.isArray(data.disabledShortcuts)) {
        // #1152 sessions stored switched-off built-ins as a combo list.
        state.shortcutOverrides = overridesFromDisabledCombos(data.disabledShortcuts);
      }
      if (data.customKeybindings) {
        // Merge saved keybindings with current built-in defaults (mirrors the
        // layoutTemplates merge below). Built-in defaults (id 'kb-default-*')
        // the saved session predates are back-filled so shipping a new default
        // never silently drops it on a cross-version upgrade.
        //
        // The runtime lookup matches by KEY (useKeyboard:
        // customKeybindings.find((kb) => kb.key === pressed), first match
        // wins), so we (a) keep saved entries FIRST and (b) back-fill a default
        // only when neither its id NOR its key is already taken by a saved
        // entry. Otherwise resurrecting a default would shadow a user binding
        // that repurposed the same key under a different id. Trade-off (same as
        // the prefixConfig merge): a default the user deleted outright — with
        // no replacement on that key — is re-added on next load. Acceptable
        // until a removed-defaults tombstone schema exists.
        // `typeof window` 가드는 node 테스트 환경(window 미정의)에서 ReferenceError를 막는다.
        const platform = typeof window !== 'undefined' ? window.electronAPI?.platform : undefined;
        // 손 안 댄 원본 F7/Ctrl+F7 기본값을 현재 플랫폼 기본 키(Mac=Ctrl+7)로 1회 승격.
        // macOS 미디어 키(F7)·시스템 단축키(^F7)에 먹혀 안 뜨던 바인딩을 실제로 고친다.
        const migrated = upgradeDefaultKeybindingsForPlatform(data.customKeybindings, platform);
        const savedIds = new Set(migrated.map((k) => k.id));
        const savedKeys = new Set(migrated.map((k) => k.key));
        // 플랫폼별 기본값으로 백필 — Mac은 Ctrl+7, 그 외 F7. 저장된 기본값은
        // id/key 매칭에 걸려 아래 filter에서 제외되므로 중복 추가되지 않는다.
        // A key the user moved a built-in onto is theirs too: built-ins are
        // dispatched first, so a default there would never fire (the
        // overrides are loaded above).
        const builtins = effectiveBindings(platform === 'darwin' || platform === 'linux' ? platform : 'win32', state.shortcutOverrides ?? {});
        const prefixKey = data.prefixConfig?.key ?? DEFAULT_PREFIX_CONFIG.key;
        const missingDefaults = buildDefaultCustomKeybindings(platform).filter(
          (k) => !savedIds.has(k.id) && !savedKeys.has(k.key) && builtinOwning(k.key, builtins, prefixKey) === null,
        );
        state.customKeybindings = [...migrated, ...missingDefaults.map((k) => ({ ...k }))];
      }
      if (data.autoUpdateEnabled != null) {
        state.autoUpdateEnabled = data.autoUpdateEnabled;
        window.electronAPI.settings.setAutoUpdateEnabled(data.autoUpdateEnabled);
      }
      if (data.channelDockVisible != null) state.channelDockVisible = data.channelDockVisible;
      if (data.onboardingCompleted != null) state.onboardingCompleted = data.onboardingCompleted;
      // First-run wizard + cheat sheet (Plan 1.15 + 1.18). Mirrors onboardingCompleted
      // pattern: only overwrite when the saved field is present, otherwise leave the
      // uiSlice default (false). AppLayout.buildSessionData (T8a) writes the outbound
      // payload.
      if (data.firstRunCompleted != null) state.firstRunCompleted = data.firstRunCompleted;
      if (data.cheatSheetDismissed != null) state.cheatSheetDismissed = data.cheatSheetDismissed;
      // Always set: a session from before the star row starts its wait at this load.
      state.starPrompt = normalizeStarPromptState(data.starPrompt, Date.now());
      if (data.floatingPanePtyId !== undefined) state.floatingPanePtyId = data.floatingPanePtyId ?? null;
      if (data.layoutTemplates) {
        // Restore user-saved templates merged with current builtins
        state.layoutTemplates = [
          ...BUILTIN_TEMPLATES,
          ...data.layoutTemplates.filter((t) => !t.builtin),
        ];
      }
      if (data.recentCommands) state.recentCommands = data.recentCommands;
      if (data.agentToolbarEnabled != null) state.agentToolbarEnabled = data.agentToolbarEnabled;
      // Typed, not just non-null: session.json is hand-editable, and `"false"`
      // or `{}` would pin the bar open with no way to read why.
      if (typeof data.agentToolbarPinned === 'boolean') {
        state.agentToolbarPinned = data.agentToolbarPinned;
      }
      if (data.agentToolbarSnippets != null) state.toolbarSnippets = data.agentToolbarSnippets;
      if (data.prefixConfig) {
        // Merge the saved bindings ON TOP of DEFAULT_PREFIX_CONFIG instead of
        // wholesale replacement (mirrors the layoutTemplates merge above). A
        // session saved before a default binding existed — e.g. the arrow-key
        // pane-focus bindings (ArrowUp/Down/Left/Right) added in a later
        // release — carries a bindings map missing those keys; a wholesale
        // replace would overwrite the in-memory default and leave prefix+arrow
        // navigation permanently dead. Saved/rebound keys still win on
        // collision so user customizations are preserved. Trade-off: a default
        // the user deliberately removed is re-added on next load (acceptable
        // until a removed-defaults tombstone schema exists).
        state.prefixConfig = {
          key: data.prefixConfig.key ?? DEFAULT_PREFIX_CONFIG.key,
          bindings: { ...DEFAULT_PREFIX_CONFIG.bindings, ...data.prefixConfig.bindings },
        };
      }
    }),

    // ─── Fix 0 fallback (cross-slice atomic clear) ───────────────────────
    // Called from AppLayout startup catch when reconcile aborts or times
    // out. Reproduces the historical loadSession wipe as an explicit
    // fallback, plus the side-state fan-out the original wipe never
    // covered (floating pane, bookmarks, token data).
    // After this runs, Terminal.tsx self-create sees externalPtyId='' on
    // mount and creates fresh PTYs — the well-tested new-pane path.
    clearSurfacePtyIdByPty: (ptyId: string, recovery?: DeadPaneRecovery) => set((state: StoreState) => {
      if (!ptyId) return;
      // The floating pane is the one pty binding outside a surface. A session
      // confirmed dead must free it too, or FloatingPane (which creates only
      // while the field is empty) is stuck on it (#2398: the failed-startup
      // fallback no longer wipes it with everything else).
      if (state.floatingPanePtyId === ptyId) state.floatingPanePtyId = null;
      const walk = (pane: PaneLeaf, stashed: boolean) => {
        {
          for (const s of pane.surfaces) {
            // 유틸 surface(git·review)는 pty 없음 — 명시적으로 제외해 방어.
            if (s.ptyId === ptyId && s.surfaceType !== 'browser' && s.surfaceType !== 'editor' && s.surfaceType !== 'preview' && s.surfaceType !== 'diff' && s.surfaceType !== 'git' && s.surfaceType !== 'review') {
              const previousOffer = state.deadPaneRecoveryOfferByPtyId?.[ptyId];
              if (recovery || previousOffer) {
                s.pendingRecovery = mergeDeadPaneRecovery(s.pendingRecovery ?? previousOffer, recovery ?? {});
              }
              if (previousOffer) {
                delete state.deadPaneRecoveryOfferByPtyId[ptyId];
                delete state.resumeHintByPtyId[ptyId];
                delete state.resumeBindingByPtyId[ptyId];
              }
              if (state.ptyUnconfirmedById) delete state.ptyUnconfirmedById[ptyId];
              s.ptyId = '';
              // #977 — a stashed pane's liveness is DERIVED from its surfaces'
              // ptyIds, so this clear IS the alive→exited transition. Log it:
              // the pane is off-screen, so without this line the only trace of
              // a stashed agent dying is a roster label nobody was watching.
              if (stashed && stashedPaneLiveness(pane) === 'exited') {
                console.warn(`[wmux:stash] stashed pane=${pane.id} is now exited (last terminal pty ${ptyId} confirmed gone)`);
              }
            }
          }
        }
      };
      for (const ws of state.workspaces) {
        // Workspace-wide (#977): reconcile can name a stashed pane's ptyId, and
        // a visible-tree-only clear would leave it bound to a session the
        // daemon has already confirmed dead.
        const visibleIds = new Set(getLeafPanes(ws.rootPane).map((l) => l.id));
        for (const leaf of getWorkspaceLeafPanes(ws)) walk(leaf, !visibleIds.has(leaf.id));
      }
    }),

    clearAllPtyState: () => set((state: StoreState) => {
      // 1. Terminal surface ptyId across all workspaces + nested split panes.
      const clearLeafPtyIds = (pane: PaneLeaf) => {
        for (const s of pane.surfaces) {
          // 유틸 surface(git·review)는 pty 없음 — 명시적으로 제외해 방어.
          if (s.surfaceType !== 'browser' && s.surfaceType !== 'editor' && s.surfaceType !== 'preview' && s.surfaceType !== 'diff' && s.surfaceType !== 'git' && s.surfaceType !== 'review') {
            s.ptyId = '';
          }
          if (s.pendingRecovery) delete s.pendingRecovery;
        }
      };
      // Workspace-wide (#977): this is the "we could not reconcile anything"
      // fallback, so leaving stashed panes bound to ptyIds we just declared
      // untrustworthy would make them the ONLY surfaces still claiming a live
      // session.
      for (const ws of state.workspaces) {
        for (const leaf of getWorkspaceLeafPanes(ws)) clearLeafPtyIds(leaf);
      }

      // 2. uiSlice fields (cross-slice mutation within the same immer set).
      state.floatingPanePtyId = null;
      state.terminalBookmarks = {};
      // X1 per-surface port map is ptyId-keyed — same wipe contract.
      if (state.surfacePorts) state.surfacePorts = {};
      // #1135: the workspace chip is a union over that map — wipe it with it.
      for (const ws of state.workspaces) {
        if (ws.metadata?.listeningPorts !== undefined) delete ws.metadata.listeningPorts;
      }
      if (state.deadPaneRecoveryOfferByPtyId) state.deadPaneRecoveryOfferByPtyId = {};
      if (state.ptyUnconfirmedById) state.ptyUnconfirmedById = {};
    }),
  };
};
