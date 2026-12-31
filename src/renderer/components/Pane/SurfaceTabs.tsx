import { useRef, useState, useEffect, useMemo, useCallback, type ReactNode } from 'react';
import type { AgentStatus, Surface, Workspace } from '../../../shared/types';
import { useT } from '../../hooks/useT';
import { displayCombo } from '../../../shared/keymap';
import { useShortcutLabel, withShortcut } from '../../utils/shortcutLabel';
import { useDaemonModeActive } from '../../hooks/useDaemonMode';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { surfaceAttentionStatus } from '../../stores/selectors/fleet';
import { tokenAttrs } from '../../themes';
import UsageLimitChip from './UsageLimitChip';
import AgentStallChip from './AgentStallChip';
import ProviderWaitChip from './ProviderWaitChip';
import PaneTreePausedChip from './PaneTreePausedChip';
import SiblingCollisionChip from './SiblingCollisionChip';
import PaneFenceChip from './PaneFenceChip';
import HandChip from './HandChip';
import HeldDeliveryChip from './HeldDeliveryChip';
import { openHandDialog } from '../Bots/HandDialog';
import { setTabWorkerFence } from '../../utils/paneFence';
import { computePaneAutoName, paneDisplayName, paneLabelRejectionKey, paneTag } from '../../utils/paneNaming';
import { startTabDrag, endTabDrag } from './tabDragSource';
import { useTabStripDrop } from './tabStripDrop';
import { findPane, getLeafPanes } from '../../../shared/paneUtils';
import { getMoveRefusal, getSurfaceOwnRefusal, surfaceStrip, type MoveRefusal, type MoveTarget } from '../../stores/slices/moveSurfaceRefusal';
import { moveRefusalMessage, requestMoveSurface } from '../../utils/moveSurface';
import PaneDragGrip from './PaneDragGrip';
import { FOCUS_RING } from '../focusRing';
import { HIT_TARGET_24 } from '../hitArea';
import { IconSplitRight, IconSplitDown, IconBrowser, IconExternalLink, IconEyeOff, IconPencil, IconGrid, IconComputer, IconLock, IconBellOff, IconBell, IconCornerUpLeft, IconHash, IconRobot } from '../icons';
import { isPrivateBrowserSurface } from '../../../shared/privateBrowser';
import { BrowserAgentTabMark } from '../Browser/BrowserAgentControls';
import { LOCAL_PC_ID, isShadowWorkspaceId } from '../../../shared/pcRail';
import A2aLinkDialog from '../Remote/A2aLinkDialog';
import A2aShareDialog from '../Remote/A2aShareDialog';
import { displayPath } from '../../utils/displayPath';
import { workspaceColorHex } from '../../../shared/workspaceColors';
import { readRemoteSpawnedBy } from '../../utils/remoteSpawnedBy';
import PaneActionsMenu, { PANE_ACTIONS_MENU_WIDTH, type PaneActionItem } from './PaneActionsMenu';
import { PANE_BROWSER_PROFILE_KEY, usePaneChromeProfileMenu } from './usePaneChromeProfileMenu';
import { usePaneBrowserPolicyMenu } from './usePaneBrowserPolicyMenu';
import { PANE_CONTINUE_ACCOUNT_KEY, usePaneContinueOnAccount } from './usePaneContinueOnAccount';
import { usePaneClaudeRewind } from './usePaneClaudeRewind';
import ContinueInAgentDialog, { PANE_CONTINUE_IN_AGENT_KEY, usePaneContinueInAgent } from './ContinueInAgentDialog';
import BrowserPolicyDialog from './BrowserPolicyDialog';
import {
  bindingEnforcesModel, bindingEnforcesSkipPermissions, bindingSkipPermissionsFlag, type RoleBinding,
} from '../../../shared/orchestratorRole';
import type { CustomAgent } from '../../../shared/customAgents';
import { paneHeaderTailGap } from './paneChrome';
import { RENAME_ACTIVE_TAB_EVENT } from '../../utils/commandActions';
import { isTerminalSurfaceType } from './surfaceKinds';
import { ComputerUseDot } from '../shared/ComputerUseDots';
import { chatTabLabel, useChatTabLabels } from '../ChatV2/status';
import { useShowsChatV2 } from '../ChatV2/ChatSurface';

export { isTerminalSurfaceType };

/**
 * D2 — may this pane display a "role-enforced launch" badge?
 *
 * Both halves are load-bearing and neither is obvious at the call site, which is
 * why this is a named predicate rather than an inline `&&`:
 *  - the binding must REALLY put the model or the skip-permissions flag on the
 *    launch (bindingEnforcesModel / bindingEnforcesSkipPermissions). A
 *    model-only binding, or one naming an agent whose `--model` grammar wmux has
 *    not verified, is stored and shown in Settings but never applied — badging it
 *    would tell the operator a pane is pinned to a model while the launch goes
 *    out on the default. A role that skips permission prompts is badged even
 *    without a model (#1681): that is the launch an operator most needs to see.
 *  - the surface must be a terminal, since nothing else launches an agent.
 *
 * The name predates the skip half; the badge is still the "enforced model"
 * badge in the header width arithmetic (paneHeaderExtraChromeWidth).
 */
export function showsEnforcedModelBadge(opts: {
  binding: RoleBinding | undefined;
  surfaceType: string | undefined;
  /** The operator's custom agents: a role bound to one pins its model too. */
  customAgents?: readonly CustomAgent[];
}): boolean {
  return (bindingEnforcesModel(opts.binding, opts.customAgents) || bindingEnforcesSkipPermissions(opts.binding))
    && isTerminalSurfaceType(opts.surfaceType);
}

/** Rendered width (px) of the pane-action half of the cluster (split / browser /
 *  stash / zoom).
 *  Deterministic because every child is fixed-size. Tracing the markup below
 *  (split-right, split-down, new-browser, stash, zoom):
 *    outer div  border-l 1 + pl-1 4 ................................. 5
 *    5 × w-6 buttons (24 each) ..................................... 120
 *    4 × gap-0.5 (2 each, between the 5 flex children) ............... 8
 *    zoom wrapper  ml-0.5 2 + border-l 1 + pl-1 4 ................... 7
 *    outer div  pr-0.5 2 ............................................. 2
 *                                                             total = 142
 *  (The button gaps + the wrapper's own ml-0.5 both apply between the browser
 *  button and the divider — flex `gap` and `margin` stack.) Exported so
 *  Pane.tsx can offset the absolute supervision badge just left of the cluster
 *  instead of hardcoding a magic pixel guess. Keep in sync with the cluster
 *  markup below if the button count, padding, or divider spacing changes.
 *
 *  The tab-strip `+` is NOT part of this cluster and does not affect the
 *  width: it is opt-in (see the note at its render site) and lives on the
 *  left, with the tabs. */
export const PANE_ACTIONS_CLUSTER_WIDTH = 142;

/** Key of the main-menu item that opens the "Move tab to pane" submenu. */
const MOVE_TAB_TO_PANE_KEY = 'move-tab-to-pane';

/** The move refusals the tab menu shows while it is closed: none. */
const NO_MOVE_REFUSALS: readonly [MoveRefusal | null, MoveRefusal | null, MoveRefusal | null] = [null, null, null];
/** The move-to-pane submenu's rows while it is closed (a stable reference for useShallow). */
const NO_MOVE_TO_PANE_ROWS: ReadonlyArray<string | null> = [];

/** Pane menu entries a shadow workspace leaves out: its layout belongs to the
 *  host, so no split, no new pane and (by the `snap-` prefix) no layout snap. */
// 'mute-notifications': a shadow pane's notifications come from the remote
// host's own path, which never reads this pane's mute flag.
// The move-tab entries (#3547) reshape the layout too, so they go with split.
const HIDDEN_ON_SHADOW: ReadonlySet<string> = new Set(['split-right', 'split-down', 'move-tab-right', 'move-tab-down', MOVE_TAB_TO_PANE_KEY, 'new-remote', 'split-right-remote', 'split-down-remote', 'mute-notifications', 'share-remote-pane', PANE_CONTINUE_IN_AGENT_KEY, 'worker-fence', 'hand-to-bot']);

/** Rendered width (px) of the COLLAPSED cluster: the ⋮ trigger alone, which
 *  opens the same actions as a vertical menu. Same outer box as the full
 *  cluster, one child instead of five and no zoom divider:
 *    outer div  border-l 1 + pl-1 4 ................................. 5
 *    1 × w-6 button ................................................ 24
 *    outer div  pr-0.5 2 ............................................. 2
 *                                                    overflow total = 31 */
export const PANE_ACTIONS_OVERFLOW_WIDTH = 31;

/** How the pane header renders its actions.
 *  - `full`     — the five-button cluster.
 *  - `overflow` — one ⋮ that opens them as a vertical menu.
 *  - `none`     — the "hide pane actions" setting: no cluster, no ⋮; the
 *                 hover-revealed corner ⤢ is all that's left. Never produced
 *                 by width (see paneActionsMode). */
export type PaneActionsMode = 'full' | 'overflow' | 'none';

/** Cluster width for the current chrome matrix. The agent verbs went back to
 *  the bottom toolbar (2026-08-18), so the cluster is the action half only. */
export function paneClusterWidth(opts: { mode: PaneActionsMode }): number {
  if (opts.mode === 'full') return PANE_ACTIONS_CLUSTER_WIDTH;
  if (opts.mode === 'overflow') return PANE_ACTIONS_OVERFLOW_WIDTH;
  return 0;
}

/** The narrowest tab strip that still says which pane you are looking at: the
 *  coordinate, a truncated title, and the ✕. Below this the strip is not small,
 *  it is absent — flex-1 min-w-0 collapses it to nothing and the header becomes
 *  100% buttons, 0% identity. */
export const MIN_TAB_STRIP_WIDTH = 80;

/**
 * The pane width at which the full action cluster stops being affordable.
 *
 * Derived, never a second hardcoded number: the cluster is fixed-width and
 * shrink-0, so every pixel below this comes out of the tab strip.
 */
export const PANE_ACTIONS_MIN_PANE_WIDTH = PANE_ACTIONS_CLUSTER_WIDTH + MIN_TAB_STRIP_WIDTH;

/**
 * How a pane of `width` should render its actions.
 *
 * ONE width threshold, two modes: at PANE_ACTIONS_MIN_PANE_WIDTH and above the
 * full cluster shows, anything narrower gets the ⋮. The sub-222px band is
 * reachable, not theoretical: a 1536px screen with the deck open gives the
 * grid ~996px, so a five-way horizontal split lands at ~199px, and the resize
 * handles go lower still (Panel minSize is 10%). Dropping actions there took
 * them away exactly when a crowded layout needs stash and zoom most, and one
 * of them — "add a browser tab to THIS pane" — had no other entry point at
 * all: the palette's Open Browser passes forceNew, which splits off another
 * pane and makes the cramped layout worse.
 *
 * The ⋮ never collapses by width. Below ~111px it does eat into
 * MIN_TAB_STRIP_WIDTH, but the strip scrolls (overflow-x-auto), so the
 * identity it protects stays reachable — while the menu holds the only ways
 * OUT of a pane that narrow (zoom, stash). An earlier cut dropped the ⋮ there
 * too, which hid the exit precisely where it was needed; `none` is the
 * Settings toggle's mode alone, never a width verdict.
 *
 * `null` means "not measured yet" and answers `full`: most panes are wide, and
 * assuming otherwise would flash collapsed chrome on every mount. A measured
 * 0 is a genuinely hidden pane (a background workspace), which also keeps the
 * cluster so it is correct the instant it becomes visible.
 */
