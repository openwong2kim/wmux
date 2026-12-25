import { DEFAULT_FINISHED_PANE, type FinishedPaneMode } from '../../../shared/finishedPane';
import type { StateCreator } from 'zustand';
import { PR_FIX_CYCLE_CAP_DEFAULT, clampPrFixCycleCap } from '../../../shared/prFixCycleCap';
import { REVIEW_NUDGE_HOLD_MINUTES_DEFAULT, clampReviewNudgeHoldMinutes } from '../../../shared/reviewNudgeHold';
import type { StoreState } from '../index';
import { sanitizeClaudeEffort } from '../../../shared/claudeModels';
import {
  completeStarPrompt,
  dismissStarPrompt,
  initialStarPromptState,
  recordStarPromptAgentSession,
  type StarPromptState,
} from '../../../shared/starPrompt';
import { isLocaleLoaded, requestLocale, setLocale as i18nSetLocale, t, type Locale } from '../../i18n';
import { collectLeafIds, findPane, getLeafPanes, getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { canStashPaneSurfaces } from '../../../shared/paneStash';
import { isDaemonModeActive } from '../../daemon/daemonMode';
import { computePaneAutoName, paneDisplayName } from '../../utils/paneNaming';
import { MAX_PANES_PER_WORKSPACE } from './paneSlice';
import { clearRemoteSelection } from './workspaceSlice';
import { publishPaneStashed, publishPaneFocused } from '../../events/publisher';
import { saveSessionNow } from '../../utils/sessionSaveBridge';
import { markRetentionMigrationDone } from '../retentionMigration';
import type { CloseTabTarget } from '../closeTabConfirm';
import type { DropEdge } from '../../components/Pane/paneDrag';
import { DEFAULT_BROWSER_BACKEND, isBrowserBackend, type BrowserBackend } from '../../../shared/browserBackend';
import { CHROME_PRESET_VALUES } from '../../../shared/chromePresets';
import { sanitizeShortcutOverrides, type ShortcutActionId, type ShortcutOverrides } from '../../../shared/keymap';
import { FILE_TREE_DEFAULT_WIDTH, clampFileTreeWidth } from '../../utils/fileTreeLayout';
import { SIDEBAR_DEFAULT_WIDTH, clampSidebarWidth, isNestedTask, togglePinned, type SidebarSortMode } from '../../utils/sidebarLayout';
import {
  EMPTY_SIBLING_COLLISIONS,
  SIBLING_COLLISION_DEFAULT_INTERVAL_MIN,
  SIBLING_COLLISION_INTERVAL_CHOICES_MIN,
  type SiblingCollisionSnapshot,
} from '../../../shared/siblingCollision';

/**
 * #517: read main's authoritative browser backend synchronously at store-module
 * load, so the mirror is correct before the first render and no browser-open
 * path can spawn an embedded webview during async hydration while the persisted
 * value is 'external'. Falls back to the default (and hydrated:false, so the
 * async AppLayout path still runs) in node/jsdom tests or against an older
 * preload with no sync bridge.
 */
function readInitialBrowserBackend(): { backend: BrowserBackend; hydrated: boolean } {
  try {
    const sync = (globalThis as { window?: { electronAPI?: { browser?: { getBackendSync?: () => unknown } } } })
      .window?.electronAPI?.browser?.getBackendSync?.();
    if (isBrowserBackend(sync)) return { backend: sync, hydrated: true };
  } catch { /* not in renderer, or older preload — async hydration handles it */ }
  return { backend: DEFAULT_BROWSER_BACKEND, hydrated: false };
}
const INITIAL_BROWSER_BACKEND = readInitialBrowserBackend();

/** One pane as Fleet showed it: its status and pending question, if any. */
export interface FleetSeenEntry {
  status: AgentStatus;
  question?: string;
}

/** Glance board — one agent tab's "changed since you last looked" record
 *  (see stores/selectors/sidebarSeen.ts). */
export interface SidebarSeenRecord {
  entry: FleetSeenEntry;
  rev: number;
  seenRev: number;
}

/** What Fleet showed when it was last closed, per ptyId. Same pane/status
 *  pairs the Deck briefing diffs (plus the question text, so a new question
 *  in the same status still counts), kept in memory for the session. */
export interface FleetSeenSnapshot {
  statuses: Record<string, FleetSeenEntry>;
  at: number;
}

/** True when a row's status or pending question differs from the last-closed
 *  snapshot (a pane the snapshot never saw counts as changed). No snapshot →
 *  nothing is "changed". */
export function fleetChangedSinceSeen(
  seen: FleetSeenSnapshot | null,
  ptyId: string,
  agentStatus: AgentStatus,
  question?: string,
): boolean {
  if (!seen || !ptyId) return false;
  const prior = seen.statuses[ptyId];
  if (!prior) return true;
  return prior.status !== agentStatus || (prior.question || '') !== (question || '');
}

/**
 * One-time auto-enable of site guides for the Chrome agent browser. Returns the
 * fields to write, or null when nothing changes. It only ever turns guides ON,
 * and only while the marker is unset — the saved default cannot tell "never
 * touched" from "turned off", so the marker is what lets a user who switches
 * guides off afterwards stay off, even when they pick Chrome again later.
 */
export function siteGuidesAutoEnablePatch(input: {
  browserBackend: BrowserBackend;
  siteGuidesAutoEnabled: boolean;
}): { siteGuidesEnabled: true; siteGuidesAutoEnabled: true } | null {
  if (input.browserBackend !== 'chrome' || input.siteGuidesAutoEnabled) return null;
  return { siteGuidesEnabled: true, siteGuidesAutoEnabled: true };
}
import type { FleetSortMode } from '../selectors/fleet';
import { EMPTY_FILTER, type WorkspaceFilter } from '../../components/Sidebar/workspaceFilter';
import {
  DEFAULT_ATTENTION_BLINK,
  DEFAULT_ATTENTION_BLINK_FINISHED,
  DEFAULT_ATTENTION_REMIND_MS,
  type AttentionBlinkFinished,
  type AttentionBlinkMode,
  type AttentionRemindMs,
} from '../../components/Sidebar/attentionBlink';
import { initialGitPageState, type GitDragContext, type GitHandoffOpen, type GitPageState } from '../../components/Git/gitPageState';
import { multiviewColumnCount, type MultiviewArrangement } from '../../utils/multiviewGrid';
import { leaveSavedMultiviewGroups, promoteMultiviewGroup, saveCurrentMultiviewGroup } from '../../utils/multiviewGroups';
import { DEFAULT_WINDOW_GLASS, type WindowGlassLevel } from '../../utils/windowGlass';
import {
  normalizeRoleBinding,
  type OrchestratorRoleBindings,
  type RoleBinding,
} from '../../../shared/orchestratorRole';
import type { CustomAgent, CustomAgentPickerEntry } from '../../../shared/customAgents';
import {
  generateId,
  createLeafPane,
  assignPaneOrdinals,
  type CustomKeybinding,
  type CustomThemeColors,
  type XtermThemeColors,
  type LayoutTemplate,
  type LayoutNode,
  type Pane,
  type PaneBranch,
  type PrefixConfig,
  type NotificationCategory,
  type AgentStatus,
  type FleetLayout,
  type FleetGroupBy,
  type PromptCacheTtlMinutes,
  type ChatViewAskAgent,
  type ChatViewFirstAsk,
  BUILTIN_TEMPLATES,
  DEFAULT_PREFIX_CONFIG,
  buildDefaultCustomKeybindings,
} from '../../../shared/types';
import {
  applyCustomCssVars,
  clearCustomCssVars,
  DEFAULT_CUSTOM_THEME,
  migrateCustomThemeColors,
  builtinToCustom,
  UI_THEME_TOKENS,
  type BuiltinThemeId,
  type UIThemeTokenKey,
  type TokenRole,
} from '../../themes';
import { pickTheme, resolveThemeMode, systemPrefersDark, themePolarity, type ThemeMode, type ThemePrefs } from '../../themeMode';
import { sanitizeFontFamily } from '../../utils/terminalFont';
import { DEFAULT_SLEEP_PREVENTION_MODE, type SleepPreventionMode } from '../../../shared/sleepPrevention';
import {
  DEFAULT_TERMINAL_CURSOR_STYLE,
  sanitizeTerminalCursorStyle,
  type TerminalCursorStyle,
} from '../../../shared/terminalCursor';
import {
  DEFAULT_IMAGE_PASTE_MODE,
  sanitizeImagePasteMode,
  type ImagePasteMode,
} from '../../../shared/imagePaste';

// String-valued tokens only. xtermOverrides is an object handled by separate
// setXtermOverride / clearXtermOverrides actions below.
type CustomThemeColorKey = Exclude<keyof CustomThemeColors, 'xtermOverrides'>;
type XtermColorKey = keyof XtermThemeColors;

// S-C2 — Fleet View cockpit tab. 'fleet' = the S-C1 agent grid; 'approvals' =
// the S-C2 unified approval inbox; 'remote' = LanLink PR-5 read-only remote-peer
// inbox (off-machine messages, rendered as text — never PTY-pasted).
/** Where a dragged tab would land (#3547): the edge band of a pane (split
 *  it, the tab in the new pane) or a position in one of a pane's strips. */
export type TabMoveDropTarget =
  | { paneId: string; kind: 'edge'; edge: DropEdge }
  | { paneId: string; kind: 'strip'; strip: 'terminal' | 'work'; index: number };

export type FleetTab = 'fleet' | 'approvals' | 'remote';

/**
 * The page the rail has swapped into the sheet. Workspaces (the sidebar,
 * panes and tools dock) is home; every other page covers it while the
 * terminals stay mounted underneath. Session-only, never persisted.
 */
export type AppRoute = 'workspaces' | 'bots' | 'fleet' | 'schedules' | 'remote' | 'git' | 'plugins' | 'connectors' | 'settings' | `plugin:${string}`;

/** Which switch governs a link: this machine's terminals, or a remote one's. */
export type LinkWarningKind = 'local' | 'remote';

export interface LinkWarningRequest {
  /** The normalized URL, shown to the user and opened as is. */
  href: string;
  kind: LinkWarningKind;
  open: () => void;
}

export interface UISlice {
  // ─── Startup gate (Fix 0) ─────────────────────────────────────────────
  // Lifecycle marker promoted from local AppLayout state so RPC handlers
  // (useRpcBridge) can cheaply guard against stale
  // ptyId writes during the startup reconcile window. Flips from
  // 'pending' to 'ready' exactly once per renderer lifetime, in
  // AppLayout's mount effect finally block.
  paneGate: 'pending' | 'ready';
  setPaneGate: (state: 'pending' | 'ready') => void;

  /**
   * The browser build (wmux web `/app`) mirrors the desktop's layout without
   * owning it: structure-changing chrome (close, rename, reorder, split,
   * presets, account menus, divider drag) is hidden while this is true. Never
   * set by the desktop app, so every desktop render path is unchanged.
   */
  readOnly: boolean;

  sidebarVisible: boolean;
  toggleSidebar: () => void;
  setSidebarVisible: (visible: boolean) => void;

  // Right-side channel dock (opposite the workspace sidebar). Default off so
  // users without channels pay no screen width; auto-opens on first channel
  // select/create (setActiveChannel) and is collapsible. Persisted.
  channelDockVisible: boolean;
  setChannelDockVisible: (visible: boolean) => void;

  notificationPanelVisible: boolean;
  toggleNotificationPanel: () => void;
  setNotificationPanelVisible: (visible: boolean) => void;
  /** The view the panel opens on next (one-shot, taken by the panel); null: Inbox. */
  notificationPanelStartView: 'catchUp' | null;
  /** Opens the panel on `view` (Settings › Notifications "Open the Inbox on launch"). */
  openNotificationPanelOn: (view: 'inbox' | 'catchUp') => void;
  takeNotificationPanelStartView: () => 'catchUp' | null;

  commandPaletteVisible: boolean;
  toggleCommandPalette: () => void;
  setCommandPaletteVisible: (visible: boolean) => void;

  // The rail's current page. `fleetViewVisible`, `schedulesViewOpen` and
  // `settingsPanelVisible` mirror it (applyAppRoute), so their readers keep
  // working; write the route, never the mirrors.
  appRoute: AppRoute;
  setAppRoute: (route: AppRoute) => void;
  /** The Plugins page's selected row: a plugin name, 'connectors', or null
   *  (the first row). Kept while the page is away; session-only. */
  pluginsSelection: string | null;
  setPluginsSelection: (selection: string | null) => void;
  /** Opens the Plugins page and, pressed there, returns to Workspaces. */
  togglePluginsView: () => void;

  // The sidebar's workspace filter (facet checks). Session-only: not
  // persisted, so a reload starts unfiltered.
  sidebarFilter: WorkspaceFilter;
  setSidebarFilter: (filter: WorkspaceFilter) => void;
  // The sidebar's search text. Session-only like the facets, and in the
  // store so Ctrl+N can number the same narrowed list the sidebar shows.
  sidebarSearch: string;
  setSidebarSearch: (search: string) => void;

  // The Git page's scope, tab, filter, selection and list scroll, kept here
  // so they survive leaving the page. Session-only.
  gitPage: GitPageState;
  setGitPage: (patch: Partial<GitPageState>) => void;
  // Whether a merge session runs, per repo (its main worktree, normalized):
  // the Worktrees tab starts / lands / discards it, the branch bar's ship
  // button waits on it. Session-only.
  gitMerge: Record<string, boolean>;
  setGitMerge: (repoKey: string, active: boolean) => void;
  // An issue / PR drag from the Git page: its repo, set at dragstart and
  // cleared at dragend (never exposed through DataTransfer).
  gitDragContext: GitDragContext | null;
  setGitDragContext: (ctx: GitDragContext | null) => void;
  // The open hand-off confirm popover, or null.
  gitHandoff: GitHandoffOpen | null;
  setGitHandoff: (open: GitHandoffOpen | null) => void;

  // S-C1 Fleet View — full-screen cockpit overlay (Ctrl+Shift+A). Transient
  // UI state; never persisted (buildSessionData allowlist excludes it, like the
  // command palette / settings panel flags).
  fleetViewVisible: boolean;
  toggleFleetView: () => void;
  setFleetViewVisible: (visible: boolean) => void;

  // J3 §1 — 태스크 정리 목록(팔레트 진입). 전용 루트 디스크 정본 스캔 결과를
  // 4종(미물질화·디스크 결측·보존·무연결)으로 보여준다. 전이 UI 상태(미영속).
  worktaskCleanupVisible: boolean;
  setWorktaskCleanupVisible: (visible: boolean) => void;

  // S-C2 — which tab the Fleet View cockpit shows: the agent grid ('fleet',
  // S-C1) or the unified approval inbox ('approvals', S-C2). Lifted to uiSlice
  // (rather than FleetView-local) so the A2A / MCP approval modals can suppress
  // themselves while the inbox tab is open (one surface per item). Transient UI
  // state exactly like fleetViewVisible — never persisted (buildSessionData
  // allowlist excludes it; defaults fresh to 'fleet' on every load). FleetView
  // resets this to 'fleet' on unmount (mount-gated = close).
  fleetActiveTab: FleetTab;
  setFleetActiveTab: (tab: FleetTab) => void;

  // S-C1 follow-up — situational sort for the cockpit grid. Unlike the tab this
  // is NOT reset on unmount, so it persists across cockpit open/close within a
  // session. Not yet in buildSessionData's allowlist → resets to 'attention' on
  // app restart (cross-session persistence is a deliberate follow-up).
  fleetSortMode: FleetSortMode;
  setFleetSortMode: (mode: FleetSortMode) => void;
  // The Fleet page's layout: the attention list (default) or the same rows as
  // a four-column board. Saved with the session (buildSessionData).
  fleetLayout: FleetLayout;
  setFleetLayout: (layout: FleetLayout) => void;
  // The Fleet list's grouping below Needs you: by status (default) or by
  // device. The board always groups by status. Saved with the session.
  fleetGroupBy: FleetGroupBy;
  setFleetGroupBy: (groupBy: FleetGroupBy) => void;
  // Per-agent prompt-cache lifetime overrides (minutes, 0 = unknown). Fleet
  // orders Needs you by when each waiting agent's cache goes cold. Only the
  // overrides are kept, so a default that changes later still applies.
  // Saved with the session.
  promptCacheTtlMinutes: PromptCacheTtlMinutes;
  setPromptCacheTtlMinutes: (ttl: PromptCacheTtlMinutes) => void;


  // Fleet attention board — whether the Idle section shows its rows or stays
  // collapsed to one summary row. Session-only: not in buildSessionData.
  fleetIdleExpanded: boolean;
  setFleetIdleExpanded: (expanded: boolean) => void;
  // The same for the Finished section (turns that ended, not yet looked at).
  fleetFinishedExpanded: boolean;
  setFleetFinishedExpanded: (expanded: boolean) => void;
  // The list grouped by device: `${'finished' | 'idle'}:${deviceId}` → open,
  // for the folds toggled under a device head; an absent key follows the two
  // flags above. Session-only, like them.
  fleetDeviceFolds: Record<string, boolean>;
  setFleetDeviceFold: (key: string, open: boolean) => void;
  // One-shot request from the sidebar's `N to review` link: Fleet consumes it
  // (focuses the first Ready to review row) and clears it. Session-only.
  fleetFocusReview: boolean;
  setFleetFocusReview: (focus: boolean) => void;
  // One-shot request from the Inbox: the key of one pending approval,
  // `approval:help:<requestId>` or `approval:plan:<planId>`. Fleet's approvals
  // tab consumes it (focuses that row or Plan card) and clears it. Session-only.
  fleetFocusApprovalKey: string | null;
  setFleetFocusApprovalKey: (key: string | null) => void;
  // One-shot request from an "Open conversation" link (Moa's task cards and
  // Waiting on you, the deck ledger): a WorkTask id. Fleet consumes it — it
  // selects that task and shows its conversation — and clears it. Session-only.
  fleetFocusTask: string | null;
  setFleetFocusTask: (taskId: string | null) => void;
  /** Go to Fleet and show a fan-out task's conversation there. */
  openTaskConversation: (taskId: string) => void;
  // Fleet's "changed since you last looked" baseline, written when the overlay
  // closes. Session-only: not in buildSessionData; null until the first close.
  fleetLastSeen: FleetSeenSnapshot | null;
  setFleetLastSeen: (statuses: Record<string, FleetSeenEntry>, at?: number) => void;

  settingsPanelVisible: boolean;
  toggleSettingsPanel: () => void;
  setSettingsPanelVisible: (visible: boolean) => void;
  /** A tab Settings should land on the next time it shows (consumed by
   *  SettingsPanel). Transient, not persisted. */
  settingsInitialTab: string | null;
  /** Open Settings on `tab` (an id `resolveSettingsTab` understands). */
  openSettingsTab: (tab: string) => void;
  clearSettingsInitialTab: () => void;

  notificationSoundEnabled: boolean;
  toggleNotificationSound: () => void;
  setNotificationSoundEnabled: (enabled: boolean) => void;

  locale: Locale;
  setLocale: (locale: Locale) => void;

  viCopyModeActive: boolean;
  setViCopyModeActive: (active: boolean) => void;

  searchBarVisible: boolean;
  toggleSearchBar: () => void;
  setSearchBarVisible: (visible: boolean) => void;

  // ─── Terminal settings ───────────────────────────────────────────────────
  terminalFontSize: number;
  setTerminalFontSize: (size: number) => void;

  // ─── UI scale ─────────────────────────────────────────────────────────────
  // Whole-interface zoom multiplier (1 = 100%). Drives the main-process
  // setZoomFactor via the window:setUiScale IPC; range is pinned by
  // UI_ZOOM_MIN/MAX in src/main/window/uiZoom.ts.
  uiScale: number;
  setUiScale: (scale: number) => void;

  terminalFontFamily: string;
  setTerminalFontFamily: (family: string) => void;

  terminalCursorStyle: TerminalCursorStyle;
  setTerminalCursorStyle: (style: TerminalCursorStyle) => void;

  // How an image-only clipboard is pasted into a pane (#1196). 'auto' hands the
  // agent its own image-paste key when the pane runs an agent known to read the
  // clipboard itself, and falls back to wmux's temp-PNG path otherwise.
  imagePasteMode: ImagePasteMode;
  setImagePasteMode: (mode: ImagePasteMode) => void;

  defaultShell: string;
  setDefaultWslDistro: (distro: string | null) => void;
  defaultWslDistro: string | undefined;
  setDefaultShell: (shell: string) => void;

  // Orchestrator (deck brain) model override. '' = the subscription's default
  // model; otherwise a claude model alias/id ('opus' | 'sonnet' | 'haiku' | full
  // id) passed to the Agent SDK. Applied between turns — see deck.handler.
  deckBrainModel: string;
  setDeckBrainModel: (model: string) => void;
  // Orchestrator effort ('' = the CLI default). Rides with the model to main
  // (SDK options.effort / TUI --effort); applied between turns like the model.
  deckBrainEffort: string;
  setDeckBrainEffort: (effort: string) => void;

  // D2 — global operator-level role→model enforcement map. Keyed by role name
  // (Builder/Reviewer/Tester/Planner ∪ custom). An agent launched in a pane
  // carrying a bound role is transparently rewritten to run the bound
  // agent+model (main's input.send chokepoint). All roles unbound by default;
  // persisted like deckBrainModel. See shared/orchestratorRole.applyRoleBinding.
  orchestratorRoleBindings: OrchestratorRoleBindings;
  /** Saved so the one-shot move to short model names cannot run twice. See SessionData. */
  tokenProfileShortNames: boolean;
  /** Upsert one role's binding; an empty/undefined binding clears it. */
  setOrchestratorRoleBinding: (role: string, binding: RoleBinding | undefined) => void;

  // The operator's custom agents, as main last returned them (main owns the
  // list: Settings → Roles & fan-out). Read by the launch rewrites; never
  // persisted in the session.
  customAgents: CustomAgent[];
  setCustomAgents: (agents: CustomAgent[]) => void;
  /** The custom agents offered in the agent pickers, as main last said (with
   *  the ones offered earlier this session kept as removed). */
  customAgentPickers: CustomAgentPickerEntry[];
  setCustomAgentPickers: (entries: CustomAgentPickerEntry[]) => void;

  // Orchestrator full-power mode (BYOB approach A): load the user's Claude
  // Code ecosystem (skills, CLAUDE.md, hooks) into brain turns. Default OFF —
  // raw mode is the documented safe default (hook storms, personal hooks in
  // brain turns); this is a deliberate opt-in. Applied between turns like the
  // model override — see deck.handler.
  deckBrainFullPower: boolean;
  setDeckBrainFullPower: (enabled: boolean) => void;

  // Orchestrator brain vendor (BYOB M0): which runtime the Command Deck brain
  // runs on. 'claude' (default) = Claude Agent SDK; 'hermes' = the generic
  // ACP adapter; 'claude-pty' = the interactive Claude Code TUI embedded in
  // the deck. Main-authoritative like fullPower — AppLayout syncs it.
  deckBrainVendor: import('../../../shared/types').BrainVendor;
  setDeckBrainVendor: (vendor: import('../../../shared/types').BrainVendor) => void;
  /** Whether this session has been through the terminal-brain default
   *  migration. Persisted so the one-shot upgrade cannot re-run and override a
   *  user who picks the SDK brain back AFTER it. See SessionData. */
  deckBrainVendorMigrated: boolean;

  // Whether the deck shows the Channels tab (the human channel UI). Default
  // OFF: the orchestrator is the single interface and channels are its
  // internal wiring (PRD §4.1 — human channel UI frozen); the tab stays
  // available behind this setting as the read-only inspection surface.
  channelsTabVisible: boolean;
  setChannelsTabVisible: (visible: boolean) => void;

  // Whether each pane's tab strip shows the right-aligned action cluster
  // (new terminal / split right / split down / new browser). Default ON —
  // discoverable mouse affordances for the same actions the keyboard already
  // has; hideable for minimal-chrome, keyboard-only setups.
  paneActionsVisible: boolean;
  setPaneActionsVisible: (visible: boolean) => void;

  // Chat presentation of a local Claude Code session (PR #1440). Off by
  // default while it is being tested: markdown coverage is incomplete and
  // the send path is still earning trust. Off hides the Terminal / Chat
  // switch and shows every surface as a terminal, without touching the
  // stored viewMode, so turning it back on restores what was open.
  chatViewEnabled: boolean;
  setChatViewEnabled: (enabled: boolean) => void;
  /**
   * The one-time "Show this as a chat?" question, asked the first time a
   * supported agent starts in a pane: each agent's answer once given, or
   * 'never' (an existing user, who already had the setting, or one who
   * changed it in Settings). Only "Show" turns `chatViewEnabled` on.
   */
  chatViewFirstAsk: ChatViewFirstAsk;
  answerChatViewFirstAsk: (agent: ChatViewAskAgent, answer: 'show' | 'terminal') => void;
  stopChatViewFirstAsk: () => void;

  /**
   * Wall-clock in the titlebar status strip. Default OFF: every OS already
   * draws a clock, and DESIGN.md's fleet-vitals rule ("render only when
   * nonzero — no dead gauges") applies to a reading that never changes meaning.
   * On for the people running wmux full-screen with the taskbar hidden.
   */
  titlebarClockVisible: boolean;
  setTitlebarClockVisible: (visible: boolean) => void;

  /**
   * Keep the memory and CPU chips in the titlebar at every reading. Off by
   * default: they then appear only when memory is worth interrupting for
   * (StatusClock's shouldShowMemoryChip). An explicit opt-in for people who
   * want the gauges on screen all the time.
   */
  titlebarVitalsAlwaysVisible: boolean;
  setTitlebarVitalsAlwaysVisible: (visible: boolean) => void;

  /**
   * EXPERIMENTAL, default OFF: a `+` on the pane's tab strip that adds a
   * SECOND terminal to that pane.
   *
   * #451 removed the discoverable form of this on purpose — one pane = one
   * terminal is the shape wmux recommends, and splitting is the answer to "I
   * want another terminal" (it has two buttons in the cluster already). The
   * capability itself was kept on Ctrl+T, which is now listed in the shortcuts
   * panel. This toggle exists for the people who asked for the button back;
   * turning it on is choosing to break that rule for your own layout, which is
   * why Settings labels it experimental rather than presenting it as a
   * neutral preference.
   */
  paneNewTerminalButton: boolean;
  setPaneNewTerminalButton: (visible: boolean) => void;

  /** EXPERIMENTAL, default OFF: keep xterm scrollback lines outside the
   *  viewport compacted in memory. No Settings row yet (dogfood only). */
  terminalCompactScrollback: boolean;
  setTerminalCompactScrollback: (enabled: boolean) => void;
  /** Where a clicked terminal file path or `file:` link opens: wmux's own
   *  read-only editor / preview tab (default) or the OS default app. */
  terminalOpenFileLinksIn: 'wmux' | 'os';
  setTerminalOpenFileLinksIn: (target: 'wmux' | 'os') => void;
  /** EXPERIMENTAL, default OFF: draw every pane through one shared WebGL
   *  context instead of one context per pane. No Settings row yet. */
  terminalSharedWebgl: boolean;
  setTerminalSharedWebgl: (enabled: boolean) => void;
  /** EXPERIMENTAL, default OFF: build terminals with the wongtty front end
   *  (wongtty/xterm, Rust/WebAssembly) instead of xterm.js. The REQUESTED
   *  engine, saved in session.json; terminalEngine is the one in use. */
  terminalWongtty: boolean;
  setTerminalWongtty: (enabled: boolean) => void;
  /** EXPERIMENTAL, default OFF: let an agent terminal's own title (OSC 0/2)
   *  read as its A2A party name, after the `userName` set by a wmux rename.
   *  Any program writing to that terminal can set the title, so this is the
   *  operator's opt-in to that; while off, no OSC-derived name is used. */
  a2aTerminalNames: boolean;
  setA2aTerminalNames: (enabled: boolean) => void;
  /** The engine every useTerminal pane runs now. Not saved: it starts as
   *  'xterm' and only the engine controller (terminal/wongtty/engineController)
   *  writes it, once wongtty has loaded for an on request. */
  terminalEngine: 'xterm' | 'wongtty';
  setTerminalEngine: (engine: 'xterm' | 'wongtty') => void;
  /** Why wongtty could not load or build a pane, while the switch is on. */
  terminalEngineFailure: { message: string } | null;
  setTerminalEngineFailure: (failure: { message: string } | null) => void;

  // Issue #174: split panes inherit the splitting pane's cwd (default on).
  splitInheritsCwd: boolean;
  setSplitInheritsCwd: (enabled: boolean) => void;

  // #1838: a shell that exits cleanly (code 0) closes its tab (default on).
  closeTabOnShellExit: boolean;
  setCloseTabOnShellExit: (enabled: boolean) => void;

  // #1839: the tab waiting on the close-tab confirm (tab × or the shortcut).
  closeTabConfirm: CloseTabTarget | null;
  /** The OSC 8 link waiting for the user's answer. Never persisted. */
  linkWarning: LinkWarningRequest | null;
  /** Ignored while one is pending, so the URL on screen never changes. */
  showLinkWarning: (request: LinkWarningRequest) => void;
  dismissLinkWarning: () => void;
  requestCloseTab: (target: CloseTabTarget) => void;
  dismissCloseTab: () => void;

  // Idle-clearing of xterm's hidden IME textarea (issue #167, AutoGLM-style
  // voice injectors). Default OFF since v3.1.1: the programmatic wipe is the
  // prime suspect for field-reported IME claim storms that kill keyboard
  // input until the terminal remounts. Applies to newly created terminals.
  imeResidueGuardEnabled: boolean;
  setImeResidueGuardEnabled: (enabled: boolean) => void;

  // Phase 3 (hidden-pane retention, default OFF while dogfooding): hidden
  // panes' PTY output is queued but never parsed; overflowed panes are
  // re-synchronized from the daemon RingBuffer on reveal. Daemon-backed
  // sessions only — the flag is ignored in local PTY mode.
  hiddenPaneRetentionEnabled: boolean;
  setHiddenPaneRetentionEnabled: (enabled: boolean) => void;

  // TASK-9 cold-park (default ON): hidden workspaces idle past a threshold have
  // their terminal components unmounted to reclaim renderer RAM (daemon PTY +
  // store row survive; reveal remounts and replays via the daemon snapshot).
  // The escape hatch for anyone who prefers instant reveals over RAM. Depends on
  // daemon-backed sessions — like retention, it's a no-op in local PTY mode.
  coldParkEnabled: boolean;
  setColdParkEnabled: (enabled: boolean) => void;

  // #1641: draw sixel / iTerm2 (OSC 1337) images inline (default ON). Off
  // disposes the image addon on every terminal.
  inlineImagesEnabled: boolean;
  setInlineImagesEnabled: (enabled: boolean) => void;

  // Ask before opening an OSC 8 link, whose label can hide its address
  // (default ON). Local and remote terminals have separate switches, so
  // dismissing a local warning never silences links another machine prints.
  linkWarningEnabled: boolean;
  setLinkWarningEnabled: (enabled: boolean) => void;
  remoteLinkWarningEnabled: boolean;
  setRemoteLinkWarningEnabled: (enabled: boolean) => void;

  // #1947: a plain left-drag selects text even while the foreground app
  // tracks the mouse (default ON). Read at every mousedown, so a toggle
  // applies to open panes immediately.
  plainDragSelectEnabled: boolean;
  setPlainDragSelectEnabled: (enabled: boolean) => void;

  // #517 browser lightweight mode (default OFF while dogfooding): CPU-throttle
  // embedded browser guests that are effectively invisible (hidden workspace /
  // zoom-hidden / minimized window) and not under automation. CPU-only — does
  // NOT reduce memory. AppLayout mirrors this flag to main on every change.
  browserLightweightMode: boolean;
  setBrowserLightweightMode: (enabled: boolean) => void;

  // #517 slice C (default OFF): additionally DISCARD a guest that stays
  // invisible for several minutes — the <webview> unmounts, its renderer
  // process dies and memory is reclaimed; the page reloads on return.
  // Only effective while browserLightweightMode is also on.
  browserDiscardHidden: boolean;
  setBrowserDiscardHidden: (enabled: boolean) => void;

  // Per-site procedural memory (default ON). What the browser tools learned
  // failed on a domain is volunteered on the next landing there; off, nothing
  // is recorded and nothing is served.
  siteMemoryEnabled: boolean;
  setSiteMemoryEnabled: (enabled: boolean) => void;

  // Site guide pointers (default OFF). On a landing, local notes under
  // <wmuxDir>/site-guides/ that match the page are named by path.
  siteGuidesEnabled: boolean;
  setSiteGuidesEnabled: (enabled: boolean) => void;
  // Persisted marker: site guides were already auto-enabled once for the
  // Chrome backend (siteGuidesAutoEnablePatch), so it never happens again.
  siteGuidesAutoEnabled: boolean;
  setSiteGuidesAutoEnabled: (done: boolean) => void;
  // Non-persisted: the saved session's settings have been applied (or there
  // was no saved session). The boot auto-enable waits for this AND
  // browserBackendHydrated, whichever lands second, so a late session load
  // cannot overwrite the auto-enabled value with the saved one.
  sessionSettingsLoaded: boolean;
  markSessionSettingsLoaded: () => void;
  // Non-persisted: a SAVED session's workspaces were installed this boot, so
  // the workspace ids are the ones on disk. Stays false after a failed or
  // empty load (the tree is then a fresh default workspace). Rides the
  // workspace mirror so main's startup Deck reconcile can refuse to treat
  // every real workspace as an orphan.
  sessionRestored: boolean;
  markSessionRestored: () => void;
  /**
   * The startup session load has finished, whatever it found (a saved
   * session, none at all, or one that failed to load). Unlike
   * `sessionRestored` (true only when saved workspaces came back), this is
   * the point from which the live tree is the real one.
   */
  sessionLoadSettled: boolean;
  markSessionLoadSettled: () => void;

  // #517 backend choice (default 'builtin'). NON-PERSISTED renderer mirror:
  // main owns the authoritative value (userData JSON, read synchronously at
  // boot) and Settings writes it back via IPC. This field exists only so the
  // Settings UI can render the current selection; it is deliberately absent
  // from the SessionData persistence allowlist (buildSessionData/loadSession).
  // AppLayout hydrates it from electronAPI.browser.getBackend() on mount.
  browserBackend: BrowserBackend;
  setBrowserBackend: (backend: BrowserBackend) => void;
  // True once the boot read of main's persisted value has landed (or was
  // skipped — no bridge / older main). Settings disables the control until
  // then, so a user edit can never race the async hydration and be silently
  // overwritten by the stale boot value (codex P2).
  browserBackendHydrated: boolean;
  hydrateBrowserBackend: (backend: BrowserBackend | null) => void;

  // Issue #175: global default starting directory for new terminals.
  // '' = unset → os.homedir() fallback in the spawn layer.
  startupDirectory: string;
  setStartupDirectory: (dir: string) => void;

  scrollbackLines: number;
  setScrollbackLines: (lines: number) => void;

  // Fix 0 — user-facing toggle for scrollback restore behavior.
  // true (default): startup reconciles + reconnects to daemon SessionPipes
  //   so prior session output is restored on every launch.
  // false: startup calls clearAllPtyState and every Terminal mounts fresh.
  //   The daemon still dumps ringBuffers on graceful Quit (no extra RPC to
  //   suppress it), but the renderer never reads them — orphan .buf files
  //   are reaped by cleanOrphanedBuffers on the next launch.
  scrollbackRestoreEnabled: boolean;
  setScrollbackRestoreEnabled: (enabled: boolean) => void;

  // ─── Theme ──────────────────────────────────────────────────────────────
  theme: string;
  /** Applies a theme to the screen. Users' choices go through chooseTheme, which also records the mode's slot. */
  setTheme: (theme: string) => void;
  /** Light, Dark, or System (follow the OS); `theme` is the one it resolves to (themeMode.ts). */
  themeMode: ThemeMode;
  lightTheme: string;
  darkTheme: string;
  /** The user picks a theme: it fills its polarity's slot and shows per the mode. */
  chooseTheme: (theme: string) => void;
  setThemeMode: (mode: ThemeMode) => void;
  /** The OS appearance changed (or was read): in System mode, show the matching slot. */
  followSystemAppearance: (systemDark: boolean) => void;

  // ─── Color inspect mode (PR2 foundation) ─────────────────────────────────
  // Top-level exclusive "point-and-style" mode. The InspectOverlay (separate
  // task) renders while inspectModeActive is true; this slice only owns the
  // state machine + invariants.
  //
  //   inspectModeActive — overlay mounted, hover/click reverse-maps to tokens.
  //   inspectMinimized  — Settings shrinks to a floating bar but stays mounted
  //                       (D-settings); ESC leaves inspect → full Settings.
  //   inspectTargetToken — the token/role a click selected, consumed by the
  //                       editor to scroll/flash the matching TokenRow.
  //
  // Invariants enforced by the actions below:
  //   inspectModeActive ⇒ settingsPanelVisible ∧ inspectMinimized            (D-settings)
  //   inspectModeActive ⇒ ¬commandPaletteVisible ∧ ¬notificationPanelVisible (D-exclusive)
  // Entering any competing modal, or switching workspaces, tears inspect down
  // first so an interrupt cannot leave the state machine half-open.
  inspectModeActive: boolean;
  inspectMinimized: boolean;
  inspectTargetToken: { token: UIThemeTokenKey; role: TokenRole } | null;
  // Set when a click lands on the terminal *area* (D-terminal v1): a single
  // background/foreground slot rather than a UI token. The SettingsPanel (a
  // separate task) reads this to scroll/open the xterm background/foreground
  // editor. Null when no terminal slot is the current inspect target. Reset to
  // null on exit alongside the other inspect fields.
  inspectXtermTarget: 'background' | 'foreground' | null;
  enterInspect: () => void;
  exitInspect: () => void;
  setInspectTarget: (token: UIThemeTokenKey, role: TokenRole) => void;
  setInspectXtermTarget: (target: 'background' | 'foreground' | null) => void;
  // Clear BOTH pending targets (UI token + xterm slot) without leaving inspect.
  // Integration contract: after a click commits a target the overlay yields its
  // capture and the full Settings modal re-expands to edit it; when the user
  // closes that editor we must clear the target so the overlay resumes hover
  // inspection (it stays paused while a target is pending). setInspectTarget can
  // only set a non-null token, so this is the only path back to "no target,
  // still inspecting" — without it a single click strands inspect forever.
  clearInspectTarget: () => void;

  // ─── Layout ────────────────────────────────────────────────────────────
  sidebarPosition: 'left' | 'right';
  setSidebarPosition: (position: 'left' | 'right') => void;

  /** Display-only: lift workspaces whose agent is waiting on the user to the
   *  top of the sidebar list and the mini rail. Off by default — see
   *  components/Sidebar/attentionOrder.ts for why it is opt-in. */
  sidebarAttentionFirst: boolean;
  setSidebarAttentionFirst: (enabled: boolean) => void;

  /** #1481 — how the workspace list is ordered (manual / needs-you-first /
   *  recent activity). `sidebarAttentionFirst` stays in lockstep with the
   *  'attention' mode so its existing readers keep their meaning. */
  sidebarSortMode: SidebarSortMode;
  /** The user picked the sort mode in Settings (kept across the default flip). */
  sidebarSortModeChosen: boolean;
  /** Session-only: this load moved a Manual list to Attention; the sidebar
   *  shows a one-time notice with Undo and clears the flag. */
  sidebarSortMigrated: boolean;
  clearSidebarSortMigrated: () => void;
  /** Workspaces pinned to the top of the sidebar. Always a prefix of
   *  `workspaces` (sidebarLayout.pinnedFirst), so the stored order is pinned-first. */
  sidebarPinnedIds: string[];
  toggleSidebarPin: (workspaceId: string) => void;
  /** Bookmarked workspaces, in the order they were bookmarked. A bookmark is a
   *  mark for the sidebar filter (Bookmarked only); it never moves a row. */
  sidebarBookmarkedIds: string[];
  toggleSidebarBookmark: (workspaceId: string) => void;
  /** Session-only: when a workspace was created, for the new-workspace hold. */
  sidebarNewAt: Record<string, number>;
  /**
   * Session-only: per agent pty, the status + question as the user last saw
   * it (the pane's workspace was on screen). Same entry shape Fleet's
   * last-seen snapshot keeps; drives the sidebar's "changed" dot.
   */
  sidebarSeen: Record<string, SidebarSeenRecord>;
  /** Merge tracker writes and drop records of tabs that no longer exist. */
  markSidebarSeen: (updates: Record<string, SidebarSeenRecord>, removed?: readonly string[]) => void;
  setSidebarSortMode: (mode: SidebarSortMode) => void;

  /** #1481 — expanded sidebar width in px (clamped 220–400, default 264). */
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;

  /** #1481 — owner workspace id → whether its fan-out task group is expanded
   *  by the user. Absent = follow the default (expanded while the owner is
   *  active or a task needs you). */
  sidebarTaskGroupExpanded: Record<string, boolean>;
  setSidebarTaskGroupExpanded: (ownerId: string, expanded: boolean) => void;

  /** Whether a workspace row's hover cluster carries the "Open in File
   *  Explorer" and "Copy session info" buttons. On by default; the row's
   *  context menu keeps its own "Open with" entry either way. */
  sidebarShowExplorerButton: boolean;
  setSidebarShowExplorerButton: (enabled: boolean) => void;
  sidebarShowCopyInfoButton: boolean;
  setSidebarShowCopyInfoButton: (enabled: boolean) => void;

  /** Whether listening port numbers appear in sidebar workspace rows. Default true. */
  sidebarShowPorts: boolean;
  setSidebarShowPorts: (enabled: boolean) => void;

  /** #1326 — show the auto-generated `w<ws>-<pane>` coordinate in the agent
   *  roster's muted trailer for panes that have no explicit label. On by
   *  default so nobody's roster changes without them touching the setting; a
   *  user-set pane label is unaffected either way and always shows. */
  sidebarShowPaneCoordinates: boolean;
  setSidebarShowPaneCoordinates: (enabled: boolean) => void;

  /** Attention blink (2026-10-07): how a row waiting on a question or approval
   *  pulses, the "once + remind" interval, and whether a finished turn pulses
   *  once beside its done dot. Per user, persisted in the session. */
  attentionBlink: AttentionBlinkMode;
  attentionBlinkRemindMs: AttentionRemindMs;
  attentionBlinkFinished: AttentionBlinkFinished;
  setAttentionBlink: (mode: AttentionBlinkMode) => void;
  setAttentionBlinkRemindMs: (ms: AttentionRemindMs) => void;
  setAttentionBlinkFinished: (mode: AttentionBlinkFinished) => void;

  /** Window glass on macOS: how translucent the frame and the sidebar are
   *  over the window material. Per user, persisted in the session. */
  windowGlass: WindowGlassLevel;
  setWindowGlass: (level: WindowGlassLevel) => void;
  /** The current theme's polarity, saved so main can start a glass window in its tone (main/window/windowGlass.ts). */
  windowAppearance: 'dark' | 'light' | null;
  setWindowAppearance: (appearance: 'dark' | 'light') => void;
  /** Windows: the glass level last applied to the window ('off' while the theme blocks glass), saved so main starts the window the same way (main/window/windowGlass.ts). */
  windowGlassEffective: WindowGlassLevel | null;
  setWindowGlassEffective: (level: WindowGlassLevel) => void;

  // ─── Toast / ring notification UI ────────────────────────────────────────
  toastEnabled: boolean;
  setToastEnabled: (enabled: boolean) => void;

  notificationRingEnabled: boolean;
  setNotificationRingEnabled: (enabled: boolean) => void;

  // ─── Notification surface toggles (T5) ───────────────────────────────────
  // Distinct knobs so users can quiet individual surfaces without disabling
  // the underlying notification feature. Saved with the session and restored
  // by loadSession, like notificationRingEnabled (#2294), rather than through
  // the IPC that persists toastEnabled.
  //
  // paneRingEnabled: master gate for the pane border ring animation that
  //   triggers on notifications. When false, NotifyEvents that would normally
  //   light up a pane border are dropped at the renderer dispatch layer.
  // paneFlashEnabled: controls the flash sub-animation on top of the ring.
  //   When false, the ring stays in a static glow rather than pulsing.
  //   Independent of paneRingEnabled — both can be on/off in any combo.
  // taskbarFlashEnabled: gates the Electron window.flashFrame() call from
  //   the main process. The main-side hook (T6) reads this flag through the
  //   notification dispatch payload.
  // notificationSoundChoice: 'default' picks the bundled cue; 'none' suppresses
  //   sound regardless of notificationSoundEnabled. We keep both flags because
  //   the boolean is the "feature gate" while the choice is the "selected cue".
  //   Settings shows both as one Notification sound switch (on = enabled and
  //   not 'none'; turning it on also resets the choice to 'default').
  paneRingEnabled: boolean;
  setPaneRingEnabled: (enabled: boolean) => void;

  paneFlashEnabled: boolean;
  setPaneFlashEnabled: (enabled: boolean) => void;

  // What blinks on a pane whose agent finished (shared/finishedPane.ts).
  finishedPaneMode: FinishedPaneMode;
  setFinishedPaneMode: (mode: FinishedPaneMode) => void;

  // paneGlowOpacity (#949): opacity applied to a pane while it holds the
  //   steady unread glow (.pane-ring-glow). The glow used to hard-code 0.6,
  //   which reads as "the pane is shadowed" and makes an inactive session
  //   hard to monitor. 1 disables the dimming entirely (the border-color
  //   glow stays); 0.6 is the historical look. Clamped to [0.6, 1] — below
  //   0.6 would only make the readability complaint worse. Saved with the
  //   session like paneRingEnabled above; loadSession clamps it the same way.
  paneGlowOpacity: number;
  setPaneGlowOpacity: (opacity: number) => void;

  taskbarFlashEnabled: boolean;
  setTaskbarFlashEnabled: (enabled: boolean) => void;

  // taskbarBadgeEnabled: Windows only — the needs-you count as a taskbar
  //   overlay icon and the running progress state (main/taskbarStatus.ts).
  //   Saved with the session; on by default.
  taskbarBadgeEnabled: boolean;
  setTaskbarBadgeEnabled: (enabled: boolean) => void;

  notificationSoundChoice: 'default' | 'none';
  setNotificationSoundChoice: (choice: 'default' | 'none') => void;

  // ─── Per-category notification mute (#516) ───────────────────────────────
  // The surface toggles above are all-or-nothing across event kinds: quieting
  // subagent chatter meant killing the "awaiting approval" signal too. This
  // list mutes by KIND instead of by surface. Muted categories still land in
  // the notification panel (same data-preservation contract as a muted
  // workspace) — only toast/sound/ring/flash are suppressed.
  // Persisted through SessionData.mutedNotificationCategories.
  mutedNotificationCategories: NotificationCategory[];
  setNotificationCategoryMuted: (category: NotificationCategory, muted: boolean) => void;

  // ─── Claude Code hook integration (Phase 1.5) ────────────────────────────
  // Driven by main process: whenever a hook signal arrives via the
  // wmux-claude-integration plugin, main pushes the updated signal-health
  // snapshot to the renderer (throttled to 1Hz in registerHooksRpc).
  // Renderer-local state lets us display the health card in Settings
  // without a hot RPC round-trip per render.
  //
  // Tri-state derivation in Settings → ClaudeIntegrationSection:
  //   - count === 0 → "Unknown / not yet observed" (plugin not installed,
  //     or installed but no hook fired yet)
  //   - count > 0 && !isStale(24h) → "Detected" (live stats)
  //   - count > 0 && isStale(24h) → "Stale"
  // workspaceMatchRate is a separate dimension: even when the plugin is
  // working, hook fires from outside any wmux workspace bump `missed`
  // without affecting the tri-state.
  hookSignalHealth: {
    total: number;
    count: number;
    p50: number | null;
    p95: number | null;
    lastSignalAt: number | null;
    perAgent: Record<string, number>;
    workspaceMatchRate: { matched: number; missed: number };
  };
  setHookSignalHealth: (health: {
    total: number;
    count: number;
    p50: number | null;
    p95: number | null;
    lastSignalAt: number | null;
    perAgent: Record<string, number>;
    workspaceMatchRate: { matched: number; missed: number };
  }) => void;

  /** User has dismissed the first-run "install wmux-claude-integration"
   *  banner. Persists across sessions via the same persisted-uiSlice
   *  fields pattern (see toastEnabled). */
  hookOnboardingDismissed: boolean;
  setHookOnboardingDismissed: (dismissed: boolean) => void;

  // ─── Phase 2 — Anthropic usage meter ────────────────────────────────────
  // Opt-in. When `anthropicUsageEnabled` flips to true, the renderer sends
  // IPC.USAGE_TOGGLE and main starts the UsagePoller. The poller pushes
  // PollerState snapshots via IPC.USAGE_UPDATE and they land here in
  // `anthropicUsage`. The access token itself is NEVER part of this state —
  // it stays in main process memory during a fetch and is discarded.
  anthropicUsageEnabled: boolean;
  setAnthropicUsageEnabled: (enabled: boolean) => void;
  // Usage-limit pause: when on, a pane that hits its provider's usage limit
  // with no per-pane decision yet is armed to receive a short continue
  // message once the limit resets (useUsageLimitBridge applies it). On by
  // default (owner decision 2026-10-22); a saved choice is kept, and each
  // pane can override it from its limit card.
  usageLimitAutoResume: boolean;
  setUsageLimitAutoResume: (enabled: boolean) => void;
  // #1826: when on, a pane recovered at app start that was running Claude Code
  // gets its resume line typed and submitted instead of only showing the
  // Resume pill. Off by default.
  claudeResumeOnStart: boolean;
  setClaudeResumeOnStart: (enabled: boolean) => void;
  // Settings › Notifications "Open the Inbox on launch": the panel opens once
  // when the main window first shows. Saved with the session; off by default.
  inboxOnLaunch: boolean;
  setInboxOnLaunch: (enabled: boolean) => void;
  anthropicUsage: {
    status:
      | 'idle'
      | 'ok'
      | 'token-missing'
      | 'unauthorized'
      | 'http-error'
      | 'network-error'
      | 'read-error';
    snapshot: {
      sessionPct?: number;
      sessionResetEpochSec?: number;
      weeklyPct?: number;
      weeklyResetEpochSec?: number;
      fetchedAtMs: number;
    } | null;
    lastError: string | null;
    subscriptionType: string | null;
  };
  setAnthropicUsage: (state: {
    status:
      | 'idle'
      | 'ok'
      | 'token-missing'
      | 'unauthorized'
      | 'http-error'
      | 'network-error'
      | 'read-error';
    snapshot: {
      sessionPct?: number;
      sessionResetEpochSec?: number;
      weeklyPct?: number;
      weeklyResetEpochSec?: number;
      fetchedAtMs: number;
    } | null;
    lastError: string | null;
    subscriptionType: string | null;
  }) => void;

  // ─── Multiview ─────────────────────────────────────────────────────────
  /** The group on screen (see utils/multiviewGroups.ts). */
  multiviewIds: string[];
  /** The other groups, each waiting for one of its members to be activated. */
  multiviewSavedGroups: string[][];
  toggleMultiviewWorkspace: (wsId: string) => void;
  // Close-button primitive. Pure removal, never adds. Use this from the tile
  // X button so a stale-event toggle cannot re-add the workspace.
  removeMultiviewWorkspace: (wsId: string) => void;
  clearMultiview: () => void;
  /**
   * Move active-workspace focus to the spatially adjacent multiview tile.
   * No-op unless the multiview grid is actually showing (≥2 members AND the
   * active workspace is one of them — matches AppLayout's render gate). Column
   * count comes from multiviewColumnCount(), the same helper the grid CSS uses,
   * so arrow nav matches what the user sees on screen under every arrangement.
   */
  focusMultiviewDirection: (direction: 'up' | 'down' | 'left' | 'right') => void;
  /** How the multiview grid arranges its tiles. Persisted with the other UI prefs. */
  multiviewArrangement: MultiviewArrangement;
  setMultiviewArrangement: (arrangement: MultiviewArrangement) => void;

  // ─── Sidebar drag-reorder state ────────────────────────────────────────
  // Holds the source index of an in-flight sidebar reorder drag. We can't
  // encode this in dataTransfer because chat composers (Claude Desktop)
  // interpret extra vendor MIMEs or short payloads as attachment hints and
  // silently reject the actual markdown text drop. Keeping reorder state
  // out-of-band lets dataTransfer carry pure text/plain markdown.
  draggedWorkspaceIndex: number | null;
  /** The dragged workspace's id, captured with the index at dragstart. Drops
   *  resolve the source by id: closing a workspace mid-drag shifts indexes. */
  draggedWorkspaceId: string | null;
  setDraggedWorkspaceIndex: (index: number | null) => void;

  // ─── Terminal text-drop trust boundary ────────────────────────────────
  // Browser/Electron DataTransfer text is attacker-controlled across app and
  // web boundaries. Terminal.tsx only accepts text/plain drops while this
  // in-memory flag is set by a wmux-owned drag source (sidebar, surface tabs,
  // or file tree), preserving internal drag-paste without accepting external
  // page/application payloads.
  terminalTextDropDragActive: boolean;
  setTerminalTextDropDragActive: (active: boolean) => void;

  // ─── Custom keybindings ──────────────────────────────────────────────
  customKeybindings: CustomKeybinding[];
  addKeybinding: (kb: Omit<CustomKeybinding, 'id'>) => void;
  updateKeybinding: (id: string, kb: Partial<Omit<CustomKeybinding, 'id'>>) => void;
  removeKeybinding: (id: string) => void;
  /**
   * The user's changes to the built-in shortcuts (Settings → Shortcuts), per
   * action: a concrete combo moves the action there, `null` switches it off
   * (#1152) — the key then reaches the pane like any other terminal byte.
   * Everything that matches keys reads these through effectiveBindings()
   * (shared/keymap.ts), so a change applies to every gate at once (#1455).
   * Persisted in session.json.
   */
  shortcutOverrides: ShortcutOverrides;
  /** Move `action` to `combo`, or switch it off with `null`. */
  setShortcutOverride: (action: ShortcutActionId, combo: string | null) => void;
  /** Put `action` back on its default combo(s). */
  resetShortcut: (action: ShortcutActionId) => void;
  /**
   * True while Settings is recording a key combo. useKeyboard stands down so
   * the chord reaches the recorder instead of running the shortcut it is
   * currently bound to (and being swallowed by it) — otherwise a combo that is
   * already taken could never even be pressed to see the conflict.
   */
  keyCaptureActive: boolean;
  setKeyCaptureActive: (active: boolean) => void;

  // ─── File tree ────────────────────────────────────────────────────────
  fileTreeVisible: boolean;
  toggleFileTree: () => void;
  setFileTreeVisible: (visible: boolean) => void;
  /** File tree column width in px (fileTreeLayout.ts). Clamped on set. */
  fileTreeWidth: number;
  setFileTreeWidth: (width: number) => void;

  // ─── Bots page ─────────────────────────────────────────────────────────
  toggleBotsView: () => void;
  /** The Bots page while the bots are on; otherwise Settings › Bots, where
   *  they are turned on (the page has no rail item while they are off). */
  openBotsPage: () => void;

  // ─── Custom theme ─────────────────────────────────────────────────────
  customThemeColors: CustomThemeColors | null;
  setCustomThemeColors: (colors: CustomThemeColors) => void;
  updateCustomThemeColor: (key: CustomThemeColorKey, value: string) => void;
  // Per-slot xterm color override on top of the chosen preset. Pass null to
  // clear a single slot (it falls back to the preset). Pass clearXtermOverrides
  // to wipe all overrides at once (e.g. "Reset to preset" button).
  setXtermOverride: (key: XtermColorKey, value: string | null) => void;
  clearXtermOverrides: () => void;

  // ─── Auto-update ──────────────────────────────────────────────────────
  autoUpdateEnabled: boolean;
  setAutoUpdateEnabled: (enabled: boolean) => void;

  // ─── Git: refuse commits / pushes / PRs carrying passwords or keys ───
  /** On by default; main holds the live value (main/git/secretGuardSetting.ts). */
  secretGuardEnabled: boolean;
  setSecretGuardEnabled: (enabled: boolean) => void;
  /** Settings › Git safety "Show pull request status"; on by default. Off:
   *  main runs no `gh pr view` (main/metadata/prStatusSetting.ts). */
  prStatusEnabled: boolean;
  setPrStatusEnabled: (enabled: boolean) => void;
  /** Settings › Git safety "Fix cycles before asking you" (#1904): 0 = no cap. */
  prFixCycleCap: number;
  setPrFixCycleCap: (cap: number) => void;
  /** Settings › Git safety "Wait for checks before ready for review" (#1904), minutes: 0 = off. */
  reviewNudgeHoldMinutes: number;
  setReviewNudgeHoldMinutes: (minutes: number) => void;
  /** Settings › Language and updates "Spell check"; on by default
   *  (main/spellcheckSetting.ts). */
  spellcheckEnabled: boolean;
  setSpellcheckEnabled: (enabled: boolean) => void;

  // ─── Git: sibling worktrees that touch the same file ─────────────────
  /** Settings › General; on by default. Main runs the checks (main/git/siblingCollision.ts). */
  siblingCollisionWatch: boolean;
  setSiblingCollisionWatch: (enabled: boolean) => void;
  /** Minutes between checks while two or more siblings are open. */
  siblingCollisionIntervalMin: number;
  setSiblingCollisionIntervalMin: (minutes: number) => void;
  /** Main's latest answer: per pane folder, the siblings it collides with. Not persisted. */
  siblingCollisions: SiblingCollisionSnapshot;
  setSiblingCollisions: (snapshot: SiblingCollisionSnapshot) => void;

  // ─── Keep the computer awake ─────────────────────────────────────────
  /** Main holds the blocker (main/power/sleepPrevention.ts); this is the choice. */
  sleepPreventionMode: SleepPreventionMode;
  setSleepPreventionMode: (mode: SleepPreventionMode) => void;

  // ─── Onboarding ─────────────────────────────────────────────────────
  onboardingActive: boolean;
  onboardingCompleted: boolean;
  startOnboarding: () => void;
  completeOnboarding: () => void;
  skipOnboarding: () => void;

  // ─── First-run wizard / cheat sheet (Plan 1.15 + 1.18) ────────────────
  firstRunCompleted: boolean;
  cheatSheetDismissed: boolean;
  /**
   * One-shot override that re-shows the cheat sheet even when the user has
   * permanently dismissed it. Set by the `?` prefix action; cleared when the
   * overlay is closed. Not persisted in SessionData — purely runtime UI state.
   */
  cheatSheetForceShown: boolean;
  setFirstRunCompleted: (value: boolean) => void;
  setCheatSheetDismissed: (value: boolean) => void;
  setCheatSheetForceShown: (value: boolean) => void;

  // ─── "Star on GitHub" prompt (shared/starPrompt.ts) ───────────────
  /** Persisted via SessionData; local only, never reported anywhere. */
  starPrompt: StarPromptState;
  /** One new agent session a person started (counted by main from the hook path). */
  recordStarPromptAgentSession: () => void;
  /** "Not now" on the sidebar row. */
  dismissStarPrompt: (now: number) => void;
  /** Starred, or the repository page was opened: never ask again. */
  completeStarPrompt: () => void;

  // ─── Prefix mode (tmux-style) ─────────────────────────────────────
  prefixMode: boolean;
  prefixError: string | null;
  setPrefixMode: (active: boolean) => void;
  setPrefixError: (msg: string | null) => void;
  prefixConfig: PrefixConfig;
  setPrefixKey: (keyCode: string) => void;
  setPrefixBinding: (key: string, actionId: string) => void;
  removePrefixBinding: (key: string) => void;
  resetPrefixConfig: () => void;

  // ─── Pane zoom ────────────────────────────────────────────────────
  zoomedPaneId: string | null;
  togglePaneZoom: (paneId: string) => void;

  // ─── Pane drag (#645) ─────────────────────────────────────────────
  // Transient drag feedback, never persisted. The GRIP publishes both; the
  // pane being hovered reads paneDropTarget to draw its own indicator, which
  // is why this lives in the store rather than in the dragging component.
  paneDragSourceId: string | null;
  paneDropTarget: { paneId: string; edge: 'left' | 'right' | 'top' | 'bottom' | null } | null;
  setPaneDragSource: (paneId: string | null) => void;
  setPaneDropTarget: (target: { paneId: string; edge: 'left' | 'right' | 'top' | 'bottom' | null } | null) => void;

  // ─── Tab-move drag (#3547) ────────────────────────────────────────
  // Transient, never persisted. tabMoveDrag.ts owns the dragged tab itself
  // (module state); the store mirrors only what components render from:
  // whether a tab-move drag is live (the webview shield), the workspace the
  // dragged tab came from (the shields cover only that workspace's panes),
  // and the drop indicator the hovered pane draws.
  tabMoveDragActive: boolean;
  tabMoveDragWorkspaceId: string | null;
  setTabMoveDragActive: (active: boolean, workspaceId?: string | null) => void;
  tabMoveDropTarget: TabMoveDropTarget | null;
  setTabMoveDropTarget: (target: TabMoveDropTarget | null) => void;

  // ─── Plugin pane decorations (B-1 ui.pane-decoration) ─────────────
  // paneId → plugin → decoration. Written by the ui.decoratePane RPC push
  // (usePaneDecorationChannel); badge=null payloads delete the entry.
  // Not persisted: plugins re-assert decorations on reconnect.
  pluginPaneDecorations: Record<string, Record<string, { badge: string; tooltip?: string; color?: string }>>;
  setPluginPaneDecoration: (
    plugin: string,
    paneId: string,
    decoration: { badge: string; tooltip?: string; color?: string } | null,
  ) => void;

  // ─── Scrollback bookmarks ─────────────────────────────────────────
  /** ptyId → ids of the xterm markers that hold its scrollback bookmarks
   *  (Ctrl+M); see components/Terminal/scrollbackBookmarks.ts. The markers
   *  themselves stay in their Terminal, never here: immer freezes what the
   *  store holds, and a frozen marker stops tracking its line. */
  terminalBookmarks: Record<string, number[]>;
  addBookmark: (ptyId: string, markerId: number) => void;
  removeBookmark: (ptyId: string, markerId: number) => void;
  /** Replace a pane's bookmark ids in one set (a repaint's carry). */
  setBookmarks: (ptyId: string, markerIds: number[]) => void;
  clearBookmarks: (ptyId: string) => void;

  // ─── Floating pane ────────────────────────────────────────────────
  floatingPaneVisible: boolean;
  floatingPanePtyId: string | null;
  toggleFloatingPane: () => void;
  setFloatingPanePtyId: (ptyId: string) => void;

  // ─── Layout templates ─────────────────────────────────────────────
  layoutTemplates: LayoutTemplate[];
  saveLayoutTemplate: (name: string) => void;
  deleteLayoutTemplate: (id: string) => void;
  applyLayoutTemplate: (templateId: string, workspaceId?: string) => void;
  snapToLayoutTemplate: (templateId: string, workspaceId?: string) => void;

  // ─── Recent terminal commands ─────────────────────────────────────
  recentCommands: string[];
  addRecentCommand: (cmd: string) => void;
  clearRecentCommands: () => void;

}

// ─── Layout template helpers ───────────────────────────────────────────────

export function extractLayout(pane: Pane): LayoutNode {
  if (pane.type === 'leaf') return { type: 'leaf' };
  return {
    type: 'branch',
    direction: pane.direction,
    sizes: pane.sizes ?? pane.children.map(() => 100 / pane.children.length),
    children: pane.children.map(extractLayout),
  };
}

export function buildPaneFromLayout(node: LayoutNode): Pane {
  if (node.type === 'leaf') return createLeafPane();
  const branch: PaneBranch = {
    id: generateId('pane'),
    type: 'branch',
    direction: node.direction,
    sizes: node.sizes,
    children: node.children.map(buildPaneFromLayout),
  };
  return branch;
}

function countLayoutLeaves(node: LayoutNode): number {
  if (node.type === 'leaf') return 1;
  return node.children.reduce((n, c) => n + countLayoutLeaves(c), 0);
}

function collectFirstLeafId(pane: Pane): string {
  if (pane.type === 'leaf') return pane.id;
  return collectFirstLeafId(pane.children[0]);
}

// ─── Inspect-mode teardown helper ────────────────────────────────────────────
// Shared so exitInspect, the exclusive-mode guards, and the workspaceSlice
// switch teardown (D-teardown) all reset the same three fields identically.
// Mutates an immer draft in place — call only inside a set() callback. The
// param is structurally typed (not the full StoreState) so workspaceSlice can
// import and apply it against its own draft without a circular slice import.
export interface InspectStateFields {
  inspectModeActive: boolean;
  inspectMinimized: boolean;
  inspectTargetToken: { token: UIThemeTokenKey; role: TokenRole } | null;
  inspectXtermTarget: 'background' | 'foreground' | null;
}

export function resetInspectState(state: InspectStateFields): void {
  state.inspectModeActive = false;
  state.inspectMinimized = false;
  state.inspectTargetToken = null;
  state.inspectXtermTarget = null;
}

export interface AppRouteFields extends InspectStateFields {
  appRoute: AppRoute;
  fleetViewVisible: boolean;
  schedulesViewOpen: boolean;
  settingsPanelVisible: boolean;
  /** Ends on a page switch: every prefix action works on the panes. */
  prefixMode?: boolean;
  /** The Plugins page's selected row; the connectors route writes it. */
  pluginsSelection?: string | null;
}

/**
 * Swap the sheet to `route` and write the per-page mirror flags. Leaving
 * Settings tears inspect down (inspectModeActive ⇒ settingsPanelVisible).
 * Mutates an immer draft — call only inside a set() callback.
 */
export function applyAppRoute(state: AppRouteFields, route: AppRoute): void {
  // Connectors live on the Plugins page (owner decision 2026-10-21): the old
  // route is a deep link to that page's Connectors row, never a page of its own.
  if (route === 'connectors') {
    route = 'plugins';
    state.pluginsSelection = 'connectors';
  }
  if (route !== 'settings' && state.inspectModeActive) resetInspectState(state);
  if (state.appRoute !== route && state.prefixMode) state.prefixMode = false;
  state.appRoute = route;
  state.fleetViewVisible = route === 'fleet';
  state.schedulesViewOpen = route === 'schedules';
  state.settingsPanelVisible = route === 'settings';
}

/** Leave `route` for Workspaces if it is the current page; otherwise no-op. */
export function leaveAppRoute(state: AppRouteFields, route: AppRoute): void {
  if (state.appRoute === route) applyAppRoute(state, 'workspaces');
}

/**
 * Move focus off `wsId` before it leaves the multiview grid (#752).
 *
 * The render gate gives up unless the active workspace is a member, so dropping
 * the active one used to take every other tile with it — it read as "the window
 * reset". The tile ✕ button compensated in the view; the sidebar's Ctrl+click
 * called the toggle raw and did not. Both go through here now, so they cannot
 * drift apart again.
 *
 * Candidates are filtered to members that still EXIST and are DISTINCT from the
 * one leaving. `setActiveWorkspace` silently ignores an unknown id, so picking a
 * stale one would be a no-op and the grid would close anyway; picking a
 * duplicate of `wsId` would re-activate the very workspace being removed.
 *
 * No handoff when fewer than two members would remain — the group disbands on
 * its own then, and yanking focus would land the user somewhere they never asked
 * for.
 */
function handOffBeforeLeavingGrid(state: StoreState, wsId: string): void {
  if (wsId !== state.activeWorkspaceId) return;
  const workspaces = state.workspaces ?? [];
  const live = state.multiviewIds.filter(
    (id, i, arr) => arr.indexOf(id) === i && workspaces.some((w) => w.id === id),
  );
  if (live.length <= 2) return;
  const i = live.indexOf(wsId);
  if (i < 0) return;
  const next = live[i + 1] ?? live[i - 1];
  // Route through setActiveWorkspace so activation side-effects fire.
  if (next && next !== wsId) state.setActiveWorkspace?.(next);
}

type UISet = Parameters<StateCreator<StoreState, [['zustand/immer', never]], [], UISlice>>[0];
type UIGet = () => StoreState;

function themePrefsOf(state: Pick<UISlice, 'themeMode' | 'lightTheme' | 'darkTheme'>): ThemePrefs {
  return { themeMode: state.themeMode, lightTheme: state.lightTheme as ThemePrefs['lightTheme'], darkTheme: state.darkTheme as ThemePrefs['darkTheme'] };
}

/** Store the theme preferences and show the theme they resolve to. */
function applyThemePrefs(set: UISet, get: UIGet, prefs: ThemePrefs, systemDark: boolean): void {
  document.documentElement.setAttribute('data-theme-mode', prefs.themeMode);
  set((state) => {
    state.themeMode = prefs.themeMode;
    state.lightTheme = prefs.lightTheme;
    state.darkTheme = prefs.darkTheme;
  });
  const theme = resolveThemeMode(prefs, systemDark);
  if (theme !== get().theme) get().setTheme(theme);
}

export const createUISlice: StateCreator<StoreState, [['zustand/immer', never]], [], UISlice> = (set, get) => ({
  // ─── Startup gate (Fix 0) ─────────────────────────────────────────────
  paneGate: 'pending',

  readOnly: false,

  setPaneGate: (gate) => set((state) => {
    state.paneGate = gate;
  }),

  // ─── Sidebar ─────────────────────────────────────────────────────────────
  sidebarVisible: CHROME_PRESET_VALUES.standard.sidebarVisible,

  toggleSidebar: () => set((state) => {
    state.sidebarVisible = !state.sidebarVisible;
  }),

  setSidebarVisible: (visible) => set((state) => {
    state.sidebarVisible = visible;
  }),

  channelDockVisible: CHROME_PRESET_VALUES.standard.channelDockVisible,

  setChannelDockVisible: (visible) => set((state) => {
    state.channelDockVisible = visible;
  }),

  // ─── Notification panel ──────────────────────────────────────────────────
  notificationPanelVisible: false,

  toggleNotificationPanel: () => set((state) => {
    state.notificationPanelVisible = !state.notificationPanelVisible;
    if (state.notificationPanelVisible) {
      state.commandPaletteVisible = false;
      // D-exclusive: opening a competing surface tears inspect down so the
      // top-level state machine can't coexist with another modal.
      if (state.inspectModeActive) resetInspectState(state);
    }
  }),

  setNotificationPanelVisible: (visible) => set((state) => {
    state.notificationPanelVisible = visible;
    if (visible && state.inspectModeActive) resetInspectState(state);
  }),

  notificationPanelStartView: null,

  openNotificationPanelOn: (view) => set((state) => {
    state.notificationPanelStartView = view === 'catchUp' ? 'catchUp' : null;
    state.notificationPanelVisible = true;
    state.commandPaletteVisible = false;
    if (state.inspectModeActive) resetInspectState(state);
  }),

  takeNotificationPanelStartView: () => {
    const view = get().notificationPanelStartView;
    if (view !== null) set((state) => { state.notificationPanelStartView = null; });
    return view;
  },

  // ─── J3 태스크 정리 목록 ──────────────────────────────────────────────────
  worktaskCleanupVisible: false,
  setWorktaskCleanupVisible: (visible) => set((state) => {
    state.worktaskCleanupVisible = visible;
  }),

  // ─── Command palette ─────────────────────────────────────────────────────
  commandPaletteVisible: false,

  toggleCommandPalette: () => set((state) => {
    state.commandPaletteVisible = !state.commandPaletteVisible;
    if (state.commandPaletteVisible) {
      // The palette floats over whichever page is shown; it never navigates.
      state.notificationPanelVisible = false;
      // D-exclusive: opening the palette tears inspect down (no coexistence).
      if (state.inspectModeActive) resetInspectState(state);
    }
  }),

  setCommandPaletteVisible: (visible) => set((state) => {
    state.commandPaletteVisible = visible;
    if (visible && state.inspectModeActive) resetInspectState(state);
  }),

  sidebarFilter: EMPTY_FILTER,
  setSidebarFilter: (filter) => set((state) => {
    state.sidebarFilter = filter;
  }),
  sidebarSearch: '',
  setSidebarSearch: (search) => set((state) => {
    state.sidebarSearch = search;
  }),
  gitPage: initialGitPageState(),
  setGitPage: (patch) => set((state) => {
    Object.assign(state.gitPage, patch);
  }),
  gitMerge: {},
  setGitMerge: (repoKey, active) => set((state) => {
    if (state.gitMerge[repoKey] !== active) state.gitMerge[repoKey] = active;
  }),
  gitDragContext: null,
  setGitDragContext: (ctx) => set((state) => {
    state.gitDragContext = ctx;
  }),
  gitHandoff: null,
  setGitHandoff: (open) => set((state) => {
    state.gitHandoff = open;
  }),

  // ─── Rail route ──────────────────────────────────────────────────────────
  appRoute: 'workspaces',

  setAppRoute: (route) => {
    // Leaving the Bots page with a bot's settings unsaved asks first; the
    // page calls back here once the owner discards them.
    const cur = get();
    if (cur.appRoute === 'bots' && route !== 'bots' && cur.botsLeaveGuard?.(() => get().setAppRoute(route))) return;
    set((state) => {
      if (state.appRoute === route) return;
      applyAppRoute(state, route);
      // A new page is a destination: the overlays that led here step aside.
      state.commandPaletteVisible = false;
      state.notificationPanelVisible = false;
    });
  },
  pluginsSelection: null,
  setPluginsSelection: (selection) => set((state) => { state.pluginsSelection = selection; }),
  togglePluginsView: () => {
    if (get().appRoute === 'plugins') set((state) => { leaveAppRoute(state, 'plugins'); });
    else get().setAppRoute('plugins');
  },

  // ─── Fleet View (S-C1 cockpit) ───────────────────────────────────────────
  fleetViewVisible: false,

  // Fleet is a page: opening it swaps the sheet (applyAppRoute closes the
  // other pages and inspect); closing returns to Workspaces.
  toggleFleetView: () => get().setFleetViewVisible(get().appRoute !== 'fleet'),

  setFleetViewVisible: (visible) => {
    if (visible) get().setAppRoute('fleet');
    else set((state) => { leaveAppRoute(state, 'fleet'); });
  },

  // S-C2 — cockpit tab. Defaults to the agent grid; FleetView resets it on
  // unmount so reopening the cockpit always lands on 'fleet'.
  fleetActiveTab: 'fleet',

  setFleetActiveTab: (tab) => set((state) => {
    state.fleetActiveTab = tab;
  }),


  fleetSortMode: 'attention',

  setFleetSortMode: (mode) => set((state) => {
    state.fleetSortMode = mode;
  }),

  fleetLayout: 'list',

  setFleetLayout: (layout) => set((state) => {
    state.fleetLayout = layout;
  }),

  fleetGroupBy: 'status',

  setFleetGroupBy: (groupBy) => set((state) => {
    state.fleetGroupBy = groupBy;
  }),

  promptCacheTtlMinutes: {},

  setPromptCacheTtlMinutes: (ttl) => set((state) => {
    state.promptCacheTtlMinutes = ttl;
  }),

  fleetIdleExpanded: false,

  setFleetIdleExpanded: (expanded) => set((state) => {
    state.fleetIdleExpanded = expanded;
  }),

  fleetFinishedExpanded: false,

  setFleetFinishedExpanded: (expanded) => set((state) => {
    state.fleetFinishedExpanded = expanded;
  }),

  fleetDeviceFolds: {},

  setFleetDeviceFold: (key, open) => set((state) => {
    state.fleetDeviceFolds[key] = open;
  }),

  fleetFocusReview: false,

  setFleetFocusReview: (focus) => set((state) => {
    state.fleetFocusReview = focus;
  }),

  fleetFocusApprovalKey: null,
  setFleetFocusApprovalKey: (key) => set((state) => {
    state.fleetFocusApprovalKey = key;
  }),

  fleetFocusTask: null,
  setFleetFocusTask: (taskId) => set((state) => {
    state.fleetFocusTask = taskId;
  }),
  openTaskConversation: (taskId) => {
    get().setFleetFocusTask(taskId);
    get().setFleetViewVisible(true);
  },

  fleetLastSeen: null,

  setFleetLastSeen: (statuses, at = Date.now()) => set((state) => {
    const copy: Record<string, FleetSeenEntry> = {};
    for (const [ptyId, entry] of Object.entries(statuses)) copy[ptyId] = { ...entry };
    state.fleetLastSeen = { statuses: copy, at };
  }),

  // ─── Settings panel ──────────────────────────────────────────────────────
  settingsPanelVisible: false,

  // Settings is a page. Leaving it while inspecting tears inspect down in
  // lock-step (inspectModeActive ⇒ settingsPanelVisible) — applyAppRoute.
  toggleSettingsPanel: () => get().setSettingsPanelVisible(get().appRoute !== 'settings'),

  setSettingsPanelVisible: (visible) => {
    if (visible) get().setAppRoute('settings');
    else set((state) => { leaveAppRoute(state, 'settings'); });
  },

  settingsInitialTab: null,
  openSettingsTab: (tab) => {
    set((state) => { state.settingsInitialTab = tab; });
    get().setSettingsPanelVisible(true);
  },
  clearSettingsInitialTab: () => set((state) => { state.settingsInitialTab = null; }),

  // ─── Notification sound ──────────────────────────────────────────────────
  notificationSoundEnabled: true,

  toggleNotificationSound: () => set((state) => {
    state.notificationSoundEnabled = !state.notificationSoundEnabled;
  }),

  setNotificationSoundEnabled: (enabled) => set((state) => {
    state.notificationSoundEnabled = enabled;
  }),

  // ─── Locale / i18n ───────────────────────────────────────────────────────
  locale: 'en',

  setLocale: (locale) => {
    // A language whose table is not loaded yet switches once it is: the UI
    // stays in the current language meanwhile, never English or keys. A
    // newer pick wins over one still loading; a table that fails to load
    // leaves the language as it was.
    const apply = () => {
      // Sync i18n module state immediately (outside immer — pure function call)
      i18nSetLocale(locale);
      set((state) => {
        state.locale = locale;
      });
    };
    if (isLocaleLoaded(locale)) apply();
    else void requestLocale(locale).then((current) => { if (current) apply(); });
  },

  // ─── VI copy mode ─────────────────────────────────────────────────────────
  viCopyModeActive: false,

  setViCopyModeActive: (active) => set((state) => {
    state.viCopyModeActive = active;
  }),

  // ─── Search bar ───────────────────────────────────────────────────────────
  searchBarVisible: false,

  toggleSearchBar: () => set((state) => {
    state.searchBarVisible = !state.searchBarVisible;
  }),

  setSearchBarVisible: (visible) => set((state) => {
    state.searchBarVisible = visible;
  }),

  // ─── Terminal settings ───────────────────────────────────────────────────
  terminalFontSize: 14,

  setTerminalFontSize: (size) => set((state) => {
    state.terminalFontSize = size;
  }),

  // ─── UI scale ─────────────────────────────────────────────────────────────
  // 1 = no zoom; the apply effect (AppLayout) forwards this to main, which
  // clamps it to the supported range before calling setZoomFactor.
  uiScale: 1,

  setUiScale: (scale) => set((state) => {
    state.uiScale = scale;
  }),

  terminalFontFamily: 'Cascadia Code',

  // Sanitize at the trust boundary so the stored value can never carry
  // CSS-injection characters into the xterm fontFamily string. An empty result
  // (name was blank/all-unsafe) falls back to the default so the terminal keeps
  // a valid monospace font. See utils/terminalFont.ts for the threat model.
  setTerminalFontFamily: (family) => set((state) => {
    const safe = sanitizeFontFamily(family);
    state.terminalFontFamily = safe || 'Cascadia Code';
  }),

  terminalCursorStyle: DEFAULT_TERMINAL_CURSOR_STYLE,

  setTerminalCursorStyle: (style) => set((state) => {
    state.terminalCursorStyle = sanitizeTerminalCursorStyle(style);
  }),

  imagePasteMode: DEFAULT_IMAGE_PASTE_MODE,

  setImagePasteMode: (mode) => set((state) => {
    state.imagePasteMode = sanitizeImagePasteMode(mode);
  }),

  defaultShell: 'powershell',

  setDefaultShell: (shell) => {
    set((state) => {
      state.defaultShell = shell;
    });
    // Mirrored to main for its fan-out task pane prediction (pty/defaultShellMirror.ts).
    if (typeof window !== 'undefined') window.electronAPI?.settings?.setDefaultShell?.(shell);
  },

  /**
   * #1103 — which WSL distro `wsl.exe -d <name>` boots when the default
   * terminal is WSL. undefined = the system's default distro (today's
   * behaviour — usually docker-desktop on Docker machines, which is exactly
   * the complaint). Pushed to main on change/boot; main injects the flag at
   * the shell-resolution choke point.
   */
  defaultWslDistro: undefined,

  setDefaultWslDistro: (distro) => set((state) => {
    state.defaultWslDistro = distro ? distro : undefined;
  }),

  deckBrainModel: '',

  setDeckBrainModel: (model) => set((state) => {
    state.deckBrainModel = model;
  }),

  deckBrainEffort: '',

  setDeckBrainEffort: (effort) => set((state) => {
    state.deckBrainEffort = sanitizeClaudeEffort(effort);
  }),

  orchestratorRoleBindings: {},
  tokenProfileShortNames: true,

  setOrchestratorRoleBinding: (role, binding) => set((state) => {
    const key = role.trim();
    if (!key) return;
    const normalized = normalizeRoleBinding(binding);
    if (normalized) {
      state.orchestratorRoleBindings[key] = normalized;
    } else {
      delete state.orchestratorRoleBindings[key];
    }
  }),

  customAgents: [],
  customAgentPickers: [],
  setCustomAgentPickers: (entries) => set((state) => {
    state.customAgentPickers = entries;
  }),

  setCustomAgents: (agents) => set((state) => {
    state.customAgents = agents;
  }),

  deckBrainFullPower: false,

  setDeckBrainFullPower: (enabled) => set((state) => {
    state.deckBrainFullPower = enabled;
  }),

  // The terminal brain is the default orchestrator (owner decision 2026-07-30):
  // it drives the user's OWN claude binary, so it needs no API key and reads
  // its per-workspace CLAUDE.md from disk on every spawn. The SDK brain stays
  // selectable — and is still the automatic fallback when there is no daemon.
  deckBrainVendor: 'claude-pty',

  // A store with no session loaded is a FRESH profile — it starts on the new
  // default and has nothing to migrate. loadSession flips this for a session
  // that predates the migration.
  deckBrainVendorMigrated: true,

  setDeckBrainVendor: (vendor) => set((state) => {
    state.deckBrainVendor = vendor;
    // An explicit pick is exactly what the marker records: from here on the
    // stored vendor is authoritative and must never be re-upgraded.
    state.deckBrainVendorMigrated = true;
  }),

  channelsTabVisible: CHROME_PRESET_VALUES.standard.channelsTabVisible,

  setChannelsTabVisible: (visible) => set((state) => {
    state.channelsTabVisible = visible;
  }),


  paneActionsVisible: CHROME_PRESET_VALUES.standard.paneActionsVisible,

  setPaneActionsVisible: (visible) => set((state) => {
    state.paneActionsVisible = visible;
  }),

  chatViewEnabled: false,

  setChatViewEnabled: (enabled) => set((state) => {
    state.chatViewEnabled = enabled;
  }),

  chatViewFirstAsk: {},

  answerChatViewFirstAsk: (agent, answer) => set((state) => {
    if (state.chatViewFirstAsk === 'never') return;
    state.chatViewFirstAsk = { ...state.chatViewFirstAsk, [agent]: answer };
    if (answer === 'show') state.chatViewEnabled = true;
  }),

  stopChatViewFirstAsk: () => set((state) => {
    state.chatViewFirstAsk = 'never';
  }),

  // Off unless asked for — see the interface note above.
  titlebarClockVisible: false,

  setTitlebarClockVisible: (visible) => set((state) => {
    state.titlebarClockVisible = visible;
  }),

  // Off unless asked for — see the interface note.
  titlebarVitalsAlwaysVisible: false,

  setTitlebarVitalsAlwaysVisible: (visible) => set((state) => {
    state.titlebarVitalsAlwaysVisible = visible;
  }),

  // Off unless asked for — see the interface note.
  paneNewTerminalButton: false,

  setPaneNewTerminalButton: (visible) => set((state) => {
    state.paneNewTerminalButton = visible;
  }),

  terminalOpenFileLinksIn: 'wmux',
  setTerminalOpenFileLinksIn: (target) => set((state) => {
    state.terminalOpenFileLinksIn = target;
  }),

  terminalCompactScrollback: false,
  setTerminalCompactScrollback: (enabled) => set((state) => {
    state.terminalCompactScrollback = enabled;
  }),

  terminalSharedWebgl: false,
  setTerminalSharedWebgl: (enabled) => set((state) => {
    state.terminalSharedWebgl = enabled;
  }),

  terminalWongtty: false,
  setTerminalWongtty: (enabled) => {
    set((state) => {
      state.terminalWongtty = enabled;
    });
    // A quit right after the toggle keeps the new value.
    saveSessionNow();
  },
  a2aTerminalNames: false,
  setA2aTerminalNames: (enabled) => {
    set((state) => {
      state.a2aTerminalNames = enabled;
    });
    // A quit right after the toggle keeps the new value.
    saveSessionNow();
  },
  terminalEngine: 'xterm',
  setTerminalEngine: (engine) => set((state) => {
    state.terminalEngine = engine;
  }),
  terminalEngineFailure: null,
  setTerminalEngineFailure: (failure) => set((state) => {
    state.terminalEngineFailure = failure;
  }),

  splitInheritsCwd: true,

  setSplitInheritsCwd: (enabled) => set((state) => {
    state.splitInheritsCwd = enabled;
  }),

  closeTabOnShellExit: true,

  setCloseTabOnShellExit: (enabled) => set((state) => {
    state.closeTabOnShellExit = enabled;
  }),

  linkWarning: null,

  showLinkWarning: (request) => set((state) => {
    if (!state.linkWarning) state.linkWarning = request;
  }),

  dismissLinkWarning: () => set((state) => {
    state.linkWarning = null;
  }),

  closeTabConfirm: null,

  // A confirm already on screen keeps its tab: a second request must not
  // retarget the dialog under the user's pointer.
  requestCloseTab: (target) => set((state) => {
    if (!state.closeTabConfirm) state.closeTabConfirm = target;
  }),

  dismissCloseTab: () => set((state) => {
    state.closeTabConfirm = null;
  }),

  imeResidueGuardEnabled: false,

  setImeResidueGuardEnabled: (enabled) => set((state) => {
    state.imeResidueGuardEnabled = enabled;
  }),

  // Default ON since the app-weight P0 (2026-07-16): hidden panes queue PTY
  // output without parsing and re-sync from the daemon on reveal. The Settings
  // toggle remains the escape hatch; see retentionMigration.ts for how
  // pre-flip profiles (which persisted the old `false` default) are migrated
  // exactly once.
  hiddenPaneRetentionEnabled: true,

  // TASK-9 cold-park — default ON. Renderer-only view state; the flag itself is
  // persisted with the rest of uiSlice so a user's opt-out survives restart.
  coldParkEnabled: true,

  setColdParkEnabled: (enabled) => set((state) => {
    state.coldParkEnabled = enabled;
  }),

  linkWarningEnabled: true,

  setLinkWarningEnabled: (enabled) => set((state) => {
    state.linkWarningEnabled = enabled;
  }),

  remoteLinkWarningEnabled: true,

  setRemoteLinkWarningEnabled: (enabled) => set((state) => {
    state.remoteLinkWarningEnabled = enabled;
  }),

  inlineImagesEnabled: true,

  setInlineImagesEnabled: (enabled) => set((state) => {
    state.inlineImagesEnabled = enabled;
  }),

  plainDragSelectEnabled: true,

  setPlainDragSelectEnabled: (enabled) => set((state) => {
    state.plainDragSelectEnabled = enabled;
  }),

  setHiddenPaneRetentionEnabled: (enabled) => set((state) => {
    state.hiddenPaneRetentionEnabled = enabled;
    // Explicit user intent — stamp the migration ledger so this choice is
    // never overridden by the one-shot default-flip migration (covers the
    // fresh-install case where loadSession never ran a migration).
    markRetentionMigrationDone();
  }),

  // #517 — ship OFF, flip after Windows dogfood proves the automation-lease
  // path holds (a default-ON lease gap would be a silent blank-screenshot
  // regression, #353).
  browserLightweightMode: false,

  setBrowserLightweightMode: (enabled) => set((state) => {
    state.browserLightweightMode = enabled;
  }),

  browserDiscardHidden: false,

  setBrowserDiscardHidden: (enabled) => set((state) => {
    state.browserDiscardHidden = enabled;
  }),

  // Default ON: the feature only ever records what already went wrong, and a
  // default-off memory is one nobody discovers.
  siteMemoryEnabled: true,

  setSiteMemoryEnabled: (enabled) => set((state) => {
    state.siteMemoryEnabled = enabled;
  }),

  // Default OFF: it reads user files on every landing, so it is opt-in.
  siteGuidesEnabled: false,

  setSiteGuidesEnabled: (enabled) => set((state) => {
    state.siteGuidesEnabled = enabled;
  }),

  siteGuidesAutoEnabled: false,

  setSiteGuidesAutoEnabled: (done) => set((state) => {
    state.siteGuidesAutoEnabled = done;
  }),

  sessionSettingsLoaded: false,

  sessionRestored: false,

  markSessionRestored: () => set((state) => {
    state.sessionRestored = true;
  }),

  sessionLoadSettled: false,

  markSessionLoadSettled: () => set((state) => {
    state.sessionLoadSettled = true;
  }),

  markSessionSettingsLoaded: () => set((state) => {
    state.sessionSettingsLoaded = true;
    if (state.browserBackendHydrated) Object.assign(state, siteGuidesAutoEnablePatch(state));
  }),

  // #517 backend choice — mirror of main's authoritative value. Read
  // synchronously at module load (readInitialBrowserBackend) so it is correct
  // before the first render; AppLayout's async hydration is a fallback/refresh.
  browserBackend: INITIAL_BROWSER_BACKEND.backend,

  setBrowserBackend: (backend) => set((state) => {
    state.browserBackend = backend;
    // Before the session lands, loadSession would overwrite the patched values
    // with the saved ones; it runs the rule itself once it has applied them.
    if (backend === 'chrome' && state.sessionSettingsLoaded) {
      Object.assign(state, siteGuidesAutoEnablePatch(state));
    }
  }),

  browserBackendHydrated: INITIAL_BROWSER_BACKEND.hydrated,

  // One-shot boot hydration: applies main's persisted value (null = nothing to
  // hydrate, e.g. jsdom or an older main) and unlocks the Settings control.
  hydrateBrowserBackend: (backend) => set((state) => {
    if (backend !== null) state.browserBackend = backend;
    state.browserBackendHydrated = true;
    if (state.sessionSettingsLoaded) Object.assign(state, siteGuidesAutoEnablePatch(state));
  }),

  startupDirectory: '',

  setStartupDirectory: (dir) => set((state) => {
    state.startupDirectory = dir.trim();
  }),

  scrollbackLines: 10000,

  setScrollbackLines: (lines) => set((state) => {
    state.scrollbackLines = lines;
  }),

  scrollbackRestoreEnabled: true,

  setScrollbackRestoreEnabled: (enabled) => set((state) => {
    state.scrollbackRestoreEnabled = enabled;
  }),

  // ─── Theme ──────────────────────────────────────────────────────────────
  // Default = the tint look (owner decision 2026-10-03); persisted choices
  // in session.json are untouched, so a saved theme stays.
  theme: 'tint',

  setTheme: (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    if (theme === 'custom') {
      const colors = get().customThemeColors ?? DEFAULT_CUSTOM_THEME;
      applyCustomCssVars(colors);
    } else {
      clearCustomCssVars();
    }
    set((state) => {
      state.theme = theme;
    });
  },

  // Fresh sessions keep today's look: Dark mode on the default theme, with
  // the light default ready (themeMode.ts migrates saved sessions the same way).
  themeMode: 'dark',
  lightTheme: 'paper',
  darkTheme: 'tint',

  chooseTheme: (theme) => {
    const state = get();
    const prefs = pickTheme(themePrefsOf(state), theme as ThemePrefs['lightTheme'], themePolarity(theme, state.customThemeColors ?? DEFAULT_CUSTOM_THEME));
    applyThemePrefs(set, get, prefs, systemPrefersDark());
  },

  setThemeMode: (mode) => {
    applyThemePrefs(set, get, { ...themePrefsOf(get()), themeMode: mode }, systemPrefersDark());
  },

  followSystemAppearance: (systemDark) => {
    if (get().themeMode !== 'system') return;
    applyThemePrefs(set, get, themePrefsOf(get()), systemDark);
  },

  // ─── Color inspect mode (PR2 foundation) ─────────────────────────────────
  inspectModeActive: false,
  inspectMinimized: false,
  inspectTargetToken: null,
  inspectXtermTarget: null,

  enterInspect: () => {
    // D-builtin: live color edits are a silent no-op unless theme==='custom'
    // (applyCustomCssVars gates on it). When entering from a built-in theme we
    // seed a custom palette from the current built-in and switch to it FIRST,
    // before flipping the mode on, so the very first click already paints.
    // setCustomThemeColors + setTheme are run outside the immer draft because
    // they perform DOM side-effects (applyCustomCssVars / data-theme attr).
    const currentTheme = get().theme;
    if (currentTheme !== 'custom') {
      const seedId: BuiltinThemeId = currentTheme in UI_THEME_TOKENS
        ? (currentTheme as BuiltinThemeId)
        : 'catppuccin-mocha';
      get().setCustomThemeColors(builtinToCustom(seedId));
      get().chooseTheme('custom');
    }
    set((state) => {
      state.inspectModeActive = true;
      state.inspectMinimized = true;   // Settings shrinks to a floating bar.
      applyAppRoute(state, 'settings'); // ...but stays mounted (D-settings).
      // D-exclusive: inspect is the top-level mode — close competing surfaces.
      state.commandPaletteVisible = false;
      state.notificationPanelVisible = false;
    });
  },

  exitInspect: () => set((state) => {
    // Leave inspect only — settingsPanelVisible stays true so ESC/done returns
    // the user to the full Settings panel rather than closing it (D-settings).
    resetInspectState(state);
  }),

  setInspectTarget: (token, role) => set((state) => {
    state.inspectTargetToken = { token, role };
    // A UI-token target and a terminal-slot target are mutually exclusive —
    // picking a token clears any pending xterm slot so the editor opens exactly
    // one section.
    state.inspectXtermTarget = null;
  }),

  setInspectXtermTarget: (target) => set((state) => {
    state.inspectXtermTarget = target;
    // Symmetric to setInspectTarget: choosing a terminal slot clears the UI
    // token target so only the xterm background/foreground editor opens.
    if (target !== null) state.inspectTargetToken = null;
  }),

  clearInspectTarget: () => set((state) => {
    // Drop both pending targets but stay in inspect — the overlay resumes hover
    // (overlayShouldCapture goes back to true) so the user can keep picking.
    // Deliberately does NOT touch inspectModeActive / inspectMinimized /
    // settingsPanelVisible; only exitInspect tears the mode down.
    state.inspectTargetToken = null;
    state.inspectXtermTarget = null;
  }),

  // ─── Layout ────────────────────────────────────────────────────────────
  sidebarPosition: 'left',

  setSidebarPosition: (position) => set((state) => {
    state.sidebarPosition = position;
  }),

  sidebarAttentionFirst: false,

  setSidebarAttentionFirst: (enabled) => set((state) => {
    state.sidebarAttentionFirst = enabled;
    state.sidebarSortMode = enabled ? 'attention' : 'manual';
    state.sidebarSortModeChosen = true;
  }),

  sidebarSortMode: 'manual',
  sidebarSortModeChosen: false,
  sidebarSortMigrated: false,
  clearSidebarSortMigrated: () => set((state) => { state.sidebarSortMigrated = false; }),
  sidebarPinnedIds: [],
  toggleSidebarPin: (workspaceId) => set((state) => {
    if (!workspaceId) return;
    // A nested task cannot be pinned (it has no top-level slot): refuse
    // rather than pin-then-unpin, which would still move the row.
    if (!state.sidebarPinnedIds.includes(workspaceId) && isNestedTask(state, workspaceId)) return;
    const r = togglePinned(state.workspaces, state.sidebarPinnedIds, workspaceId);
    if (!r) return;
    state.workspaces = r.items;
    state.sidebarPinnedIds = r.pinnedIds;
  }),
  sidebarBookmarkedIds: [],
  toggleSidebarBookmark: (workspaceId) => set((state) => {
    if (state.sidebarBookmarkedIds.includes(workspaceId)) {
      state.sidebarBookmarkedIds = state.sidebarBookmarkedIds.filter((id) => id !== workspaceId);
      return;
    }
    // Only a live workspace can be bookmarked.
    if (!state.workspaces.some((w) => w.id === workspaceId)) return;
    state.sidebarBookmarkedIds = [...state.sidebarBookmarkedIds, workspaceId];
  }),
  sidebarNewAt: {},
  sidebarSeen: {},
  markSidebarSeen: (updates, removed = []) => set((state) => {
    for (const [ptyId, rec] of Object.entries(updates)) {
      state.sidebarSeen[ptyId] = {
        entry: rec.entry.question ? { status: rec.entry.status, question: rec.entry.question } : { status: rec.entry.status },
        rev: rec.rev,
        seenRev: rec.seenRev,
      };
    }
    for (const ptyId of removed) delete state.sidebarSeen[ptyId];
  }),

  setSidebarSortMode: (mode) => set((state) => {
    state.sidebarSortMode = mode;
    state.sidebarSortModeChosen = true;
    state.sidebarAttentionFirst = mode === 'attention';
  }),

  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,

  setSidebarWidth: (width) => set((state) => {
    state.sidebarWidth = clampSidebarWidth(width);
  }),

  sidebarTaskGroupExpanded: {},

  setSidebarTaskGroupExpanded: (ownerId, expanded) => set((state) => {
    if (!ownerId) return;
    state.sidebarTaskGroupExpanded[ownerId] = expanded;
  }),

  sidebarShowExplorerButton: true,

  setSidebarShowExplorerButton: (enabled) => set((state) => {
    state.sidebarShowExplorerButton = enabled;
  }),

  sidebarShowCopyInfoButton: true,

  setSidebarShowCopyInfoButton: (enabled) => set((state) => {
    state.sidebarShowCopyInfoButton = enabled;
  }),

  sidebarShowPorts: true,

  setSidebarShowPorts: (enabled) => set((state) => {
    state.sidebarShowPorts = enabled;
  }),

  sidebarShowPaneCoordinates: true,

  setSidebarShowPaneCoordinates: (enabled) => set((state) => {
    state.sidebarShowPaneCoordinates = enabled;
  }),

  attentionBlink: DEFAULT_ATTENTION_BLINK,
  attentionBlinkRemindMs: DEFAULT_ATTENTION_REMIND_MS,
  attentionBlinkFinished: DEFAULT_ATTENTION_BLINK_FINISHED,
  setAttentionBlink: (mode) => set((state) => { state.attentionBlink = mode; }),
  setAttentionBlinkRemindMs: (ms) => set((state) => { state.attentionBlinkRemindMs = ms; }),
  setAttentionBlinkFinished: (mode) => set((state) => { state.attentionBlinkFinished = mode; }),

  windowGlass: DEFAULT_WINDOW_GLASS,
  setWindowGlass: (level) => {
    document.documentElement.setAttribute('data-glass-level', level);
    set((state) => { state.windowGlass = level; });
  },
  windowAppearance: null,
  setWindowAppearance: (appearance) => {
    if (get().windowAppearance === appearance) return;
    set((state) => { state.windowAppearance = appearance; });
  },
  windowGlassEffective: null,
  setWindowGlassEffective: (level) => {
    if (get().windowGlassEffective === level) return;
    set((state) => { state.windowGlassEffective = level; });
  },

  // ─── Toast / ring notification UI ────────────────────────────────────────
  toastEnabled: true,

  setToastEnabled: (enabled) => {
    window.electronAPI.settings.setToastEnabled(enabled);
    set((state) => {
      state.toastEnabled = enabled;
    });
  },

  notificationRingEnabled: true,

  setNotificationRingEnabled: (enabled) => set((state) => {
    state.notificationRingEnabled = enabled;
  }),

  // ─── Notification surface toggles (T5) ───────────────────────────────────
  paneRingEnabled: true,

  setPaneRingEnabled: (enabled) => set((state) => {
    state.paneRingEnabled = enabled;
  }),

  paneFlashEnabled: true,

  setPaneFlashEnabled: (enabled) => set((state) => {
    state.paneFlashEnabled = enabled;
  }),

  finishedPaneMode: DEFAULT_FINISHED_PANE,

  setFinishedPaneMode: (mode) => set((state) => { state.finishedPaneMode = mode; }),

  paneGlowOpacity: 0.6,

  setPaneGlowOpacity: (opacity) => set((state) => {
    // Clamp instead of reject: the slider is the only writer today, but a
    // future caller (or a corrupt restore) must not be able to push the pane
    // below the historical dim or above full opacity.
    state.paneGlowOpacity = Math.min(1, Math.max(0.6, opacity));
  }),

  taskbarFlashEnabled: true,

  setTaskbarFlashEnabled: (enabled) => set((state) => {
    state.taskbarFlashEnabled = enabled;
  }),

  taskbarBadgeEnabled: true,

  setTaskbarBadgeEnabled: (enabled) => set((state) => {
    state.taskbarBadgeEnabled = enabled;
  }),

  notificationSoundChoice: 'default',

  setNotificationSoundChoice: (choice) => set((state) => {
    state.notificationSoundChoice = choice;
  }),

  // ─── Per-category notification mute (#516) ───────────────────────────────
  // Defaults to nothing muted: every category is loud until the user says
  // otherwise, so an upgrade never silently drops a signal they had before.
  mutedNotificationCategories: [],

  setNotificationCategoryMuted: (category, muted) => {
    const current = get().mutedNotificationCategories;
    const has = current.includes(category);
    if (muted === has) return;
    const next = muted ? [...current, category] : current.filter((c) => c !== category);
    // Mirror to main so the no-renderer toast fallback honors the mute too
    // (dispatchNotification → isCategoryMuted). Same pattern as toastEnabled.
    window.electronAPI.settings.setMutedNotificationCategories(next);
    set((state) => {
      state.mutedNotificationCategories = next;
    });
  },

  // ─── Claude Code hook integration (Phase 1.5) ────────────────────────────
  hookSignalHealth: {
    total: 0,
    count: 0,
    p50: null,
    p95: null,
    lastSignalAt: null,
    perAgent: {},
    workspaceMatchRate: { matched: 0, missed: 0 },
  },

  setHookSignalHealth: (health) => set((state) => {
    state.hookSignalHealth = health;
  }),

  hookOnboardingDismissed: false,

  setHookOnboardingDismissed: (dismissed) => set((state) => {
    state.hookOnboardingDismissed = dismissed;
  }),

  // ─── Phase 2 — Anthropic usage meter ────────────────────────────────────
  usageLimitAutoResume: true,
  setUsageLimitAutoResume: (enabled) => set((state) => {
    state.usageLimitAutoResume = enabled;
  }),
  claudeResumeOnStart: false,
  setClaudeResumeOnStart: (enabled) => set((state) => {
    state.claudeResumeOnStart = enabled;
  }),
  inboxOnLaunch: false,
  setInboxOnLaunch: (enabled) => set((state) => {
    state.inboxOnLaunch = enabled;
  }),
  anthropicUsageEnabled: false,
  setAnthropicUsageEnabled: (enabled) => {
    // Sync to main so the poller starts/stops. The IPC send is fire-and-
    // forget; main acknowledges via the next USAGE_UPDATE push.
    window.electronAPI.usage.setEnabled(enabled);
    set((state) => {
      state.anthropicUsageEnabled = enabled;
    });
  },
  anthropicUsage: {
    status: 'idle',
    snapshot: null,
    lastError: null,
    subscriptionType: null,
  },
  setAnthropicUsage: (next) => set((state) => {
    state.anthropicUsage = next;
  }),

  // ─── Multiview ─────────────────────────────────────────────────────────
  multiviewIds: [] as string[],
  multiviewSavedGroups: [] as string[][],

  multiviewArrangement: 'auto' as MultiviewArrangement,

  setMultiviewArrangement: (arrangement) => set((state) => {
    state.multiviewArrangement = arrangement;
  }),

  toggleMultiviewWorkspace: (wsId) => {
    handOffBeforeLeavingGrid(get(), wsId);
    set((state) => {
    // A grid the active workspace is not in is not on screen: save it as a
    // group first, so Ctrl+clicking one of its members from outside takes
    // that member into a new group with the active workspace (as a member of
    // any other saved group would be) instead of removing it from the hidden grid.
    if (!state.multiviewIds.includes(state.activeWorkspaceId)) {
      saveCurrentMultiviewGroup(state);
    }
    const idx = state.multiviewIds.indexOf(wsId);
    if (idx >= 0) {
      state.multiviewIds.splice(idx, 1);
    } else {
      // Seed with active when starting fresh, OR when a previously saved group
      // is still around but the user has navigated away from it (active is not
      // a member). The second case appears as "Ctrl-click does nothing" because
      // AppLayout gates the grid on active ∈ multiviewIds — without reseeding,
      // the new id gets appended to the stale group and the grid stays hidden.
      // The group that was on screen is saved, not dropped: a workspace in no
      // group starts another one (multiview groups).
      if (!state.multiviewIds.includes(state.activeWorkspaceId)) {
        promoteMultiviewGroup(state, state.activeWorkspaceId);
      }
      if (state.multiviewIds.length === 0 || !state.multiviewIds.includes(state.activeWorkspaceId)) {
        saveCurrentMultiviewGroup(state);
        state.multiviewIds = [state.activeWorkspaceId];
      }
      // A workspace is in one group at a time: joining this one leaves its old one.
      leaveSavedMultiviewGroups(state, wsId);
      if (!state.multiviewIds.includes(wsId)) {
        state.multiviewIds.push(wsId);
      }
      // Cold-park (TASK-9): a workspace joining the multiview grid becomes
      // visible — un-park it synchronously so the tile renders live this frame.
      // Guarded for tests that mount uiSlice without the workspaceSlice maps.
      if (state.parkedWorkspaceIds && state.lastVisibleAt) {
        for (const id of state.multiviewIds) {
          if (state.parkedWorkspaceIds[id]) delete state.parkedWorkspaceIds[id];
          if (state.lastVisibleAt[id] !== undefined) delete state.lastVisibleAt[id];
        }
      }
    }
    // If only 1 or 0 left, clear multiview
    if (state.multiviewIds.length <= 1) {
      state.multiviewIds = [];
    }
    // #1086 — the grid IS the local viewport, so ANY Ctrl+click on it is a
    // local-view action even though this one never assigns activeWorkspaceId
    // (which is why activateLocalWorkspace cannot cover this site). Applied to
    // the whole action rather than the join branch alone: leaving the grid, and
    // collapsing it by un-picking the last partner, land the user on the local
    // active workspace just as much as joining does, and a rule that fires on
    // some Ctrl+clicks but not others is the drift this PR is removing.
    // Guarded for stores mounted without the remote slice.
    clearRemoteSelection(state);
    });
  },

  removeMultiviewWorkspace: (wsId) => {
    handOffBeforeLeavingGrid(get(), wsId);
    set((state) => {
    const idx = state.multiviewIds.indexOf(wsId);
    if (idx < 0) return; // no-op on non-members
    state.multiviewIds.splice(idx, 1);
    // Same auto-clear rule as toggleMultiviewWorkspace: ≤1 left → collapse.
    if (state.multiviewIds.length <= 1) {
      state.multiviewIds = [];
    }
    });
  },

  clearMultiview: () => set((state) => {
    state.multiviewIds = [];
  }),

  focusMultiviewDirection: (direction) => {
    const state = get();
    // Walk the SAME list the grid renders. removeWorkspace splices the
    // workspace without pruning multiviewIds, so a closed member lingers as an
    // id with no workspace; WorkspaceViewport filters those out before laying
    // out tracks. Walking the unfiltered list would count a tile that isn't on
    // screen — every arrow past the ghost lands one tile off — and could hand
    // activeWorkspaceId to a workspace that no longer exists.
    const ids = state.multiviewIds.filter((id) => state.workspaces.some((w) => w.id === id));
    // Only meaningful when the grid is actually rendered (matches AppLayout's
    // gate: ≥2 members AND the active workspace is one of them).
    if (ids.length < 2) return;
    const idx = ids.indexOf(state.activeWorkspaceId);
    if (idx < 0) return;
    // Same helper the grid CSS reads — see utils/multiviewGrid.ts.
    const cols = multiviewColumnCount(ids.length, state.multiviewArrangement);
    const col = idx % cols;
    let target = -1;
    switch (direction) {
      case 'left': if (col > 0) target = idx - 1; break;
      case 'right': if (col < cols - 1 && idx + 1 < ids.length) target = idx + 1; break;
      case 'up': if (idx - cols >= 0) target = idx - cols; break;
      case 'down': if (idx + cols < ids.length) target = idx + cols; break;
    }
    if (target >= 0 && target < ids.length) {
      // Route through setActiveWorkspace so notification auto-read and any
      // other activation side-effects fire — never mutate activeWorkspaceId
      // directly here.
      state.setActiveWorkspace(ids[target]);
    }
  },

  draggedWorkspaceIndex: null as number | null,
  draggedWorkspaceId: null as string | null,
  setDraggedWorkspaceIndex: (index) => set((state) => {
    state.draggedWorkspaceIndex = index;
    state.draggedWorkspaceId = index === null ? null : state.workspaces[index]?.id ?? null;
  }),

  terminalTextDropDragActive: false,
  setTerminalTextDropDragActive: (active) => set((state) => {
    state.terminalTextDropDragActive = active;
  }),

  // ─── Custom keybindings ──────────────────────────────────────────────
  // Seed from the shared factory (single source of truth shared with the
  // workspaceSlice load-merge). Pass the current platform so macOS gets the
  // Ctrl+7 default — F7-based combos are swallowed by macOS (media keys /
  // the ^F7 system shortcut). The `typeof
  // window` guard keeps the store constructable in the node test env where
  // `window` is undefined (platform → undefined → F7 fallback); a bare `window`
  // reference would throw ReferenceError. Deep-copy each entry so the factory
  // output can never be mutated through store state.
  customKeybindings: buildDefaultCustomKeybindings(
    typeof window !== 'undefined' ? window.electronAPI?.platform : undefined,
  ).map((kb) => ({ ...kb })),

  addKeybinding: (kb) => set((state) => {
    state.customKeybindings.push({
      id: generateId('kb'),
      ...kb,
    });
  }),

  updateKeybinding: (id, updates) => set((state) => {
    const idx = state.customKeybindings.findIndex((k) => k.id === id);
    if (idx !== -1) Object.assign(state.customKeybindings[idx], updates);
  }),

  removeKeybinding: (id) => set((state) => {
    state.customKeybindings = state.customKeybindings.filter((k) => k.id !== id);
  }),

  shortcutOverrides: {},

  setShortcutOverride: (action, combo) => set((state) => {
    // Same whitelist the session loader applies (configurable actions, valid
    // combos) — anything else would have no Settings row to undo it from,
    // and would silently revert on the next load anyway.
    const next = sanitizeShortcutOverrides({ ...state.shortcutOverrides, [action]: combo });
    if (!(action in next)) return;
    state.shortcutOverrides = next;
  }),

  keyCaptureActive: false,
  setKeyCaptureActive: (active) => set((state) => {
    state.keyCaptureActive = active;
  }),

  resetShortcut: (action) => set((state) => {
    if (!(action in state.shortcutOverrides)) return;
    const next = { ...state.shortcutOverrides };
    delete next[action];
    state.shortcutOverrides = next;
  }),

  // ─── File tree ────────────────────────────────────────────────────────
  fileTreeVisible: false,

  toggleFileTree: () => set((state) => {
    state.fileTreeVisible = !state.fileTreeVisible;
  }),

  setFileTreeVisible: (visible) => set((state) => {
    state.fileTreeVisible = visible;
  }),

  fileTreeWidth: FILE_TREE_DEFAULT_WIDTH,

  setFileTreeWidth: (width) => set((state) => {
    state.fileTreeWidth = clampFileTreeWidth(width);
  }),

  // ─── Bots page ─────────────────────────────────────────────────────────
  // Opens the Bots rail page and, pressed there, returns to Workspaces.
  toggleBotsView: () => {
    if (get().appRoute === 'bots') {
      if (get().botsLeaveGuard?.(() => get().toggleBotsView())) return;
      set((state) => { leaveAppRoute(state, 'bots'); });
    }
    else get().openBotsPage();
  },
  openBotsPage: () => {
    if (get().roomStatus?.enabled) get().setAppRoute('bots');
    // Settings › Bots (FACTORY_SETTINGS_TAB in components/Bots/botsAddBot.ts).
    else get().openSettingsTab('factory');
  },

  // ─── Custom theme ─────────────────────────────────────────────────────
  customThemeColors: null,

  setCustomThemeColors: (colors) => {
    // Normalize through migrator so legacy callers (e.g. external code passing
    // a 37-field object) still work; idempotent on new shape.
    const normalized = migrateCustomThemeColors(colors);
    set((state) => { state.customThemeColors = normalized; });
    if (get().theme === 'custom') {
      applyCustomCssVars(normalized);
    }
  },

  updateCustomThemeColor: (key, value) => {
    set((state) => {
      if (!state.customThemeColors) {
        state.customThemeColors = { ...DEFAULT_CUSTOM_THEME };
      }
      (state.customThemeColors as unknown as Record<string, string>)[key] = value;
    });
    if (get().theme === 'custom') {
      const colors = get().customThemeColors;
      if (colors) applyCustomCssVars(colors);
    }
  },

  setXtermOverride: (key, value) => {
    set((state) => {
      if (!state.customThemeColors) {
        state.customThemeColors = { ...DEFAULT_CUSTOM_THEME };
      }
      const overrides = { ...(state.customThemeColors.xtermOverrides ?? {}) };
      if (value === null || value === '') {
        delete overrides[key];
      } else {
        overrides[key] = value;
      }
      // Drop the field entirely when empty so persisted state stays clean.
      state.customThemeColors.xtermOverrides = Object.keys(overrides).length > 0 ? overrides : undefined;
    });
    // Note: xterm theme changes are picked up by useTerminal's effect — no
    // CSS-var application needed here.
  },

  clearXtermOverrides: () => {
    set((state) => {
      if (state.customThemeColors) {
        state.customThemeColors.xtermOverrides = undefined;
      }
    });
  },

  // ─── Auto-update ──────────────────────────────────────────────────────
  autoUpdateEnabled: true,

  setAutoUpdateEnabled: (enabled) => set((state) => {
    state.autoUpdateEnabled = enabled;
  }),

  // ─── Git: secret guard ─────────────────────────────────────────────────
  secretGuardEnabled: true,

  prStatusEnabled: true,
  setPrStatusEnabled: (enabled) => set((state) => {
    state.prStatusEnabled = enabled;
  }),
  prFixCycleCap: PR_FIX_CYCLE_CAP_DEFAULT,
  setPrFixCycleCap: (cap) => set((state) => {
    state.prFixCycleCap = clampPrFixCycleCap(cap);
  }),
  reviewNudgeHoldMinutes: REVIEW_NUDGE_HOLD_MINUTES_DEFAULT,
  setReviewNudgeHoldMinutes: (minutes) => set((state) => {
    state.reviewNudgeHoldMinutes = clampReviewNudgeHoldMinutes(minutes);
  }),
  spellcheckEnabled: true,
  setSpellcheckEnabled: (enabled) => set((state) => {
    state.spellcheckEnabled = enabled;
  }),

  setSecretGuardEnabled: (enabled) => set((state) => {
    state.secretGuardEnabled = enabled;
  }),

  // ─── Git: sibling collision watch ──────────────────────────────────────
  siblingCollisionWatch: true,
  setSiblingCollisionWatch: (enabled) => set((state) => {
    state.siblingCollisionWatch = enabled;
  }),
  siblingCollisionIntervalMin: SIBLING_COLLISION_DEFAULT_INTERVAL_MIN,
  setSiblingCollisionIntervalMin: (minutes) => set((state) => {
    if ((SIBLING_COLLISION_INTERVAL_CHOICES_MIN as readonly number[]).includes(minutes)) state.siblingCollisionIntervalMin = minutes;
  }),
  siblingCollisions: EMPTY_SIBLING_COLLISIONS,
  setSiblingCollisions: (snapshot) => set((state) => {
    state.siblingCollisions = snapshot;
  }),

  // ─── Keep the computer awake ─────────────────────────────────────────
  sleepPreventionMode: DEFAULT_SLEEP_PREVENTION_MODE,

  setSleepPreventionMode: (mode) => set((state) => {
    state.sleepPreventionMode = mode;
  }),

  // ─── Onboarding ─────────────────────────────────────────────────────
  onboardingActive: false,
  onboardingCompleted: false,

  startOnboarding: () => set((state) => {
    state.onboardingActive = true;
  }),

  completeOnboarding: () => set((state) => {
    state.onboardingActive = false;
    state.onboardingCompleted = true;
  }),

  skipOnboarding: () => set((state) => {
    state.onboardingActive = false;
    state.onboardingCompleted = true;
  }),

  // ─── First-run wizard / cheat sheet (Plan 1.15 + 1.18) ────────────────
  // Mirrors onboardingCompleted: simple boolean flags persisted via SessionData.
  // workspaceSlice.loadSession reads these back; AppLayout.buildSessionData
  // (T8a) writes them out alongside other UI prefs.
  firstRunCompleted: false,
  cheatSheetDismissed: false,
  cheatSheetForceShown: false,

  setFirstRunCompleted: (value) => set((state) => {
    state.firstRunCompleted = value;
  }),

  setCheatSheetDismissed: (value) => set((state) => {
    state.cheatSheetDismissed = value;
  }),

  setCheatSheetForceShown: (value) => set((state) => {
    state.cheatSheetForceShown = value;
  }),

  // ─── "Star on GitHub" prompt ──────────────────────────────────────
  // The default stamps firstSeenAt at store creation, which is right for a
  // first launch; loadSession replaces it with the saved state (or a fresh one
  // at load time for a session from before this feature).
  starPrompt: initialStarPromptState(Date.now()),

  recordStarPromptAgentSession: () => set((state) => {
    const next = recordStarPromptAgentSession(state.starPrompt);
    if (next !== state.starPrompt) state.starPrompt = next;
  }),

  dismissStarPrompt: (now) => set((state) => {
    state.starPrompt = dismissStarPrompt(state.starPrompt, now);
  }),

  completeStarPrompt: () => set((state) => {
    const next = completeStarPrompt(state.starPrompt);
    if (next !== state.starPrompt) state.starPrompt = next;
  }),

  // ─── Prefix mode (tmux-style) ─────────────────────────────────────
  prefixMode: false,
  prefixError: null,

  setPrefixMode: (active) => set((state) => {
    state.prefixMode = active;
    if (!active) state.prefixError = null;
  }),

  setPrefixError: (msg) => set((state) => {
    state.prefixError = msg;
  }),

  // Deep-copy bindings so the module-level DEFAULT_PREFIX_CONFIG.bindings map
  // is never shared by reference with store state (matches resetPrefixConfig).
  prefixConfig: { ...DEFAULT_PREFIX_CONFIG, bindings: { ...DEFAULT_PREFIX_CONFIG.bindings } },

  setPrefixKey: (keyCode) => set((state) => {
    state.prefixConfig.key = keyCode;
  }),

  setPrefixBinding: (key, actionId) => set((state) => {
    state.prefixConfig.bindings[key] = actionId;
  }),

  removePrefixBinding: (key) => set((state) => {
    delete state.prefixConfig.bindings[key];
  }),

  resetPrefixConfig: () => set((state) => {
    state.prefixConfig = { ...DEFAULT_PREFIX_CONFIG, bindings: { ...DEFAULT_PREFIX_CONFIG.bindings } };
  }),

  // ─── Pane zoom ────────────────────────────────────────────────────
  zoomedPaneId: null,

  togglePaneZoom: (paneId) => set((state) => {
    state.zoomedPaneId = state.zoomedPaneId === paneId ? null : paneId;
  }),

  // ─── Pane drag (#645) ─────────────────────────────────────────────
  paneDragSourceId: null,
  paneDropTarget: null,

  setPaneDragSource: (paneId) => set((state) => {
    state.paneDragSourceId = paneId;
  }),

  setPaneDropTarget: (target) => set((state) => {
    state.paneDropTarget = target;
  }),

  // ─── Tab-move drag (#3547) ────────────────────────────────────────
  tabMoveDragActive: false,
  tabMoveDragWorkspaceId: null,
  setTabMoveDragActive: (active, workspaceId = null) => set((state) => {
    state.tabMoveDragActive = active;
    state.tabMoveDragWorkspaceId = active ? workspaceId : null;
  }),
  tabMoveDropTarget: null,
  setTabMoveDropTarget: (target) => set((state) => {
    state.tabMoveDropTarget = target;
  }),

  // ─── Plugin pane decorations (B-1 ui.pane-decoration) ─────────────
  pluginPaneDecorations: {},

  setPluginPaneDecoration: (plugin, paneId, decoration) => set((state) => {
    if (decoration === null) {
      const forPane = state.pluginPaneDecorations[paneId];
      if (!forPane) return;
      delete forPane[plugin];
      if (Object.keys(forPane).length === 0) {
        delete state.pluginPaneDecorations[paneId];
      }
      return;
    }
    // Defense-in-depth cap (main already validates paneId against the live
    // pane tree, but a renderer-side bound means a bug there can't grow this
    // store without limit): at most MAX_DECORATED_PANES_PER_PLUGIN distinct
    // panes decorated by one plugin. New panes past the cap are dropped;
    // updates to already-decorated panes always apply.
    const MAX_DECORATED_PANES_PER_PLUGIN = 64;
    if (!state.pluginPaneDecorations[paneId]?.[plugin]) {
      let count = 0;
      for (const byPlugin of Object.values(state.pluginPaneDecorations)) {
        if (byPlugin[plugin]) count++;
      }
      if (count >= MAX_DECORATED_PANES_PER_PLUGIN) return;
    }
    if (!state.pluginPaneDecorations[paneId]) {
      state.pluginPaneDecorations[paneId] = {};
    }
    state.pluginPaneDecorations[paneId][plugin] = decoration;
  }),

  // ─── Scrollback bookmarks ─────────────────────────────────────────
  terminalBookmarks: {},

  addBookmark: (ptyId, markerId) => set((state) => {
    if (!state.terminalBookmarks[ptyId]) {
      state.terminalBookmarks[ptyId] = [];
    }
    state.terminalBookmarks[ptyId].push(markerId);
  }),

  removeBookmark: (ptyId, markerId) => set((state) => {
    if (!state.terminalBookmarks[ptyId]?.includes(markerId)) return;
    const ids = state.terminalBookmarks[ptyId].filter((id) => id !== markerId);
    if (ids.length > 0) state.terminalBookmarks[ptyId] = ids;
    else delete state.terminalBookmarks[ptyId];
  }),

  setBookmarks: (ptyId, markerIds) => set((state) => {
    if (markerIds.length > 0) state.terminalBookmarks[ptyId] = markerIds;
    else delete state.terminalBookmarks[ptyId];
  }),

  clearBookmarks: (ptyId) => set((state) => {
    delete state.terminalBookmarks[ptyId];
  }),

  // ─── Floating pane ────────────────────────────────────────────────
  floatingPaneVisible: false,
  floatingPanePtyId: null,

  toggleFloatingPane: () => set((state) => {
    state.floatingPaneVisible = !state.floatingPaneVisible;
  }),

  setFloatingPanePtyId: (ptyId) => set((state) => {
    state.floatingPanePtyId = ptyId;
  }),

  // ─── Layout templates ─────────────────────────────────────────────
  layoutTemplates: [...BUILTIN_TEMPLATES],

  saveLayoutTemplate: (name) => set((state) => {
    const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
    if (!ws) return;
    const tree = extractLayout(ws.rootPane);
    const template: LayoutTemplate = {
      id: generateId('tmpl'),
      name: name.trim(),
      tree,
    };
    state.layoutTemplates.push(template);
  }),

  deleteLayoutTemplate: (id) => set((state) => {
    const tmpl = state.layoutTemplates.find((t) => t.id === id);
    if (!tmpl || tmpl.builtin) return;
    state.layoutTemplates = state.layoutTemplates.filter((t) => t.id !== id);
  }),

  applyLayoutTemplate: (templateId, workspaceId) => {
    let blockedAtCap: { count: number; stashed: number } | null = null;
    set((state) => {
    const targetWsId = workspaceId || state.activeWorkspaceId;
    const ws = state.workspaces.find((w) => w.id === targetWsId);
    if (!ws) return;
    const tmpl = state.layoutTemplates.find((t) => t.id === templateId);
    if (!tmpl) return;
    const newRoot = buildPaneFromLayout(tmpl.tree);
    // #977 — a template replaces the VISIBLE tree; stashed panes survive it.
    // So the cap has to count them (a template applied over 18 stashed panes
    // would otherwise blow straight past 20), and ordinals have to continue
    // past the highest one the workspace still owns. Restarting at 1 here
    // would hand a new pane the auto name of a stashed one — and that name is
    // the A2A address, so the collision routes messages to the wrong agent.
    const ownedOrdinal = getWorkspaceLeafPanes(ws).reduce((m, l) => Math.max(m, l.ordinal ?? 0), 0);
    const stashedCount = (ws.stashedPanes ?? []).length;
    if (stashedCount + collectLeafIds(newRoot).length > MAX_PANES_PER_WORKSPACE) {
      blockedAtCap = { count: MAX_PANES_PER_WORKSPACE, stashed: stashedCount };
      return;
    }
    ws.nextPaneOrdinal = assignPaneOrdinals(newRoot, ownedOrdinal + 1);
    ws.rootPane = newRoot;
    ws.activePaneId = collectFirstLeafId(newRoot);
    state.zoomedPaneId = null;
    });
    if (blockedAtCap) {
      const cap = blockedAtCap as { count: number; stashed: number };
      get().pushToast({
        message: t('pane.maxLeavesReachedWithStash', { count: cap.count, stashed: cap.stashed }),
        level: 'warn',
      });
    }
  },

  /**
   * #1237 — snap the EXISTING panes into a template's arrangement.
   *
   * `applyLayoutTemplate` replaces the tree with fresh empty leaves (the old
   * PTYs die); this is its non-destructive counterpart: running sessions keep
   * their pane identities and merely change position. Existing leaves map onto
   * the template's slots in tree order (top-left to bottom-right), so the
   * spatial reading the user has stays put.
   *
   * Surplus handling, in tree order — the trailing panes are the surplus:
   *   - an EMPTY pane is discarded: it holds no session, so there is nothing
   *     to preserve and nothing the stash could replay;
   *   - a stashable pane is stashed (same contract as `stashPane`: daemon
   *     connection required — without the ring its bytes would be lost);
   *   - anything else (editor/diff/git tabs) refuses the whole snap. Losing
   *     unsaved edits is exactly what this feature exists not to do.
   *
   * Deficit handling: fresh empty leaves, ordinals continuing past the
   * workspace high-water (the same collision rule #977 gave apply).
   */
  snapToLayoutTemplate: (templateId, workspaceId) => {
    type SnapBlock =
      | { key: 'cap'; count: number; stashed: number }
      | { key: 'daemon'; count: number }
      | { key: 'surface'; name: string; type: string };
    let blocked: SnapBlock | null = null;
    let stashedSurplus = 0;
    // Plain values captured INSIDE the producer for the post-transaction
    // publishes (drafts must not escape set()).
    let stashedEvent: { wsId: string; paneIds: string[] } | null = null;
    let focusedEvent: { wsId: string; newPaneId: string; previousPaneId: string } | null = null;
    let templateName = '';
    set((state) => {
      const targetWsId = workspaceId || state.activeWorkspaceId;
      const ws = state.workspaces.find((w) => w.id === targetWsId);
      if (!ws) return;
      const tmpl = state.layoutTemplates.find((t) => t.id === templateId);
      if (!tmpl) return;
      templateName = tmpl.name;
      const visible = getLeafPanes(ws.rootPane);
      const slotCount = countLayoutLeaves(tmpl.tree);
      const surplus = visible.length > slotCount ? visible.slice(slotCount) : [];
      const toStash = surplus.filter((p) => p.surfaces.length > 0);

      // Cap: every pane the workspace owns afterwards must fit. Surplus panes
      // that get stashed still count (#977), discarded empties do not.
      const stashedCount = (ws.stashedPanes ?? []).length;
      if (slotCount + stashedCount + toStash.length > MAX_PANES_PER_WORKSPACE) {
        blocked = { key: 'cap', count: MAX_PANES_PER_WORKSPACE, stashed: stashedCount };
        return;
      }

      // Refusals BEFORE any mutation — a half-snapped tree would be the one
      // outcome worse than no snap.
      if (toStash.length > 0) {
        if (!isDaemonModeActive()) {
          blocked = { key: 'daemon', count: toStash.length };
          return;
        }
        for (const p of toStash) {
          const allowed = canStashPaneSurfaces(p);
          if (!allowed.ok) {
            blocked = {
              key: 'surface',
              // The name the pane header shows — a renamed pane is not
              // findable by its auto name.
              name: paneDisplayName(
                state.paneLabel[p.id],
                computePaneAutoName(ws.wsOrdinal ?? 0, p.ordinal ?? 0),
              ),
              type: allowed.reason === 'surface' ? allowed.surfaceType : 'empty',
            };
            return;
          }
        }
      }

      // Reuse in tree order, then fill any deficit with fresh leaves whose
      // ordinals continue past the high-water (visible + stashed).
      const queue = visible.slice(0, Math.min(visible.length, slotCount));
      const ownedOrdinal = getWorkspaceLeafPanes(ws).reduce((m, l) => Math.max(m, l.ordinal ?? 0), 0);
      // Never below the monotonic counter splitPane advances: the surviving
      // panes keep their numbers, so lowering it would let the next new pane
      // recycle a closed pane's ordinal (and with it its A2A address).
      let nextOrdinal = Math.max(ws.nextPaneOrdinal ?? 0, ownedOrdinal + 1);
      const build = (node: LayoutNode): Pane => {
        if (node.type === 'leaf') {
          const existing = queue.shift();
          if (existing) return existing;
          return createLeafPane(undefined, nextOrdinal++);
        }
        const branch: PaneBranch = {
          id: generateId('pane'),
          type: 'branch',
          direction: node.direction,
          sizes: node.sizes,
          children: node.children.map(build),
        };
        return branch;
      };
      const newRoot = build(tmpl.tree);
      ws.nextPaneOrdinal = nextOrdinal;

      if (toStash.length > 0) {
        // No `origin`: the topology is being replaced wholesale, so a neighbour
        // anchor would describe a split that no longer exists. Unstash falls
        // back to "next to the active pane", which is honest here.
        if (!ws.stashedPanes) ws.stashedPanes = [];
        const now = Date.now();
        for (const p of toStash) ws.stashedPanes.push({ pane: p, stashedAt: now });
        stashedSurplus = toStash.length;
        // Captured for the events.poll contract below (stashPane's rule): a
        // pane leaving the default listing is always explained by an event.
        stashedEvent = { wsId: ws.id, paneIds: toStash.map((p) => p.id) };
      }

      if (!collectLeafIds(newRoot).includes(ws.activePaneId)) {
        focusedEvent = { wsId: ws.id, newPaneId: collectFirstLeafId(newRoot), previousPaneId: ws.activePaneId };
        ws.activePaneId = focusedEvent.newPaneId;
      }
      // A zoom pinned to a pane in the SNAPPED workspace is invalidated by the
      // re-layout; one pinned elsewhere must survive (another multiview tile, or
      // the foreground during a background snap). Checked against the OLD tree,
      // which still holds every pane that was on screen — stashed ones included.
      if (state.zoomedPaneId !== null && findPane(ws.rootPane, state.zoomedPaneId)) {
        state.zoomedPaneId = null;
      }
      ws.rootPane = newRoot;
    });
    if (stashedEvent) {
      const ev = stashedEvent as { wsId: string; paneIds: string[] };
      for (const paneId of ev.paneIds) publishPaneStashed(ev.wsId, paneId);
      // The tree+stash mutation otherwise rides the 5s autosave — a snap
      // followed by an immediate quit must not come back half-applied.
      saveSessionNow();
    }
    if (focusedEvent) {
      const ev = focusedEvent as { wsId: string; newPaneId: string; previousPaneId: string };
      publishPaneFocused(ev.wsId, ev.newPaneId, ev.previousPaneId);
    }
    if (blocked) {
      const b = blocked as SnapBlock;
      if (b.key === 'cap') {
        get().pushToast({
          message: t('pane.maxLeavesReachedWithStash', { count: b.count, stashed: b.stashed }),
          level: 'warn',
        });
      } else if (b.key === 'daemon') {
        get().pushToast({
          message: t('pane.snapNoDaemon', { count: b.count }),
          level: 'warn',
        });
      } else {
        get().pushToast({
          message: t('pane.snapBlockedSurface', { name: b.name, type: b.type }),
          level: 'warn',
        });
      }
    } else if (stashedSurplus > 0) {
      get().pushToast({
        message: t('pane.snapStashedSurplus', { name: templateName, count: stashedSurplus }),
        level: 'info',
      });
    }
  },

  // ─── Recent terminal commands ─────────────────────────────────────
  recentCommands: [],

  addRecentCommand: (cmd) => set((state) => {
    const idx = state.recentCommands.indexOf(cmd);
    if (idx >= 0) state.recentCommands.splice(idx, 1);
    state.recentCommands.push(cmd);
    if (state.recentCommands.length > 100) state.recentCommands.shift();
  }),

  clearRecentCommands: () => set((state) => {
    state.recentCommands = [];
  }),

});