export function paneActionsMode(
  width: number | null,
  /** Width of the OTHER shrink-0 chrome this header is carrying — the view
   *  toggle and the model badge. See paneHeaderExtraChromeWidth. */
  extraChrome = 0,
): PaneActionsMode {
  if (width === null || width === 0) return 'full';
  return width >= PANE_ACTIONS_MIN_PANE_WIDTH + extraChrome ? 'full' : 'overflow';
}

/** Rendered width of the Terminal/Chat toggle: two 11px labels in 7px side
 *  padding, a 2px gap and the group's own 5px margins. Its widest translation
 *  decides it, so this is a measured ceiling, not a computed sum. */
export const CHAT_TOGGLE_WIDTH = 84;

/** The floor the enforced-model badge occupies even fully truncated: 5px of
 *  padding and a 1px border on each side. `min-width: 0` zeroes a flex item's
 *  CONTENT box, never its padding, so this much is unavoidable while the badge
 *  is drawn at all — and it is exactly what pushed the action cluster off the
 *  end of a 248px header before this was counted. */
export const ENFORCED_MODEL_BADGE_MIN_WIDTH = 12;

/** The "Started remotely by" chip's floor, for the same reason: it shrinks
 *  like the model badge, with the same padding and border. */
export const REMOTE_SPAWN_CHIP_MIN_WIDTH = 12;

/**
 * How much shrink-0 chrome the header carries BESIDES the action cluster.
 *
 * The affordability threshold used to be `cluster + a readable tab strip`,
 * which was the whole header back when it was the whole header. The view
 * toggle and the model badge are shrink-0 too, so when they are present the
 * same width buys less: at 248px — comfortably "full" by the old threshold — a
 * pane carrying both pushed the cluster 11px past its own right edge, and the
 * clipped button was the ⋮/zoom corner, the way out of a narrow pane.
 *
 * The badge contributes only its truncated floor, because it is shrinkable:
 * it gives up its own width first, and only what it cannot give up counts.
 */
export function paneHeaderExtraChromeWidth(opts: {
  chatToggle: boolean;
  enforcedModelBadge: boolean;
  /** The active pane is held at a usage limit (UsageLimitChip is drawn). */
  usageLimitChip?: boolean;
  /** The pane can offer to resume its agent. Counted while the agent runs too, so the header stays as it is when it ends. */
  resumeChip?: boolean;
  /** The workspace was started by another PC (its chip is drawn). */
  remoteSpawnChip?: boolean;
}): number {
  return (opts.chatToggle ? CHAT_TOGGLE_WIDTH : 0)
    + (opts.enforcedModelBadge ? ENFORCED_MODEL_BADGE_MIN_WIDTH : 0)
    + (opts.usageLimitChip ? USAGE_LIMIT_CHIP_COMPACT_WIDTH : 0)
    + (opts.resumeChip ? RESUME_CHIP_COMPACT_WIDTH : 0)
    + (opts.remoteSpawnChip ? REMOTE_SPAWN_CHIP_MIN_WIDTH : 0);
}

/** The usage-limit chip in its compact form: clock glyph + countdown. */
export const USAGE_LIMIT_CHIP_COMPACT_WIDTH = 64;
/** Rough ceiling of the full chip (label, reset text, toggle and ×). Below
 *  `cluster + tab strip + other chrome + this`, the chip draws compact. */
export const USAGE_LIMIT_CHIP_FULL_WIDTH = 300;
/** The resume chip as its arrow alone, margins included. */
export const RESUME_CHIP_COMPACT_WIDTH = 28;
/** Rough ceiling of the resume chip with its label; below the same sum it is only its arrow. */
export const RESUME_CHIP_FULL_WIDTH = 130;

/** Whether a pane of `width` can afford the full cluster. Kept as its own
 *  predicate because that is the question the badge offset and the tests ask;
 *  it is the `full` arm of paneActionsMode, never a second threshold. */
export function paneFitsActionCluster(width: number | null): boolean {
  return paneActionsMode(width) === 'full';
}

/** Ctrl on Windows/Linux, ⌘ on macOS — mirrors the OS-aware mapping in
 *  useKeyboard.ts so a tooltip advertises the shortcut the user can actually
 *  press. Read lazily (electronAPI is absent under jsdom tests). */
const IS_MAC = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
/**
 * The one thing on a remote tab that says the shell is somewhere else.
 *
 * `role="img"` with a name, not a bare `aria-label` on a span: a span has no
 * implicit role, so screen readers are free to ignore a label on it — and
 * this glyph is the only VISUAL signal that the tab is remote, since the
 * tab's text is an OSC title the remote shell sets and reads identically to a
 * local one. (The tab container itself is a plain div with no role, so this
 * name is read in browse mode, not by tabbing — that gap is older and wider
 * than this glyph.)
 *
 * `currentColor`, deliberately not an accent. Steel is this file's focus
 * signal — the active pane's tab strip is underlined with `--accent-blue`
 * (see the `paneActive` boxShadow), and the workspace-tag comment above
 * already rejected a blue-ish mark on a tab because it "would read as focus".
 * A provenance marker that is neither focused nor clickable must not borrow
 * that. Inheriting the tab's own colour also means it dims and brightens with
 * the active/inactive text, which is exactly the emphasis it should have.
 * Shape carries the meaning regardless.
 */
export function RemoteSurfaceGlyph({ label }: { label: string }) {
  return (
    <span className="shrink-0" role="img" aria-label={label}>
      <IconExternalLink size={12} />
    </span>
  );
}

/**
 * What a tab says on hover.
 *
 * A local tab shows its working directory — the one thing that distinguishes
 * two shells in the same pane. A REMOTE tab leads with the fact that it is
 * remote (#1140 dogfood): its title and cwd both come from the other
 * machine's shell over OSC, so `C:\Program Files\…\pwsh` renders identically
 * whether the shell is here or on a host across the network, and the path it
 * names does not exist on this machine. Saying so is the difference between a
 * path the user can act on and one they cannot.
 */
export function surfaceTabTooltip(
  surface: { surfaceType?: string; cwd?: string; title?: string },
  t: (
    key: 'surface.terminal' | 'surface.remoteTooltip',
    vars?: Record<string, string | number>,
  ) => string,
): string {
  const local = displayPath(surface.cwd) || surface.title || t('surface.terminal');
  // One interpolated key rather than a separator concatenated here: the
  // order and the dash are a locale's call, not this function's — CJK
  // punctuates differently and RTL would otherwise be handed a hardcoded
  // LTR run. It also leaves room for a host name later without reopening
  // every translation.
  return surface.surfaceType === 'remote-terminal'
    ? t('surface.remoteTooltip', { path: local })
    : local;
}

/** Warm both chat views before the Chat toggle is pressed. */
function preloadChatViews(): void {
  void import('../Chat/ChatView').catch(() => undefined);
  void import('../ChatV2/ChatV2View').catch(() => undefined);
}


/** Human-readable form of the prefix chord bound to an action, e.g. "Ctrl+B !".
 *  Read from the live config rather than hardcoded: the prefix key and the
 *  binding are both user-editable, and a tooltip advertising a chord the user
 *  rebound is worse than no tooltip. Returns null when nothing is bound. */
function prefixChordFor(
  config: { key: string; bindings: Record<string, string> },
  actionId: string,
): string | null {
  const bound = Object.entries(config.bindings).find(([, id]) => id === actionId)?.[0];
  if (!bound) return null;
  const m = /^Key([A-Z])$/.exec(config.key);
  // The prefix is literal Ctrl on every OS (isPrefixTrigger), ⌃ on macOS.
  const prefix = displayCombo(`Ctrl+${m ? m[1] : config.key}`, IS_MAC ? 'darwin' : 'win32');
  return `${prefix} ${bound}`;
}

/** B8: dot color for a completed/awaiting surface tab. Status-dot vocabulary
 *  (DESIGN.md): green = complete, red = needs-you (awaiting/waiting). */
function statusDotColor(status: AgentStatus): string {
  return status === 'complete' ? 'var(--accent-green)' : 'var(--accent-red)';
}

/** B8 blink dot for a BACKGROUND tab, extracted so each tab subscribes to its
 *  OWN status (a primitive). The parent used to subscribe to the whole map, so
 *  any pane's status change re-rendered every tab strip in the app.
 *  #1509 — the same per-surface attention the Fleet row reads, so a tab whose
 *  dialog is still open keeps its dot after it has been looked at. */
function SurfaceTabStatusDot({ ptyId, active }: { ptyId?: string; active: boolean }) {
  const t = useT();
  const status = useStore((s) => (ptyId ? surfaceAttentionStatus(s, ptyId) : undefined));
  if (!status || active) return null;
  return (
    <span
      className="tab-status-blink inline-block w-1.5 h-1.5 rounded-full shrink-0"
      style={{ backgroundColor: statusDotColor(status) }}
      title={t('surface.terminal')}
      aria-hidden="true"
    />
  );
}

/** The tab's computer-use colour, once its agent has used computer use. Its
 *  own component for the same reason as the status dot: each tab subscribes
 *  to its own entry. Shown on the active tab too: identity, not attention. */
function SurfaceTabMarkerDot({ ptyId }: { ptyId?: string }) {
  const color = useStore((s) => (ptyId ? s.agentMarkers[ptyId] : undefined));
  return color ? <ComputerUseDot color={color} /> : null;
}

interface SurfaceTabsProps {
  surfaces: Surface[];
  activeSurfaceId: string;
  /** Whether the OWNING PANE is the focused pane — paints the steel underline
   *  under the strip (the design system's focus signal; the pane border stays
   *  a quiet hairline). */
  paneActive?: boolean;
  /** Whether the active tab here takes the accent bar. False while focus is on
   *  the work area's strip beside it, so a pane shows one accent. */
  tabAccent?: boolean;
  /** All of the pane's tabs, when this strip shows only its terminals (the
   *  work strip holds the rest) — the pane label's #1021 rule counts them all. */
  paneSurfaceCount?: number;
  /** False when the strip ends at the work strip's seam rather than the pane
   *  corner, so it reserves no room for the corner zoom control. */
  atPaneCorner?: boolean;
  /** The one kind of tab this strip draws, when the pane is split into a
   *  terminal strip and a work strip ('terminal'); undefined when it draws
   *  every tab of the pane. Decides where a tab dropped here lands (#3547). */
  ownStrip?: 'terminal';
  // Owning workspace and pane id, used to build the drag-export payload.
  // These are now always provided by the PaneContainer prop chain so the
  // payload always names the correct workspace, even in multiview where
  // global active state would lie (codex P1).
  workspace: Workspace;
  paneId: string;
  onSelect: (surfaceId: string) => void;
  onClose: (surfaceId: string) => void;
  /** Split this pane side-by-side (a new pane to the right — 'horizontal'). */
  onSplitHorizontal: () => void;
  /** Split this pane stacked (a new pane below — 'vertical'). */
  onSplitVertical: () => void;
  /** New terminal surface (tab) in this pane. */
  onAddTerminal: () => void;
  /** New browser surface (tab) in this pane. */
  onAddBrowser: () => void;
  /** New PRIVATE browser surface (tab) in this pane. Optional for standalone
   *  mounts (tests); omitted just drops the menu item. */
  onAddPrivateBrowser?: () => void;
  /** #1086/#1091 — new remote-terminal surface (tab) in this pane, mirroring
   *  a session on one of the user's paired hosts. Optional so existing
   *  callers/tests that mount this component standalone keep working
   *  unchanged — omitted just drops the menu item. */
  onAddRemote?: () => void;
  /** #1140 — split this pane side-by-side into a fresh remote-terminal pane,
   *  instead of a tab on this one. Same optionality reasoning as onAddRemote:
   *  omitted just drops the menu item. */
  onSplitHorizontalRemote?: () => void;
  /** #1140 — split this pane stacked into a fresh remote-terminal pane. */
  onSplitVerticalRemote?: () => void;
  /**
   * How the pane-action cluster renders. Pane.tsx owns this because it is the
   * Settings toggle AND the width check — the cluster is fixed-width and
   * shrink-0, so on a narrow pane it eats the tab strip whole. Optional so the
   * component keeps working standalone (tests mount it directly); omitted falls
   * back to the setting alone, at full width.
   */
  actionsMode?: PaneActionsMode;
  /** Draw the usage-limit chip compact (glyph + countdown). Pane.tsx decides it
   *  from the width it already measures. */
  usageLimitCompact?: boolean;
  /** The active tab's "Resume Claude" (ResumeInfoChipGate), laid out with the other chips. */
  resumeChip?: ReactNode;
}

export default function SurfaceTabs({
  surfaces,
  activeSurfaceId,
  workspace,
  paneId,
  paneActive = false,
  tabAccent = true,
  paneSurfaceCount,
  atPaneCorner = true,
  ownStrip,
  onSelect,
  onClose,
  onSplitHorizontal,
  onSplitVertical,
  onAddTerminal,
  onAddBrowser,
  onAddPrivateBrowser,
  onAddRemote,
  onSplitHorizontalRemote,
  onSplitVerticalRemote,
  actionsMode,
  usageLimitCompact = false,
  resumeChip,
}: SurfaceTabsProps) {
  const t = useT();
  const chatViewEnabled = useStore((s) => s.chatViewEnabled);
  // A tab a chat-v2 chat holds in chat view is named after its agent, derived
  // here and never written to the title, so it ends with the chat.
  useChatTabLabels(surfaces, chatViewEnabled);
  // The chat view keeps its header quiet: the Terminal / Chat switch and one ⋮ with every pane action.
  const shownSurface = surfaces.find((s) => s.id === activeSurfaceId);
  const showsChatV2 = useShowsChatV2(shownSurface?.ptyId || undefined, chatViewEnabled, shownSurface?.viewMode);
  const tabLabel = (s: Surface): string => chatTabLabel(s, chatViewEnabled) ?? (s.title || (s.surfaceType === 'board' ? t('company.board') : t('surface.terminal')));
  // "Continue in another agent": a held tab and the tab its work went on in
  // each name the other on a tooltip line of its own, and carry a muted mark
  // before the title (out on the tab the work left, back-arrow on the tab it
  // came to) that says the same to assistive tech.
  const continuedLines = (s: Surface): string[] => ([['surface.continuedIn', s.continuedIn], ['surface.continuedFrom', s.continuedFrom]] as const)
    .flatMap(([key, id]) => {
      const peer = id ? surfaces.find((p) => p.id === id) : undefined;
      return peer ? [t(key, { name: peer.title || t('surface.terminal') })] : [];
    });
  const continuedNote = (s: Surface): string => continuedLines(s).map((line) => `\n${line}`).join('');
  // Same 200ms threshold pattern WorkspaceItem uses so a fast click never
  // gets eaten by a click-after-dragend race.
  const dragStartTimeRef = useRef<number>(0);
  // B8 per-surface status dots live in SurfaceTabStatusDot (per-tab
  // subscription) — subscribing to the whole map here re-rendered every tab
  // strip on any pane's status change.
  // Opt-in `+` for a second terminal in THIS pane. Off unless the user turned
  // it on — see the note at its render site and the experimental label in
  // Settings.
  const newTerminalButtonVisible = useStore((s) => s.paneNewTerminalButton);
  // Right-aligned pane action cluster (split right / split down / new browser
  // / stash / zoom). Gated by a Settings toggle (default ON) for minimal-chrome
  // setups, AND by the pane being wide enough to afford it — Pane.tsx combines
  // the two and passes the answer down.
  const paneActionsSetting = useStore((s) => s.paneActionsVisible);
  // D2 — this pane's role→model binding, subscribed here (same pattern as the
  // zoom state below) rather than prop-threaded: the badge it feeds is part of
  // this strip's layout, so the strip is what has to reserve its width.
  const paneRoleName = useStore((s) => s.paneRole[paneId]);
  const paneRoleBinding = useStore((s) =>
    paneRoleName ? s.orchestratorRoleBindings[paneRoleName] : undefined,
  );
  const baseMode: PaneActionsMode = actionsMode ?? (paneActionsSetting ? 'full' : 'none');
  // The ⋮ keeps the whole cluster's room there, so the switch stays under the pointer when it is pressed.
  const foldedForChat = showsChatV2 && baseMode === 'full';
  const mode: PaneActionsMode = foldedForChat ? 'overflow' : baseMode;
  // Browser mirror (wmux web /app): tabs switch, nothing else — no close,
  // rename, drag, pane move or action menu.
  const readOnly = useStore((s) => s.readOnly);
  // X8 — this pane's supervision state. The ⟳ badge it draws is laid out in
  // this strip (it used to be absolutely positioned over the corner, where it
  // covered whatever flow chrome happened to be underneath — the same defect
  // the model badge had).
  const supervision = useStore((s) => {
    const ptyId = surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId;
    return ptyId ? s.supervisionByPtyId[ptyId] : undefined;
  });
  const customAgents = useStore((s) => s.customAgents);
  const enforcedLaunch = useMemo(() => {
    const surfaceType = surfaces.find((s) => s.id === activeSurfaceId)?.surfaceType;
    if (!showsEnforcedModelBadge({ binding: paneRoleBinding, surfaceType, customAgents })) return undefined;
    return {
      model: bindingEnforcesModel(paneRoleBinding, customAgents) ? paneRoleBinding?.model : undefined,
      skipFlag: bindingSkipPermissionsFlag(paneRoleBinding),
    };
  }, [paneRoleBinding, surfaces, activeSurfaceId, customAgents]);
  // Both badges are labels, so each carries the SAME string as tooltip and as
  // accessible name — a screen reader gets what the pointer gets. (The old
  // absolute spans set `pointer-events: none`, which silently suppressed the
  // title tooltip they went to the trouble of setting.)
  const enforcedLaunchLabel = enforcedLaunch
    ? t('pane.enforcedLaunch', {
        binding: [
          paneRoleBinding?.agent,
          enforcedLaunch.model,
          enforcedLaunch.skipFlag ? t('pane.enforcedSkipPermissions', { flag: enforcedLaunch.skipFlag }) : undefined,
        ].filter(Boolean).join(' · '),
      })
    : '';
  const remoteSpawnedBy = readRemoteSpawnedBy(workspace);
  const remoteSpawnLabel = remoteSpawnedBy ? t('remoteSpawn.chip', { name: remoteSpawnedBy.name }) : '';
  const supervisionLabel = !supervision
    ? ''
    : supervision.status === 'stopped'
      ? t('supervision.stoppedTooltip')
      : t('supervision.armedTooltip', { count: supervision.restartCount });
  // Zoom/maximize state for this pane — the cluster's fifth button toggles it
  // and reflects the current state (pressed when zoomed). Subscribing here (same
  // pattern as Pane.tsx) keeps the button in sync without prop threading.
  const isZoomed = useStore((s) => s.zoomedPaneId === paneId);
  // #977 — stash needs a live daemon connection (it is what holds the session
  // and replays it), and it needs a sibling to be left behind.
  const daemonConnected = useDaemonModeActive();
  const prefixConfig = useStore((s) => s.prefixConfig);
  const splitRightKey = useShortcutLabel('splitHorizontal');
  const splitDownKey = useShortcutLabel('splitVertical');
  const newTerminalKey = useShortcutLabel('newSurface');
  const stashDisabled = !daemonConnected;

  // The two actions the cluster drives through the store rather than a prop.
  // Named so the buttons and the menu invoke the SAME thing — a menu that
  // reimplements an action is a menu that drifts from it.
  const stashThisPane = useCallback(() => {
    if (stashDisabled) return;
    useStore.getState().stashPane(paneId, workspace.id);
  }, [stashDisabled, paneId, workspace.id]);
  const toggleZoom = useCallback(() => {
    useStore.getState().togglePaneZoom(paneId);
  }, [paneId]);
  const stashChord = prefixChordFor(prefixConfig, 'stashPane');
  const stashTooltip = stashDisabled
    ? t('pane.stashNoDaemon')
    : `${t('pane.stash')} — ${t('pane.stashHint')}`;

  // ── Overflow menu ─────────────────────────────────────────────────────────
  // Open either from the ⋮ trigger (narrow panes) or by right-clicking the
  // header (any width). One anchor rect covers both: the trigger passes its own
  // rect (menu right-aligns under it), a right-click passes the pointer widened
  // by the menu's width (menu left-aligns AT it — native convention).
  const [menuAnchor, setMenuAnchor] = useState<
    { top: number; left: number; right: number; bottom: number } | null
  >(null);
  // 'main' is the action list; 'browser-profile' its Chrome profile submenu,
  // shown in the same popover (the Moa header menu's Model/Mode idiom).
  const [menu, setMenu] = useState<null | 'main' | 'browser-profile' | 'browser-profile-new' | 'continue-account' | 'move-to-pane'>(null);
  const menuOpen = menu !== null;
  // Where focus was when the menu opened. The submenu remounts the popover, so
  // its own "focus on open" is a main-menu item that is gone by close time.
  const menuOpenerRef = useRef<HTMLElement | null>(null);
  const [menuFocusKey, setMenuFocusKey] = useState<string | undefined>(undefined);
  // The tab a right-click landed on, which "Rename tab" renames. Null when the
  // menu came from the ⋮ trigger or the bare header: the active tab then.
  const [menuTabId, setMenuTabId] = useState<string | null>(null);
  const overflowBtnRef = useRef<HTMLButtonElement>(null);
  // An item that opens the submenu sets it in onSelect; the menu's own close
  // runs right after and must not undo that.
  const closeMenu = useCallback(() => setMenu((m) => (m === 'main' ? null : m)), []);
  const closeSubmenu = useCallback(() => setMenu(null), []);
  const openBrowserProfileMenu = useCallback(() => setMenu('browser-profile'), []);
  // The submenu's "New profile" row swaps in the name form; the submenu's own
  // close runs right after and must not undo that (closeMenu's idiom).
  const closeProfileSubmenu = useCallback(() => setMenu((m) => (m === 'browser-profile' ? null : m)), []);
  const openNewProfileForm = useCallback(() => setMenu('browser-profile-new'), []);
  // Escape in the submenu steps back to the main menu, on the item that opened it.
  const backToMainMenu = useCallback(() => {
    setMenuFocusKey(PANE_BROWSER_PROFILE_KEY);
    setMenu('main');
  }, []);
  const openContinueAccountMenu = useCallback(() => setMenu('continue-account'), []);
  const closeContinueAccountSubmenu = useCallback(() => setMenu((m) => (m === 'continue-account' ? null : m)), []);
  const backFromContinueAccount = useCallback(() => {
    setMenuFocusKey(PANE_CONTINUE_ACCOUNT_KEY);
    setMenu('main');
  }, []);
  const openMoveToPaneMenu = useCallback(() => setMenu('move-to-pane'), []);
  const closeMoveToPaneSubmenu = useCallback(() => setMenu((m) => (m === 'move-to-pane' ? null : m)), []);
  const backFromMoveToPane = useCallback(() => {
    setMenuFocusKey(MOVE_TAB_TO_PANE_KEY);
    setMenu('main');
  }, []);

  const openMenuAt = useCallback((
    rect: { top: number; left: number; right: number; bottom: number },
    tabId: string | null = null,
  ) => {
    setMenuAnchor(rect);
    setMenuTabId(tabId);
    menuOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMenuFocusKey(undefined);
    setMenu('main');
  }, []);

  // Right-click anywhere on the header — tabs included — opens the same menu
  // at any width. Suppressed when the operator turned pane actions OFF in
  // Settings: that is a deliberate no-pane-chrome choice.
  const handleHeaderContextMenu = useCallback((e: React.MouseEvent) => {
    if (readOnly || (mode === 'none' && !paneActionsSetting)) return;
    // A rename field keeps its NATIVE context menu: claiming right-click on an
    // <input> would trade cut/copy/paste for verbs that cannot apply to text.
    if ((e.target as HTMLElement).closest('input, textarea')) return;
    e.preventDefault();
    e.stopPropagation();
    openMenuAt({
      top: e.clientY,
      left: e.clientX,
      // Widened by the menu's width so placePopover's right-alignment puts the
      // menu's LEFT edge at the cursor; the viewport clamp still applies.
      right: e.clientX + PANE_ACTIONS_MENU_WIDTH,
      bottom: e.clientY,
    }, (e.target as HTMLElement).closest<HTMLElement>('[data-surface-tab-id]')?.dataset.surfaceTabId ?? null);
  }, [readOnly, mode, paneActionsSetting, openMenuAt]);
  // P2: pane-level identity + rename (distinct from the per-surface tab rename
  // below). The pane's display name is its user label (paneLabel mirror) or the
  // stable auto coordinate `w<ws>-<pane>(<agent>)`. Narrowed to THIS pane's
  // label / THIS pane's active-surface slug (primitives) so unrelated panes'
  // label or agent changes don't re-render this strip.
  const paneLabel = useStore((s) => s.paneLabel[paneId]);
  // #1237 — snap-to-layout menu entries. Subscribed as the array reference:
  // template edits are rare (palette save/delete), so identity-equal renders.
  const layoutTemplates = useStore((s) => s.layoutTemplates);
  const activeSurface = surfaces.find((s) => s.id === activeSurfaceId) ?? surfaces[0];
  const activeSurfacePtyId = activeSurface?.ptyId;
  const activeSlug = useStore((s) =>
    activeSurfacePtyId ? s.surfaceAgent[activeSurfacePtyId]?.slug : undefined,
  );
  const [paneEditing, setPaneEditing] = useState(false);
  const [paneEditName, setPaneEditName] = useState('');
  const paneInputRef = useRef<HTMLInputElement>(null);
  // Escape must CANCEL the rename, but Escape exits edit mode by unmounting the
  // input, which fires onBlur=commitPaneRename first and would SAVE. This flag
  // lets that blur skip persistence so Escape discards (CodeRabbit review).
  const paneRenameCancelRef = useRef(false);
  // A rename MetadataStore refused (the pane label policy): the editor stays
  // open with the reason instead of silently snapping back to the old name.
  const [paneRenameError, setPaneRenameError] = useState<string | null>(null);
  const paneRenamePendingRef = useRef(false);

  // Double-click a tab to rename it (a free-text "mark" so a powershell is
  // easier to recognise). Edits surface.title directly — nothing auto-updates
  // it, so the user's name sticks. Mirrors the workspace double-click rename.
  // Also reachable from the header menu and the renameTab action. An empty
  // name gives the tab back to the shell (resetSurfaceTitle).
  const renameSurface = useStore((s) => s.renameSurface);
  const resetSurfaceTitle = useStore((s) => s.resetSurfaceTitle);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // Same Escape-vs-blur problem as the pane rename below: Escape unmounts the
  // field, whose blur would commit. With an empty name now meaning "reset",
  // that blur would wipe a rename the user meant to cancel.
  const tabRenameCancelRef = useRef(false);

  useEffect(() => {
    if (editingId) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editingId]);

  /** The chat's agent name a rename started from, when it did: committed unchanged, it is no name of the person's. */
  const chatPrefillRef = useRef<string | null>(null);
  const startRename = useCallback((s: Surface) => {
    // Suppress the rename that a double-click would trigger right after a drag.
    if (Date.now() - dragStartTimeRef.current < 300) return;
    tabRenameCancelRef.current = false;
    // What the tab shows: a chat's agent name while it holds the tab, not its anchor shell's title (#3275).
    const chatLabel = chatTabLabel(s, chatViewEnabled);
    chatPrefillRef.current = chatLabel ?? null;
    setEditName(chatLabel ?? (s.title || ''));
    setEditingId(s.id);
  }, [chatViewEnabled]);

  const commitRename = (surfaceId: string) => {
    if (tabRenameCancelRef.current) {
      tabRenameCancelRef.current = false;
      setEditingId(null);
      return;
    }
    const trimmed = editName.trim();
    // The chat's own label left as it was: the tab keeps following the chat, not frozen on that agent.
    if (chatPrefillRef.current !== null && trimmed === chatPrefillRef.current) {
      setEditingId(null);
      return;
    }
    if (trimmed) renameSurface(surfaceId, trimmed);
    else resetSurfaceTitle(surfaceId);
    setEditingId(null);
  };

  // The renameTab action (palette / shortcut) renames the active tab of the
  // focused pane in the shown workspace — that pane's strip answers.
  useEffect(() => {
    if (readOnly) return;
    const onRenameActiveTab = (): void => {
      const st = useStore.getState();
      const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId);
      if (!ws || ws.id !== workspace.id || ws.activePaneId !== paneId) return;
      // Focus is on the work strip beside this one: that strip answers.
      if (!tabAccent) return;
      const target = surfaces.find((s) => s.id === activeSurfaceId) ?? surfaces[0];
      if (target) startRename(target);
    };
    document.addEventListener(RENAME_ACTIVE_TAB_EVENT, onRenameActiveTab);
    return () => document.removeEventListener(RENAME_ACTIVE_TAB_EVENT, onRenameActiveTab);
  }, [readOnly, workspace.id, paneId, surfaces, activeSurfaceId, startRename, tabAccent]);

  useEffect(() => {
    if (paneEditing) {
      paneInputRef.current?.focus();
      paneInputRef.current?.select();
    }
  }, [paneEditing]);

  // P2: resolve this pane's display name. Ordinals are layout state (find the
  // leaf in the workspace tree); the agent slug names the suffix off the active
  // surface; the user label (if any) overrides the auto coordinate.
  const leaf = findPane(workspace.rootPane, paneId);
  const paneOrdinal = leaf && leaf.type === 'leaf' ? (leaf.ordinal ?? 0) : 0;
  const paneMuted = !!(leaf && leaf.type === 'leaf' && leaf.notificationsMuted === true);
  const togglePaneMuted = useCallback(() => {
    useStore.getState().setPaneNotificationsMuted(paneId, !paneMuted, workspace.id);
  }, [paneId, paneMuted, workspace.id]);
  const paneAutoName = computePaneAutoName(workspace.wsOrdinal ?? 0, paneOrdinal, activeSlug);
  const paneDisplay = paneDisplayName(paneLabel, paneAutoName);
  // Mirrors paneDisplayName's own blank-label rule, so "named" here means
  // exactly "the display name is the user's, not the auto coordinate".
  const hasUserLabel = !!paneLabel && paneLabel.trim().length > 0;
  // Purely visual (shared/workspaceColors.ts) — undefined for the untagged
  // majority, so an untagged workspace's header renders exactly as before.
  // Rendered as ONE dot at the strip's start (same idiom as the multiview
  // tile header), never as a per-tab underline: the 2px bottom underline is
  // DESIGN.md's steel-exclusive "where you are" grammar (focused-pane edge /
  // active-tab), so a blue-ish tag underline on an unfocused pane would read
  // as focus — and the tag is workspace identity, identical on every tab, so
  // repeating it per tab adds nothing.
  const tabTagColor = workspaceColorHex(workspace.color);

  const startPaneRename = useCallback(() => {
    // Suppress the rename a double-click triggers right after a tab drag.
    if (Date.now() - dragStartTimeRef.current < 300) return;
    // Clear any stale cancel flag from a prior edit whose unmount-blur didn't
    // fire (e.g. parent unmounted) — else this rename would refuse to save (GLM).
    paneRenameCancelRef.current = false;
    setPaneRenameError(null);
    setPaneEditName(paneLabel ?? '');
    setPaneEditing(true);
  }, [paneLabel]);

  // Below startPaneRename (not with the other useCallbacks above) because the
  // rename item needs it in scope — a const arrow is TDZ-dead until defined.
  // "Rename tab" target: the right-clicked tab, else the active one. None in
  // read-only mode, where the double-click rename is off too. A right-clicked
  // tab that has gone away is never swapped for the active one: the menu
  // closes instead (below), so its move and rename items cannot hit another tab.
  const menuTabGone = menuTabId !== null && !surfaces.some((s) => s.id === menuTabId);
  const menuTabSurface = readOnly || menuTabGone
    ? undefined
    : (menuTabId !== null ? surfaces.find((s) => s.id === menuTabId) : activeSurface);
  useEffect(() => {
    if (menuTabGone && menu !== null) setMenu(null);
  }, [menuTabGone, menu]);
  // Cross-PC pane link: only where the daemon's a2a.remote bridge exists.
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const canLinkRemote = !readOnly && !!window.electronAPI?.a2aRemote?.linksPropose;
  // Share this pane with a PC that joined this one (offered only while one has).
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const sharePeers = useStore(useShallow((s) => s.a2aRemote.peers.filter((p) => !p.revokedAt).map((p) => p.name)));
  const canShareRemote = !readOnly && !!window.electronAPI?.a2aRemote?.offersCreate && sharePeers.length > 0;
  // Per-pane Chrome profile (chrome backend only — the hook gates itself).
  const chromeProfile = usePaneChromeProfileMenu({
    paneId,
    workspaceId: workspace.id,
    paneLabel: paneDisplay,
    allowed: !readOnly,
    openSubmenu: openBrowserProfileMenu,
    openNewProfileForm,
    closeMenu: closeSubmenu,
  });
  const reloadChromeProfiles = chromeProfile.reload;
  // Browser protection (needs the pane's own profile — the hook gates itself).
  const [policyDialogOpen, setPolicyDialogOpen] = useState(false);
  const openPolicyDialog = useCallback(() => setPolicyDialogOpen(true), []);
  const browserPolicy = usePaneBrowserPolicyMenu({
    paneId,
    workspaceId: workspace.id,
    enabled: chromeProfile.enabled,
    boundProfile: chromeProfile.bound,
    openDialog: openPolicyDialog,
  });
  const reloadBrowserPolicy = browserPolicy.reload;
  // Continue the pane's Claude conversation on another account (the hook gates itself).
  const continueAccount = usePaneContinueOnAccount({
    ptyId: activeSurfacePtyId,
    allowed: !readOnly,
    workspaceId: workspace.id,
    openSubmenu: openContinueAccountMenu,
  });
  const reloadContinueAccount = continueAccount.reload;
  // Open Claude's own Rewind picker (the hook gates itself to a terminal Claude).
  const claudeRewindItems = usePaneClaudeRewind({ ptyId: activeSurfacePtyId, allowed: !readOnly });
  // Hand the pane's work to another agent in a new tab (the hook gates itself to a known agent).
  const [continueInAgentFor, setContinueInAgentFor] = useState<{ ptyId: string; cwd?: string } | null>(null);
  const activeSurfaceCwd = activeSurface?.cwd;
  const openContinueInAgent = useCallback(() => {
    if (activeSurfacePtyId) setContinueInAgentFor({ ptyId: activeSurfacePtyId, ...(activeSurfaceCwd ? { cwd: activeSurfaceCwd } : {}) });
  }, [activeSurfacePtyId, activeSurfaceCwd]);
  const continueInAgentItems = usePaneContinueInAgent({ ptyId: activeSurfacePtyId, allowed: !readOnly, onOpen: openContinueInAgent });
  // The worker fence switch for the active terminal tab (utils/paneFence.ts).
  const fenceTab = activeSurface && (!activeSurface.surfaceType || activeSurface.surfaceType === 'terminal') && !readOnly ? activeSurface : null;
  const fenceOn = fenceTab?.workerFence === true;
  const fenceAgentRunning = useStore((s) => (activeSurfacePtyId ? s.surfaceAgent[activeSurfacePtyId] !== undefined : false));
  const fenceItems: PaneActionItem[] = useMemo(() => {
    if (!fenceTab) return [];
    // The fence needs the OS sandbox (macOS, Linux): unavailable on Windows.
    const unavailable = window.electronAPI?.platform === 'win32';
    return [{
      key: 'worker-fence',
      label: t('paneFence.menu'),
      icon: <IconLock size={14} />,
      active: fenceOn,
      disabled: unavailable,
      title: unavailable ? t('paneFence.unavailable') : t('paneFence.menuTitle'),
      onSelect: () => setTabWorkerFence(fenceTab.id, fenceTab.ptyId || undefined, !fenceOn, fenceAgentRunning),
    }];
  }, [fenceTab, fenceOn, fenceAgentRunning, t]);
  // Hand to bot… for the active terminal tab (Bots/HandDialog.tsx).
  const handItems: PaneActionItem[] = useMemo(() => {
    if (!fenceTab?.ptyId) return [];
    const ptyId = fenceTab.ptyId;
    return [{
      key: 'hand-to-bot',
      label: t('hand.menu'),
      icon: <IconRobot size={14} />,
      onSelect: () => openHandDialog({ workspaceId: workspace.id, ptyId }),
    }];
  }, [fenceTab, workspace.id, t]);
  useEffect(() => {
    if (menu !== 'main') return;
    reloadChromeProfiles();
    reloadBrowserPolicy();
    reloadContinueAccount();
  }, [menu, reloadChromeProfiles, reloadBrowserPolicy, reloadContinueAccount]);
  // PC rail: with another computer on screen (or in its shadow workspace) a
  // new browser still opens on this one, so its label says so.
  const shadow = isShadowWorkspaceId(workspace.id);
  const otherPcShown = useStore((s) => s.pcRail.activePcId !== LOCAL_PC_ID) || shadow;
  const newBrowserLabel = otherPcShown ? t('pcRail.browserThisComputer') : t('pane.newBrowser');
  // #3547 — move the menu's tab out of this pane. Why each entry would be
  // refused, read only while the menu is open: [new pane right, new pane
  // down, the tab's own reason]. The split answers include the tab's own
  // reasons, the pane cap, and the no-op of splitting a pane's only tab off
  // beside itself. Browser protection is async (IPC) and is not read here:
  // requestMoveSurface reads it on select and explains a refusal in a toast.
  const menuTabSurfaceId = menuTabSurface?.id;
  const moveTabRefusals = useStore(useShallow((s) => {
    if (menu === null || !menuTabSurfaceId) return NO_MOVE_REFUSALS;
    return [
      getMoveRefusal(s, workspace.id, menuTabSurfaceId, { kind: 'split', paneId, edge: 'right' }),
      getMoveRefusal(s, workspace.id, menuTabSurfaceId, { kind: 'split', paneId, edge: 'bottom' }),
      getSurfaceOwnRefusal(s, workspace.id, menuTabSurfaceId),
    ] as const;
  }));
  // useT's `t` is stable, so the memos below key on the locale to relabel an
  // open menu when the language changes.
  const locale = useStore((s) => s.locale);
  const moveTabItems: PaneActionItem[] = useMemo(() => {
    if (!menuTabSurfaceId) return [];
    const [rightRefusal, downRefusal, ownRefusal] = moveTabRefusals;
    // Splitting a pane's only tab off beside itself would move the pane onto
    // itself: say that, not the generic "already there".
    const reasonText = (reason: MoveRefusal | null): string | undefined => {
      if (!reason) return undefined;
      return reason === 'no-op' ? t('pane.moveTabOnlyTab') : moveRefusalMessage(reason, t);
    };
    const splitTo = (edge: 'right' | 'bottom') => () => {
      void requestMoveSurface(workspace.id, menuTabSurfaceId, { kind: 'split', paneId, edge });
    };
    return [
      {
        key: 'move-tab-right',
        label: t('pane.moveTabRight'),
        icon: <IconSplitRight size={14} />,
        disabled: !!rightRefusal,
        title: reasonText(rightRefusal),
        onSelect: splitTo('right'),
      },
      {
        key: 'move-tab-down',
        label: t('pane.moveTabDown'),
        icon: <IconSplitDown size={14} />,
        disabled: !!downRefusal,
        title: reasonText(downRefusal),
        onSelect: splitTo('bottom'),
      },
      {
        key: MOVE_TAB_TO_PANE_KEY,
        label: t('pane.moveTabToPane'),
        icon: <IconHash size={14} />,
        hasPopup: true,
        disabled: !!ownRefusal,
        title: reasonText(ownRefusal),
        onSelect: openMoveToPaneMenu,
      },
    ];
  }, [menuTabSurfaceId, moveTabRefusals, t, locale, workspace.id, paneId, openMoveToPaneMenu]);
  // The submenu: every other pane in this workspace's layout (stashed panes
  // are not in it), as `#wN-M · label`. Each one says why it is refused, if
  // it is; the tab lands at the end of the target's matching strip. The
  // refusals and labels are subscribed, so a row follows a state change (an
  // agent detected on the tab, say) while the submenu is open.
  const menuTabSurfaceType = menuTabSurface?.surfaceType;
  const moveToPaneOthers = useMemo(
    () => getLeafPanes(workspace.rootPane).filter((l) => l.id !== paneId),
    [workspace.rootPane, paneId],
  );
  const moveToPaneRows = useStore(useShallow((s) => {
    if (menu !== 'move-to-pane' || !menuTabSurfaceId) return NO_MOVE_TO_PANE_ROWS;
    const strip = surfaceStrip(menuTabSurfaceType);
    // Flat [reason, label, reason, label, ...] so useShallow compares primitives.
    return moveToPaneOthers.flatMap((l) => [
      getMoveRefusal(s, workspace.id, menuTabSurfaceId, { kind: 'pane', paneId: l.id, strip }),
      s.paneLabel[l.id]?.trim() || null,
    ]);
  }));
  const moveToPaneItems: PaneActionItem[] = useMemo(() => {
    if (menu !== 'move-to-pane' || !menuTabSurfaceId) return [];
    if (moveToPaneOthers.length === 0) {
      return [{ key: 'move-to-pane-none', label: t('pane.moveTabNoPanes'), disabled: true, onSelect: () => undefined }];
    }
    const strip = surfaceStrip(menuTabSurfaceType);
    return moveToPaneOthers.map((l, i) => {
      const target: MoveTarget = { kind: 'pane', paneId: l.id, strip };
      const reason = (moveToPaneRows[i * 2] ?? null) as MoveRefusal | null;
      const label = moveToPaneRows[i * 2 + 1] as string | null | undefined;
      const tag = paneTag(workspace, l);
      return {
        key: `move-to-pane:${l.id}`,
        label: label ? `${tag} · ${label}` : tag,
        disabled: !!reason,
        title: reason ? moveRefusalMessage(reason, t) : undefined,
        // Selection re-validates against the state as it is then.
        onSelect: () => { void requestMoveSurface(workspace.id, menuTabSurfaceId, target); },
      };
    });
  }, [menu, menuTabSurfaceId, menuTabSurfaceType, moveToPaneOthers, moveToPaneRows, workspace, t, locale]);
  const menuItems: PaneActionItem[] = useMemo(() => [
    {
      key: 'split-right',
      label: t('pane.splitRight'),
      shortcut: splitRightKey || undefined,
      icon: <IconSplitRight size={14} />,
      onSelect: onSplitHorizontal,
    },
    {
      key: 'split-down',
      label: t('pane.splitDown'),
      shortcut: splitDownKey || undefined,
      icon: <IconSplitDown size={14} />,
      onSelect: onSplitVertical,
    },
    ...moveTabItems,
    {
      key: 'new-browser',
      label: newBrowserLabel,
      icon: <IconBrowser size={14} />,
      onSelect: onAddBrowser,
    },
    ...(onAddPrivateBrowser ? [{
      key: 'new-private-browser',
      label: t('pane.newPrivateBrowser'),
      icon: <IconLock size={14} />,
      onSelect: onAddPrivateBrowser,
    }] : []),
    ...chromeProfile.mainItems,
    ...browserPolicy.mainItems,
    ...(onAddRemote ? [{
      key: 'new-remote',
      label: t('pane.newRemote'),
      icon: <IconExternalLink size={14} />,
      onSelect: onAddRemote,
    }] : []),
    ...(onSplitHorizontalRemote ? [{
      key: 'split-right-remote',
      label: t('pane.splitRightRemote'),
      icon: <IconSplitRight size={14} />,
      onSelect: onSplitHorizontalRemote,
    }] : []),
    ...(onSplitVerticalRemote ? [{
      key: 'split-down-remote',
      label: t('pane.splitDownRemote'),
      icon: <IconSplitDown size={14} />,
      onSelect: onSplitVerticalRemote,
    }] : []),
    ...(menuTabSurface ? [{
      key: 'rename-tab',
      label: t('pane.renameTab'),
      icon: <IconPencil size={14} />,
      onSelect: () => startRename(menuTabSurface),
    }] : []),
    {
      key: 'rename-pane',
      label: t('pane.rename'),
      icon: <IconPencil size={14} />,
      onSelect: startPaneRename,
    },
    ...continueAccount.mainItems,
    ...continueInAgentItems,
    ...claudeRewindItems,
    ...fenceItems,
    ...handItems,
    ...(canShareRemote ? [{
      key: 'share-remote-pane',
      label: sharePeers.length === 1 ? t('a2aShare.menuOne', { pc: sharePeers[0] }) : t('a2aShare.menu'),
      icon: <IconComputer size={14} />,
      onSelect: () => setShareDialogOpen(true),
    }] : []),
    ...(canLinkRemote ? [{
      key: 'link-remote-pane',
      label: t('a2aLink.menu'),
      icon: <IconComputer size={14} />,
      onSelect: () => setLinkDialogOpen(true),
    }] : []),
    {
      key: 'mute-notifications',
      label: paneMuted ? t('pane.unmuteNotifications') : t('pane.muteNotifications'),
      icon: paneMuted ? <IconBell size={14} /> : <IconBellOff size={14} />,
      onSelect: togglePaneMuted,
    },
    {
      key: 'stash',
      label: t('pane.stash'),
      shortcut: stashChord ?? undefined,
      icon: <IconEyeOff size={14} />,
      disabled: stashDisabled,
      title: stashTooltip,
      onSelect: stashThisPane,
    },
    {
      key: 'zoom',
      label: t('settings.prefix.toggleZoom'),
      icon: (
        <span aria-hidden="true" className="font-mono text-[13px] leading-none">
          {isZoomed ? '⤡' : '⤢'}
        </span>
      ),
      active: isZoomed,
      separatorBefore: true,
      onSelect: toggleZoom,
    },
    // #1237 — snap the RUNNING panes into a saved arrangement. Menu-only on
    // purpose: a sixth cluster button would break the five-button width
    // contract (PANE_ACTIONS_CLUSTER_WIDTH, two DESIGN.md rulings), and the
    // verb is workspace-level, not pane-level — the ⋮/right-click menu is the
    // chrome-free home for it. Non-destructive twin of the palette's
    // "Layout: X" (applyLayoutTemplate), which replaces panes with empty leaves.
    ...layoutTemplates.map((tmpl, i) => ({
      key: `snap-${tmpl.id}`,
      label: `${t('pane.snapMenuPrefix')}${tmpl.name}`,
      icon: <IconGrid size={14} />,
      separatorBefore: i === 0,
      onSelect: () => { useStore.getState().snapToLayoutTemplate(tmpl.id); },
    })),
  ].filter((item) => !shadow || !(HIDDEN_ON_SHADOW.has(item.key) || item.key.startsWith('snap-'))), [
    t, onSplitHorizontal, onSplitVertical, moveTabItems, onAddBrowser, newBrowserLabel, onAddPrivateBrowser, chromeProfile.mainItems, browserPolicy.mainItems, onAddRemote,
    onSplitHorizontalRemote, onSplitVerticalRemote, startPaneRename,
    menuTabSurface, startRename, canLinkRemote, canShareRemote, sharePeers, paneMuted, togglePaneMuted, continueAccount.mainItems, continueInAgentItems, claudeRewindItems, fenceItems, handItems,
    stashChord, stashDisabled, stashTooltip, stashThisPane, isZoomed, toggleZoom,
    layoutTemplates, shadow, splitRightKey, splitDownKey,
  ]);

  const commitPaneRename = () => {
    // Escape set the cancel flag — discard without persisting and reset it.
    if (paneRenameCancelRef.current) {
      paneRenameCancelRef.current = false;
      setPaneRenameError(null);
      setPaneEditing(false);
      return;
    }
    if (paneRenamePendingRef.current) return;
    paneRenamePendingRef.current = true;
    // Empty clears the custom label (reverts to the auto name). The renderer is
    // not the label authority — route through MetadataStore so the change
    // persists (metadata.json) and relays back via pane.metadata.changed. A
    // refusal keeps the editor open with its reason; Escape discards.
    void window.electronAPI.metadata.setLabel(paneId, workspace.id, paneEditName.trim())
      .then((res) => {
        if (res.ok) {
          setPaneRenameError(null);
          setPaneEditing(false);
        } else {
          setPaneRenameError(t(paneLabelRejectionKey(res.code)));
        }
      }, () => setPaneRenameError(t('pane.renameError.failed')))
      .finally(() => { paneRenamePendingRef.current = false; });
  };

  // Always render the strip — even for a single surface — so the X button is
  // reachable. Pane.tsx's handleCloseSurface cascades into closePane when the
  // last surface is removed, so this is also the only mouse path to dismantle
  // a split. Hiding it left users unable to close split panes (the keyboard
  // shortcut Ctrl+W now mirrors the same cascade, but the X must exist too).

  const handleDragStart = (e: React.DragEvent<HTMLDivElement>, surfaceId: string) => {
    // Shared with WorkTabs (tabDragSource.ts): exports the pane as text/plain
    // and records this tab as the one an in-app drop would move.
    if (startTabDrag(e, { workspace, paneId, surfaceId })) dragStartTimeRef.current = Date.now();
  };

  // #3547 — the strip is a drop zone for a tab dragged from any pane of this
  // workspace (tabStripDrop.tsx).
  const stripDrop = useTabStripDrop({
    workspaceId: workspace.id,
    paneId,
    surfaces,
    ownStrip,
    tabIdAttr: 'data-surface-tab-id',
  });

  const handleTabClick = (surfaceId: string) => {
    // Suppress click-after-dragend so a drop on an external surface does not
    // also switch the active tab on return. Mirrors WorkspaceItem.handleClick.
    if (Date.now() - dragStartTimeRef.current < 200) return;
    onSelect(surfaceId);
  };

  return (
    <div
      // Bridge P1.6 — h-10 (40px chrome module): matches sidebar header/footer,
      // deck tabs, and the agent toolbar so all top/bottom hairlines align.
      // Adapted from MonoCode (hardbeat920/monocode@6bd432ca, src/app/shell/TitleBar.tsx), MIT License, Copyright (c) 2026 Nick
      data-pane-focused={paneActive && tabAccent ? 'true' : undefined}
      className="wmux-pane-header flex items-center h-10"
      // The strip's bottom hairline lines up with the deck header and the
      // titlebar seam. Focus is a tone change on that hairline (and an accent
      // bar under the focused pane's active tab, ui.css) — never a second
      // full-width accent line.
      style={{
        boxShadow: `inset 0 -1px 0 ${paneActive ? 'var(--line-strong)' : 'var(--stroke)'}`,
        // With no action cluster the corner zoom/maximize button is drawn
        // absolutely over this strip's right end, so the strip's flow content
        // stops short of it. With a cluster there is nothing to clear — the
        // zoom verb is one of its buttons.
        paddingRight: atPaneCorner ? paneHeaderTailGap({ clusterShown: paneClusterWidth({ mode }) > 0 }) : 0,

      }}
      data-pane-tabs-active={paneActive ? 'true' : undefined}
      // Right-click the header for the same actions at any width. This is what
      // keeps a pane too narrow even for ⋮ from being a dead end for the mouse.
      onContextMenu={handleHeaderContextMenu}
      {...tokenAttrs('bgMantle', 'bg')}
      {...tokenAttrs('bgSurface', 'border')}
    >
      {/* #645 — pane move grip. First in the strip, OUTSIDE the scroll region,
          so it stays reachable however many tabs there are. Never on a tab
          itself: tabs own an HTML5 drag that exports terminal text. */}
      {!readOnly && <PaneDragGrip paneId={paneId} workspaceId={workspace.id} />}

      {/* Workspace tag dot — outside the scroll region so it stays visible
          however many tabs there are (it identifies the workspace, not a tab). */}
      {tabTagColor && (
        <span
          data-pane-tag-dot
          className="w-1.5 h-1.5 rounded-full shrink-0 ml-1"
          style={{ background: tabTagColor }}
          aria-hidden="true"
        />
      )}

      {/* Protected pane: one muted padlock for the pane (its own Chrome), not
          on a tab — an in-app browser tab is not covered. */}
      {browserPolicy.summary && (
        <span
          className="shrink-0 ml-1 flex items-center text-[var(--text-muted)]"
          role="img"
          aria-label={`${t('pane.browserPolicyPaneLock')} · ${browserPolicy.summary}`}
          title={`${t('pane.browserPolicyPaneLock')} · ${browserPolicy.summary}`}
          data-protected-pane
        >
          <IconLock size={12} />
        </span>
      )}

      {/* Muted pane: one muted bell-off, same weight as the padlock above. */}
      {paneMuted && !shadow && (
        <span
          className="shrink-0 ml-1 flex items-center text-[var(--text-muted)]"
          role="img"
          aria-label={t('pane.notificationsMuted')}
          title={t('pane.notificationsMuted')}
          data-pane-muted
        >
          <IconBellOff size={12} />
        </span>
      )}

      {/* Scroll region: pane label + tabs share the horizontal overflow so the
          action cluster below stays pinned to the right on narrow panes. */}
      <div
        ref={stripDrop.listRef}
        className="wmux-surface-tablist relative flex items-center gap-1 px-1 flex-1 min-w-0 overflow-x-auto h-full"
        onDragOver={stripDrop.onDragOver}
        onDragLeave={stripDrop.onDragLeave}
        onDrop={stripDrop.onDrop}
      >
      {stripDrop.caret}
      {/* P2 — pane identity + double-click rename. A distinct element/handler
          from the surface tabs (different store: pane label via MetadataStore vs
          surface.title), so the two renames never collide. */}
      {/* #1021 — with exactly one tab and no user rename, the auto label
          (`w{ws}-{ordinal}`) is a second name for the thing the tab already
          names, on a segment that owns reserved width and answers only
          double-click. Fold it away in that case; it comes back the moment
          the pane gains a second tab (a deliberate structural act, so the
          layout shift lands on an interaction, not on idle chrome), when the
          user names the pane (explicit intent to see it), or while the rename
          editor is open (reachable from the pane-actions menu). */}
      {(paneEditing || hasUserLabel || (paneSurfaceCount ?? surfaces.length) > 1) && (paneEditing ? (
        <>
        <input
          ref={paneInputRef}
          data-pane-label-input
          className="ui-mini-input text-[var(--text-main)] text-[10px] font-mono px-1 py-0 mx-1 border border-[var(--accent-blue)] max-w-[150px] shrink-0"
          value={paneEditName}
          maxLength={64}
          placeholder={paneAutoName}
          aria-invalid={paneRenameError ? true : undefined}
          aria-describedby={paneRenameError ? `pane-rename-error-${paneId}` : undefined}
          title={paneRenameError ?? undefined}
          onChange={(e) => setPaneEditName(e.target.value)}
          onBlur={commitPaneRename}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitPaneRename();
            else if (e.key === 'Escape') {
              // Flag the cancel BEFORE exiting edit mode so the unmount-blur's
              // commitPaneRename discards instead of saving.
              paneRenameCancelRef.current = true;
              setPaneRenameError(null);
              setPaneEditing(false);
            }
            e.stopPropagation();
          }}
          onClick={(e) => e.stopPropagation()}
          {...(paneRenameError ? tokenAttrs('danger', 'border') : tokenAttrs('accent', 'border'))}
          style={paneRenameError ? { borderColor: 'var(--accent-red)' } : undefined}
        />
        </>
      ) : (
        <span
          data-pane-label
          className="shrink-0 px-2 h-full flex items-center text-[10px] font-mono text-[var(--text-muted)] hover:text-[var(--text-sub)] border-r border-transparent cursor-pointer select-none truncate max-w-[170px]"
          onDoubleClick={readOnly ? undefined : startPaneRename}
          title={paneDisplay}
          {...tokenAttrs('textMuted', 'text')}
        >
          {paneDisplay}
        </span>
      ))}
      {surfaces.map((s) => (
        <div
          key={s.id}
          draggable={!readOnly && editingId !== s.id}
          onDragStart={(e) => handleDragStart(e, s.id)}
          onDragEnd={endTabDrag}
          // Tab pill: 30px, 6px radius, centered in the 40px strip. Active =
          // --selection fill + full text; inactive = 50% text, hover fill.
          // pr-3 keeps the 12px right padding the close button's refund uses.
          data-active={s.id === activeSurfaceId ? 'true' : undefined}
          data-surface-tab-id={s.id}
          className={`wmux-surface-tab group flex items-center gap-2 pl-3 pr-3 cursor-pointer text-[13px] transition-colors ${
            s.id === activeSurfaceId
              ? 'text-[var(--text-main)]'
              : 'text-[color-mix(in_srgb,var(--text-main)_50%,transparent)] hover:text-[var(--text-main)] hover:bg-[var(--hover-fill)]'
          }`}
          {...tokenAttrs('textMain', 'text')}
          onClick={() => handleTabClick(s.id)}
          onDoubleClick={readOnly ? undefined : () => startRename(s)}
          // Hover shows the terminal's working directory (cwd is always present
          // once the shell renders its first prompt; before that, the name).
          // A remote tab leads with WHERE it runs: its title is an OSC title
          // from the other machine's shell, so it reads exactly like a local
          // one — "C:\Program Files\…\pwsh" on both — and the path it shows
          // does not exist on this machine.
          title={editingId === s.id ? undefined : (
            // Protection covers the pane's own Chrome; an in-app browser tab
            // beside it is not behind the pane's site policy.
            (browserPolicy.summary && s.surfaceType === 'browser'
              ? `${surfaceTabTooltip(s, t)}\n${t('pane.browserPolicyInAppNotCovered')}`
              : surfaceTabTooltip(s, t)) + continuedNote(s)
          )}
        >
          <SurfaceTabStatusDot ptyId={s.ptyId} active={s.id === activeSurfaceId} />
          {/* #1140 dogfood — a remote tab was indistinguishable from a local
              one: same glyph, and a title the remote shell sets to a path that
              looks local. Same icon the ⋮ menu's remote entries use, so the
              action and the tab it produces read as one thing. */}
          {s.surfaceType === 'remote-terminal' && (
            <RemoteSurfaceGlyph label={t('surface.remoteTerminal')} />
          )}
          {s.surfaceType === 'browser' && <BrowserAgentTabMark surfaceId={s.id} />}
          {continuedLines(s).length > 0 && (
            <span
              className="shrink-0 flex text-[var(--text-muted)]"
              role="img"
              aria-label={continuedLines(s).join(', ')}
              data-continued-link={s.continuedIn && surfaces.some((p) => p.id === s.continuedIn) ? 'in' : 'from'}
            >
              {s.continuedIn && surfaces.some((p) => p.id === s.continuedIn) ? <IconExternalLink size={12} /> : <IconCornerUpLeft size={12} />}
            </span>
          )}
          {/* Private browser tab: the same padlock a private channel carries. */}
          {isPrivateBrowserSurface(s) && (
            <span className="shrink-0" role="img" aria-label={t('browser.privateTab')} data-private-browser-tab>
              <IconLock size={12} />
            </span>
          )}
          <SurfaceTabMarkerDot ptyId={s.ptyId} />
          {editingId === s.id ? (
            <input
              ref={inputRef}
              className="ui-mini-input text-[var(--text-main)] text-xs font-mono px-1 py-0 border border-[var(--text-muted)] max-w-[120px]"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onBlur={() => commitRename(s.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename(s.id);
                if (e.key === 'Escape') {
                  tabRenameCancelRef.current = true;
                  setEditingId(null);
                }
              }}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span className="truncate max-w-[120px]">
              {tabLabel(s)}
            </span>
          )}
          {/* X close button — always visible, not just on hover. The glyph is
              ~7px and now sits in a real 24px box. The only refund is `-mr-1.5`,
              into the tab cell's own 12px right padding: a LEFT refund would put
              the box over the last 2px of the tab title — and over the rename
              input when the tab is being renamed — so a click meant for the end
              of the name would close the tab instead. The 30px pill absorbs
              the height, so no vertical refund is needed either. */}
          {!readOnly && <button
            data-surface-tab-close
            className={`${HIT_TARGET_24} ${FOCUS_RING} ui-icon-btn ui-icon-btn-danger -mr-1.5 leading-none`}
            onClick={(e) => { e.stopPropagation(); onClose(s.id); }}
            // A strip of four buttons all saying "Close tab" says nothing about
            // WHICH tab closes, so both the tooltip and the accessible name
            // carry the tab's own label — and they say the same thing, which is
            // the point of having two of them.
            title={t('surface.closeTabNamed', { name: tabLabel(s) })}
            aria-label={t('surface.closeTabNamed', { name: tabLabel(s) })}
            {...tokenAttrs('danger', 'accent')}
          >
            ✕
          </button>}
        </div>
      ))}
      {/* OFF by default, and deliberately so. #451 removed the discoverable
          new-terminal button because one pane = one terminal is the shape we
          recommend — splitting is the answer to "I want another terminal", and
          it already has two buttons in the cluster. A second terminal in the
          SAME pane stays reachable (Ctrl+T, now listed in the shortcuts panel)
          without being offered on the surface.
          This opt-in exists for the people who asked for it and is labelled
          experimental in Settings for exactly that reason: turning it on is
          choosing to break the rule for your own layout. */}
      {newTerminalButtonVisible && !readOnly && (
        <button
          className={`ui-icon-btn ${FOCUS_RING} w-6 h-6 shrink-0`}
          onClick={(e) => { e.stopPropagation(); onAddTerminal(); }}
          title={withShortcut(t('pane.newTerminal'), newTerminalKey)}
          aria-label={t('pane.newTerminal')}
          data-pane-action="new-terminal"
        >
          +
        </button>
      )}
      </div>
      {/* Absolute, so it escapes the tab strip's horizontal scroll: inline,
          a narrow pane clipped the reason down to its first letter. It sits
          outside the strip, which is `relative` for the tab drop caret and
          would otherwise clip it; the containing block is the pane root, just
          under the 40px header. */}
      {paneEditing && paneRenameError && (
        <span
          id={`pane-rename-error-${paneId}`}
          role="alert"
          data-pane-rename-error
          className="absolute left-2 top-11 z-20 max-w-[calc(100%-16px)] rounded border border-[var(--accent-red)] bg-[var(--bg-overlay)] px-2 py-1 text-[11px] leading-snug text-[var(--accent-red)]"
          title={paneRenameError}
          {...tokenAttrs('danger', 'text')}
        >
          {paneRenameError}
        </span>
      )}

      {(() => {
        const surface = surfaces.find((s) => s.id === activeSurfaceId);
        if (!chatViewEnabled || readOnly || !surface || (surface.surfaceType && surface.surfaceType !== 'terminal')) return null;
        return <div className="wmux-chat-toggle" data-chatv2={showsChatV2 || undefined} role="group"
          // Which kind of chat this is has no label of its own: the switch's name and tooltip say it.
          aria-label={showsChatV2 ? `${t('chat.viewMode')} \u00b7 ${t('chat.kind.chatOnly')}` : t('chat.viewMode')}
          title={showsChatV2 ? `${t('chat.kind.chatOnly')}. ${t('chat.kind.chatOnlyHint')}` : t('chat.viewMode')}>
          {(['terminal', 'chat'] as const).map((view) => <button key={view} type="button"
            className={FOCUS_RING} data-surface-view={view}
            aria-pressed={(surface.viewMode ?? 'terminal') === view}
            onPointerEnter={() => { if (view === 'chat') preloadChatViews(); }}
            onFocus={() => { if (view === 'chat') preloadChatViews(); }}
            onClick={(e) => { e.stopPropagation(); useStore.getState().setSurfaceViewMode(surface.id, view); }}>
            {t(`chat.${view}`)}
          </button>)}
        </div>;
      })()}

      {/* D2 — muted enforced-model badge on a role-bound TERMINAL pane. Amber
          stays reserved for alive+focus (DESIGN.md), so this rides the sub
          tones. A browser/diff/editor surface never launches an agent, so the
          badge would be a lie there — hence the surface-type gate, and the
          enforceability gate beside it (see showsEnforcedModelBadge).

          IN THE FLOW, not absolutely positioned over the strip. It used to be
          an `position: absolute; right: <arithmetic past the action cluster>`
          badge owned by Pane.tsx, and that arithmetic knew only about the
          cluster, the zoom/maximize corner and the supervision badge — never
          about this toggle, which is a flow child sitting exactly where the
          offset landed. On a fan-out pane in Chat view the model pill covered
          the second toggle button outright, so the switch read "Terminal
          <model>" and the Chat label was only visible peeking out behind it.
          A wider constant would not have fixed it: the toggle's width is its
          two translated labels, so every locale moves the target. Laying the
          badge out as a sibling is what makes overlap unrepresentable.

          The supervision ⟳ badge above it moved here for the same reason and
          in the same change: it was the other absolute span parked over this
          corner, and with no role binding in play it covered the Chat button
          by itself. Both are labels, not controls, so neither takes pointer
          events away from anything — and being in the flow, both now keep
          their own hover tooltip, which `pointer-events: none` used to eat. */}
      {resumeChip}
      <UsageLimitChip
        ptyId={surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId}
        compact={usageLimitCompact}
        readOnly={readOnly}
        workspaceId={workspace.id}
        paneId={paneId}
        cwd={surfaces.find((sf) => sf.id === activeSurfaceId)?.cwd}
      />
      <ProviderWaitChip ptyId={surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId} />
      {/* Keyed by pane session: an open card or Stop confirmation never carries over to another tab. */}
      <PaneTreePausedChip key={surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId ?? ''} ptyId={surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId} readOnly={readOnly} />
      <AgentStallChip ptyId={surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId} readOnly={readOnly} />
      <SiblingCollisionChip workspace={workspace} paneId={paneId} readOnly={readOnly} />
      <PaneFenceChip surface={surfaces.find((sf) => sf.id === activeSurfaceId)} />
      <HandChip ptyId={surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId} readOnly={readOnly} />
      <HeldDeliveryChip ptyId={surfaces.find((sf) => sf.id === activeSurfaceId)?.ptyId} paneId={paneId} surfaceId={activeSurfaceId ?? undefined} />
      {supervision && (
        <span
          data-pane-supervision={supervision.status}
          className={`shrink-0 px-[6px] rounded-[3px] font-mono text-[10px] leading-4 font-bold tracking-[0.04em] select-none ${
            supervision.status === 'stopped'
              ? 'text-[var(--bg-main)] bg-[var(--accent-red)]'
              : 'text-[var(--text-muted)] bg-[var(--bg-overlay)]'
          }`}
          title={supervisionLabel}
          aria-label={supervisionLabel}
        >
          {supervision.status === 'stopped' ? '⟳!' : '⟳'}
        </span>
      )}
      {enforcedLaunch && (
        <span
          data-pane-enforced-model
          // Shrinkable and capped, NOT shrink-0. A shrink-0 badge of unbounded
          // width is a second way to break this header: a long model id (a
          // dated full model name, say) takes its width out of the flow, and
          // since the action cluster is shrink-0 too, what gives way is the
          // right-hand end of the strip — the ⋮ that is the only way out of a
          // narrow pane. Capped at 96px so a long id truncates instead of
          // growing, and shrinkable so the badge, not the ⋮, is what yields
          // when the pane runs out of room.
          className="shrink min-w-0 max-w-[96px] truncate px-[5px] rounded-[3px] font-mono text-[10px] leading-4 tracking-[0.02em] text-[var(--text-muted)] bg-[var(--bg-surface)] border border-[var(--border-soft)] select-none"
          title={enforcedLaunchLabel}
          aria-label={enforcedLaunchLabel}
          {...tokenAttrs('textMuted', 'text')}
          {...tokenAttrs('bgSurface', 'bg')}
        >
          {/* The skip leads, so truncation eats the model id first: of the
              two, "this pane runs without permission prompts" is the fact the
              operator must not lose. Red text only, no fill — the destructive
              tint DESIGN.md allows at rest, as on the Deck mode chip's Danger. */}
          {enforcedLaunch.skipFlag && (
            <span data-pane-enforced-skip className="text-[var(--accent-red)]" {...tokenAttrs('danger', 'text')}>
              {t('pane.enforcedSkipBadge')}
            </span>
          )}
          {enforcedLaunch.skipFlag && enforcedLaunch.model ? ' · ' : ''}
          {enforcedLaunch.model}
        </span>
      )}
      {/* Provenance, not state: another PC started this workspace. Neutral
          like the model badge beside it, and shrinkable for the same reason. */}
      {remoteSpawnLabel && (
        <span
          data-pane-remote-spawn
          className="shrink min-w-0 max-w-[160px] truncate px-[5px] rounded-[3px] text-[10px] leading-4 text-[var(--text-muted)] bg-[var(--bg-surface)] border border-[var(--border-soft)] select-none"
          title={remoteSpawnLabel}
          {...tokenAttrs('textMuted', 'text')}
          {...tokenAttrs('bgSurface', 'bg')}
        >
          {remoteSpawnLabel}
        </span>
      )}

      {/* Right-aligned pane action cluster. Native next to the per-tab close
          button (same quiet chrome): boxless at rest, a subtle surface lift on
          hover, a keyboard-focus ring, and monochrome line icons from the
          shared system. Each button drives an EXISTING store action and its
          tooltip carries the same shortcut the keyboard already binds. */}
      {mode === 'full' && (
        <div
          className="flex items-center shrink-0 h-full pl-1 pr-0.5 gap-0.5 border-l border-transparent"
          data-pane-actions
        >
          {/* The "new terminal (tab in this pane)" button is not here: it lives
              in the tab strip above, behind the opt-in paneNewTerminalButton
              setting, because a second terminal in one pane breaks the one pane
              = one terminal concept. Ctrl+T stays bound either way. */}
          {/* A shadow's layout belongs to the host: no split, and a new
              browser (it opens on this computer) is left to the ⋮ menu. */}
          {!shadow && (<>
          <button
            className={`ui-icon-btn ${FOCUS_RING} w-6 h-6`}
            onClick={(e) => { e.stopPropagation(); onSplitHorizontal(); }}
            title={withShortcut(t('pane.splitRight'), splitRightKey)}
            aria-label={t('pane.splitRight')}
            data-pane-action="split-right"
          >
            <IconSplitRight size={14} />
          </button>
          <button
            className={`ui-icon-btn ${FOCUS_RING} w-6 h-6`}
            onClick={(e) => { e.stopPropagation(); onSplitVertical(); }}
            title={withShortcut(t('pane.splitDown'), splitDownKey)}
            aria-label={t('pane.splitDown')}
            data-pane-action="split-down"
          >
            <IconSplitDown size={14} />
          </button>
          <button
            className={`ui-icon-btn ${FOCUS_RING} w-6 h-6`}
            onClick={(e) => { e.stopPropagation(); onAddBrowser(); }}
            title={newBrowserLabel}
            aria-label={newBrowserLabel}
            data-pane-action="new-browser"
          >
            <IconBrowser size={14} />
          </button>
          </>)}
          {/* Stash — take this pane out of the layout, keep the session (#977).
              It sits next to ✕ with the same visual weight while one is fully
              reversible and the other kills an agent, so the tooltip says what
              happens rather than naming the verb: "the session keeps running"
              is the whole difference between the two buttons.

              Eye-off, not an archive box: the sidebar roster marks the stashed
              rows with the same eye pair (off = out of view, on = bring back),
              and this app already spends the archive glyph on channel archive —
              a one-way DEACTIVATION, which is the opposite of what stashing
              does. One pair, one meaning. */}
          <button
            className={`ui-icon-btn ${FOCUS_RING} w-6 h-6 ${stashDisabled ? 'opacity-40' : ''}`}
            // aria-disabled, not disabled: a disabled button drops out of the
            // tab order, so a keyboard user cannot reach it to READ why it is
            // unavailable. It stays focusable and explains itself.
            aria-disabled={stashDisabled || undefined}
            onClick={(e) => { e.stopPropagation(); stashThisPane(); }}
            title={
              !stashDisabled && stashChord
                ? withShortcut(stashTooltip, stashChord)
                : stashTooltip
            }
            aria-label={t('pane.stash')}
            data-pane-action="stash"
          >
            <IconEyeOff size={14} />
          </button>
          {/* Zoom/maximize — fourth action, visually separated from the surface
              actions by the same border-l divider the cluster uses against the
              tabs. Consolidates the old absolute-positioned corner maximize/
              restore controls (Pane.tsx) that overlapped this cluster. Pressed
              (accent) styling + aria-pressed convey the zoomed state. */}
          <div className="flex items-center border-l border-transparent ml-0.5 pl-1">
            <button
              className={`ui-icon-btn ${FOCUS_RING} w-6 h-6 ${isZoomed ? 'ui-icon-btn-active' : ''}`}
              onClick={(e) => { e.stopPropagation(); toggleZoom(); }}
              title={t('settings.prefix.toggleZoom')}
              aria-label={t('settings.prefix.toggleZoom')}
              aria-pressed={isZoomed}
              data-pane-action="zoom"
            >
              {/* Same ⤢/⤡ glyphs as the corner controls in Pane.tsx so zoom keeps
                  one visual identity whether the cluster is shown or hidden. */}
              <span aria-hidden="true" className="font-mono text-[13px] leading-none">
                {isZoomed ? '⤡' : '⤢'}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* Collapsed cluster — 31px instead of 142px. The same five actions, one
          click deeper, on a pane that cannot afford to show them side by side.
          Kept OUTSIDE the tab strip's scroll region and shrink-0 like the full
          cluster, so it stays pinned to the right edge. */}
      {mode === 'overflow' && (
        <div
          className="flex items-center justify-end shrink-0 h-full pl-1 pr-0.5 border-l border-transparent"
          style={foldedForChat ? { width: PANE_ACTIONS_CLUSTER_WIDTH } : undefined}
          data-pane-actions="overflow"
        >
          <button
            ref={overflowBtnRef}
            className={`ui-icon-btn ${FOCUS_RING} w-6 h-6 ${menuOpen ? 'ui-icon-btn-active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              // closeSubmenu, not closeMenu: it closes from the submenu too.
              if (menuOpen) { closeSubmenu(); return; }
              openMenuAt(e.currentTarget.getBoundingClientRect());
            }}
            title={t('pane.moreActions')}
            aria-label={t('pane.moreActions')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-pane-overflow-trigger
          >
            <span aria-hidden="true" className="font-mono text-[13px] leading-none">⋮</span>
          </button>
        </div>
      )}

      {menu && (
        <PaneActionsMenu
          key={menu}
          anchor={menuAnchor}
          triggerRef={overflowBtnRef}
          items={menu === 'browser-profile' ? chromeProfile.subItems : menu === 'continue-account' ? continueAccount.subItems : menu === 'move-to-pane' ? moveToPaneItems : menu === 'browser-profile-new' ? [] : menuItems}
          onClose={menu === 'main' ? closeMenu : menu === 'browser-profile' ? closeProfileSubmenu : menu === 'continue-account' ? closeContinueAccountSubmenu : menu === 'move-to-pane' ? closeMoveToPaneSubmenu : closeSubmenu}
          onEscape={menu === 'main' ? undefined : menu === 'browser-profile-new' ? openBrowserProfileMenu : menu === 'continue-account' ? backFromContinueAccount : menu === 'move-to-pane' ? backFromMoveToPane : backToMainMenu}
          initialFocusKey={menu === 'main' ? menuFocusKey : undefined}
          restoreFocusTo={menuOpenerRef}
        >
          {menu === 'browser-profile-new' && chromeProfile.newProfileForm}
        </PaneActionsMenu>
      )}
      {policyDialogOpen && (
        <BrowserPolicyDialog
          workspaceId={workspace.id}
          paneId={paneId}
          onClose={() => setPolicyDialogOpen(false)}
          onSaved={reloadBrowserPolicy}
        />
      )}
      {linkDialogOpen && (
        <A2aLinkDialog local={{ kind: 'pane', workspaceId: workspace.id, paneId }} onClose={() => setLinkDialogOpen(false)} />
      )}
      {shareDialogOpen && (
        <A2aShareDialog workspaceId={workspace.id} paneId={paneId} onClose={() => setShareDialogOpen(false)} />
      )}
      {continueInAgentFor && (
        <ContinueInAgentDialog
          ptyId={continueInAgentFor.ptyId}
          workspaceId={workspace.id}
          paneId={paneId}
          {...(continueInAgentFor.cwd ? { cwd: continueInAgentFor.cwd } : {})}
          onClose={() => setContinueInAgentFor(null)}
        />
      )}
    </div>
  );
}
