// Type-only: the workspace color tag id set lives with its palette + the
// normalize boundary in ./workspaceColors, so the values and the type cannot
// drift apart.
import type { WorkspaceColorId } from './workspaceColors';
import type { WorkspaceGroup } from './workspaceGroups';
// Type-only import (erased at build). AgentSlug is canonically declared in
// ./events; the reverse type-only edge (events → types) makes this a type-level
// cycle, which TypeScript resolves without any runtime import.
import type { AgentSlug } from './events';
import type { OrchestratorRoleBindings } from './orchestratorRole';
import type { PcRailPersisted } from './pcRail';
import type { SleepPreventionMode } from './sleepPrevention';
import type { StarPromptState } from './starPrompt';
import type { AgentSignalKind, TurnStopper } from './hooks/signal-types';
import type { DeadPaneRecovery } from './ptyRecovery';
import type { ShellPromptSignal } from './shellPrompt';
import type { A2aTaskActedBy } from './a2aTaskSupervisor';
import type { ChatV2Agent } from './chatv2/ipc';
import type { WorkspaceCompany } from './company';

/** BYOB M0 — which runtime serves as a workspace's orchestrator brain.
 *  'claude' = the Claude Agent SDK (default); 'hermes' = the generic ACP
 *  adapter with the Hermes Agent spawn spec; 'claude-pty' = the user's own
 *  Claude Code binary driven as an interactive TUI inside a deck-embedded pty
 *  (the subscription-safe hedge — see ClaudePtyBrainAdapter). New ACP vendors
 *  extend this union + a spawn spec — no new adapter code.
 *  TODO(#1904): brain runtime ids, not agent slugs (`hermes` and `claude-pty`
 *  have no registry row), so this union is not derived from agentIdentity.ts. */
export type BrainVendor = 'claude' | 'hermes' | 'claude-pty';

// === Surface: a single terminal instance within a Pane ===
/** A handoff from a tab at or close to its usage limit (Surface.handoff). */
export interface SurfaceHandoff {
  /** Epoch ms of the handoff. */
  at: number;
  /** Epoch ms the limit resets: from then the work can come back. */
  resetsAt: number;
  /** The commit checked out at the handoff: the other agent's changes are counted from it. */
  head?: string;
  /** The handoff note's first line: the request there that carries the note is not the owner's. */
  noteHead?: string;
}

export interface Surface {
  /** Presentation only: both views share the same live PTY. */
  viewMode?: 'terminal' | 'chat';
  /** A terminal tab the person opted into the worker fence: the agents wmux
   *  starts in it run fenced (main/agents/paneFence.ts). Off when absent. */
  workerFence?: boolean;
  id: string;
  ptyId: string;
  title: string;
  shell: string;
  cwd: string;
  /** `placeholder` is minted only by the browser build (wmux web `/app`) for a
   *  tab it cannot show; the desktop never creates or persists one. */
  surfaceType?: 'terminal' | 'browser' | 'editor' | 'preview' | 'diff' | 'board' | 'git' | 'review' | 'remote-terminal' | 'placeholder';
  browserUrl?: string;
  browserPartition?: string;
  editorFilePath?: string;
  /** `editor` surfaces only: 1-based line to scroll to when the tab was opened from `path:line`. */
  editorLine?: number;
  /** `editor` surfaces only: bumped each time a link re-targets the open tab, so the same line can be re-shown. */
  editorLineSeq?: number;
  /** `preview` surfaces only (#2150): the image or PDF the tab shows. */
  previewFilePath?: string;
  /**
   * `remote-terminal` surfaces only (#1086/#1091): which paired host and
   * which session on it this leaf mirrors. `ptyId` stays '' for these, same
   * convention as `browser` — every ptyId-gated check in the codebase
   * (a2aAddressing, deckBrain, the reconcile loop) already excludes an empty
   * ptyId, so a remote-terminal surface is invisible to local-PTY logic
   * without touching those sites. `remoteSessionId` is the durable identity
   * (the remote daemon's own session id, `/api/stream?session=` key); the
   * live SSE attach handle is ephemeral render-time state, not persisted here.
   */
  remoteHostId?: string;
  remoteSessionId?: string;
  /**
   * #1329 — which workspace on the remote host `remoteSessionId` belongs to.
   *
   * The remote daemon groups its live sessions into `/api/workspaces` rows by
   * each session's `WMUX_WORKSPACE_ID`, and that listing is the ONLY channel
   * carrying per-session agent metadata (`agentName`/`agentStatus`) to this
   * desktop. Without the workspace id there is nothing to ask the host about,
   * so a split-remote pane's agent stayed invisible to both the sidebar roster
   * and `pane_list` no matter how long it ran (#1322).
   *
   * Persisted with the pane tree on purpose: a restored remote-terminal
   * surface re-registers its own liveness feed on the next app start with no
   * extra plumbing. Absent on surfaces minted before #1329 and on any future
   * "attach to a session somebody else started" flow that does not know the
   * host's workspace id — both simply get no agent metadata, never an error.
   */
  remoteWorkspaceId?: string;
  /**
   * #1129 — did THIS desktop mint `remoteSessionId`, or is the tab merely a
   * view onto a session that already existed on the host?
   *
   * Only an owned session is destroyed when its tab closes. The distinction
   * is the whole safety of that teardown: the "add remote pane" flow mints a
   * one-shot session (and, with it, the workspace row the daemon derives from
   * its `WMUX_WORKSPACE_ID`) that nothing else will ever reap, whereas the
   * planned "open this mirror session as a tab" bridge (#1091's direction
   * call) points at somebody's running work — closing a view of it must not
   * end it. Absent/false means not owned, so any future construction site is
   * non-destructive by default.
   */
  remoteOwned?: boolean;
  /** J2 — diff 서피스: 대상 태스크 id. diff 내용은 파생 데이터(열 때마다 재계산). */
  diffTaskId?: string;
  /**
   * 워크스페이스 diff 서피스 — 대상 repo(worktree toplevel) 절대경로.
   * diffTaskId와 상호배타: 이 필드가 있으면 태스크 역참조 없이 repo를 직접
   * 대조한다(diff:resolveRepo가 정규화한 값만 담김). diff 내용은 파생 데이터.
   */
  diffRepoPath?: string;
  /**
   * J3 F1 — diff 서피스의 태스크 owner(부모) 워크스페이스 id. diff 서피스는 자식
   * 태스크 워크스페이스에 붙지만 task.mission.* RPC는 owner 스코프라(daemon
   * listMissions·close authz), 그 조회·close·PR는 이 owner id를 verifiedWorkspaceId로
   * 써야 태스크를 찾는다. 담는 값 = fan-out을 실행한 부모 ws id.
   */
  diffOwnerWorkspaceId?: string;
  scrollbackFile?: string;  // surfaceId used as filename for scrollback dump
  /** True once the user manually renamed this tab; blocks shell-set (OSC 0/2) titles. */
  titleLocked?: boolean;
  /** While titleLocked: the title the first rename replaced. Clearing the
   *  rename restores it, and the next shell-set title takes over from there.
   *  Not refreshed from OSC titles while locked — an agent retitles its tab
   *  many times a second, and each refresh would be a store write. */
  autoTitle?: string;
  /**
   * The name the user deliberately gave this terminal through wmux's own
   * rename (the tab rename UI). Written only by that rename path — never by
   * an OSC title, and never by the code paths that lock a title for their own
   * reason (account login, GitHub connect). This is the A2A party name's
   * highest-precedence source; a title (`title`) set by a program is the
   * separate, setting-gated source.
   */
  userName?: string;
  /** "Continue in another agent": the tab this one's work went on in, and on
   *  that tab, the held one it came from. Each tab's tooltip names the other. */
  continuedIn?: string;
  continuedFrom?: string;
  /** On the tab a handoff left from at (or close to) its usage limit: once
   *  that limit resets, the tab offers to bring the work back. */
  handoff?: SurfaceHandoff;
  /**
   * #2398 — this surface replaces a session the daemon confirmed dead, and has
   * not created its replacement yet. Carried with the surface (and so saved
   * with it) until the replacement pty is bound, so a restart before the pane
   * is shown keeps the source session, the WSL target, both cwd candidates and
   * the resume binding. Untrusted on load: loadSession re-validates it.
   */
  pendingRecovery?: DeadPaneRecovery;
}

// === Pane: either a leaf (has surfaces) or a branch (has children) ===
export interface PaneLeaf {
  id: string;
  type: 'leaf';
  surfaces: Surface[];
  activeSurfaceId: string;
  metadata?: PaneMetadata;
  /**
   * P2 — per-workspace, monotonically-assigned pane number used to build a
   * stable unique auto display name `w<wsOrdinal>-<ordinal>(<agent>)`. Layout
   * state (NOT MetadataStore): it persists via the `...pane` spread in
   * cloneWithScrollback/buildSessionData and is untouched by onPaneDeleted, so
   * a closed pane's number is never recycled. Optional only for backward-compat
   * with pre-P2 sessions — loadSession backfills any missing values, and every
   * live construction path assigns one via `assignPaneOrdinals`.
   */
  ordinal?: number;
  /**
   * Per-pane notification mute. Same contract as the workspace flag
   * (WorkspaceMetadata.notificationsMuted): the notification is still
   * recorded and the sidebar still shows the pane's state, but toast, sound,
   * ring, taskbar flash and OS toast are skipped. Layout state like `ordinal`,
   * so it persists via the `...pane` spread. undefined === false.
   */
  notificationsMuted?: boolean;
  /**
   * The terminal-kind tab that last gave up the focus in this leaf. While a
   * work tab (editor, browser…) holds the focus, the split's terminal column
   * keeps drawing this tab, so a file opened from the second tab stays beside
   * it. Layout state like `ordinal`; read only through `splitShownTerminal`,
   * which ignores it unless it names a terminal-kind tab still in this leaf.
   */
  splitTerminalId?: string;
}

// === Pane Metadata: optional descriptive labels for external tooling ===
// Total serialized size capped at PANE_METADATA_MAX_BYTES so a misbehaving
// caller can't bloat session.json. Branches never carry metadata — only leaves.
export interface PaneMetadata {
  label?: string;
  role?: string;
  status?: string;
  custom?: Record<string, string>;
  updatedAt?: number;
}

export const PANE_METADATA_MAX_BYTES = 8 * 1024;
export const PANE_METADATA_LABEL_MAX = 64;
export const PANE_METADATA_ROLE_MAX = 64;
export const PANE_METADATA_STATUS_MAX = 128;
export const PANE_METADATA_CUSTOM_KEY_MAX = 64;
export const PANE_METADATA_CUSTOM_MAX_ENTRIES = 32;

export interface PaneBranch {
  id: string;
  type: 'branch';
  direction: 'horizontal' | 'vertical';
  children: Pane[];
  sizes?: number[];
}

export type Pane = PaneLeaf | PaneBranch;

// === Stashed pane: owned by a workspace, absent from its layout ===
/**
 * A pane the user took OUT of the layout without killing it. The daemon session
 * keeps running and replays on the way back; only the React tree lets go. Every
 * "what does this workspace own" question (PTY reconcile, teardown, the pane
 * cap, ordinal high-water, A2A address resolution) must count these — see
 * `getWorkspaceLeafPanes`.
 *
 * There is deliberately no `liveness` field: whether a stashed pane is still
 * alive is DERIVED from its surfaces' ptyIds (see `stashedPaneLiveness`).
 * Storing it would create a second truth that reconcile could drift from.
 */
export interface StashedPane {
  pane: PaneLeaf;
  /**
   * Where it sat when it was stashed. Enough to put it back NEXT TO ITS FORMER
   * NEIGHBOUR — not to rebuild the original topology. When the sibling was a
   * branch we anchor on that branch's first leaf, which loses the parent shape,
   * so unstash creates a fresh branch beside the anchor rather than restoring
   * the old one. The UI copy says "next to its former neighbour" for that
   * reason; anything stronger would be a promise the data cannot keep.
   */
  origin?: {
    /** The sibling leaf it was attached beside. */
    anchorPaneId: string;
    direction: 'horizontal' | 'vertical';
    /** True when the stashed pane was the FIRST child of the split. */
    sourceFirst: boolean;
    /** Exactly two entries: [stashed, anchor] in child order. */
    sizes?: number[];
  };
  stashedAt: number;
}

// === Workspace Profile ===
// Per-workspace process profile applied to NEW panes only. Generic by design:
// it carries environment variables and an optional startup command, so it can
// drive Claude/Codex/Gemini config dirs, SSH wrappers, or any CLI tool without
// the app hardcoding a provider. This is environment separation for new child
// PTYs — NOT an OS-level security sandbox.
//
// Stored on Workspace (persisted in session.json), deliberately NOT on
// WorkspaceMetadata: metadata is published over event/RPC paths and is the
// wrong surface for user-entered, potentially secret-adjacent values.
export interface WorkspaceProfile {
  /** Env vars merged into new PTYs after the safe-inherited baseline. */
  env?: Record<string, string>;
  /** Optional command written into each new pane's shell after creation. */
  defaultPaneCommand?: string;
  /**
   * Starting directory for new terminals in this workspace. Overrides the
   * global startupDirectory setting; overridden by split CWD inheritance.
   * Tolerant at spawn time: a missing/invalid path falls back to homedir
   * (validateCwd in pty.handler), so a disconnected drive never hard-fails.
   */
  startupCwd?: string;
  /** New terminals in this workspace start opted into the worker fence
   *  (Surface.workerFence). Off when absent. */
  fenceAgents?: boolean;
  /**
   * Shell for new terminals in this workspace: a path the app's shell
   * detection reports (shell:list). Absent = the global default shell. A
   * value no longer detected falls back to the global default with a notice
   * (renderer utils/paneShell.ts); main still applies its shell allowlist.
   */
  shell?: string;
  /**
   * With a WSL `shell`: the distribution new terminals boot (a name from
   * shell:wsl-distros). Absent = the Terminal › WSL distribution setting.
   */
  wslDistro?: string;
}

// Validation caps — enforced by shared/workspaceProfile.ts.
export const WORKSPACE_PROFILE_MAX_ENV_ENTRIES = 64;
export const WORKSPACE_PROFILE_ENV_KEY_MAX = 128;
export const WORKSPACE_PROFILE_ENV_VALUE_MAX = 8192;
export const WORKSPACE_PROFILE_COMMAND_MAX = 4096;
export const WORKSPACE_PROFILE_STARTUP_CWD_MAX = 1024;
export const WORKSPACE_PROFILE_SHELL_MAX = 1024;

// === Workspace: a named collection of panes ===
export interface Workspace {
  id: string;
  name: string;
  rootPane: Pane;
  activePaneId: string;
  metadata?: WorkspaceMetadata;
  /** Per-workspace process profile (env + startup command) for new panes. */
  profile?: WorkspaceProfile;
  /** Set when the workspace is a company-mode company (shared/company.ts). */
  company?: WorkspaceCompany;
  /**
   * Optional user-assigned color tag (see shared/workspaceColors.ts). Purely a
   * visual label for telling workspaces apart at a glance — it never carries
   * agent/git/state meaning, which keep their own indicators. Undefined = no
   * tag, which is the default and renders exactly as today.
   */
  color?: WorkspaceColorId;
  /**
   * Optional sidebar group (#3069, shared/workspaceGroups.ts): the id of one of
   * the session's `workspaceGroups`. Display-only — it decides which header
   * the row is listed under and nothing else. Undefined = top level.
   */
  groupId?: string;
  /**
   * P2 — stable workspace number for the `w<wsOrdinal>` prefix of pane auto
   * names. Allocated from the global high-water `nextWorkspaceOrdinal` at
   * creation and never changed by reorder/rename, so the coordinate is stable
   * even as the sidebar order or display `name` change. Independent from
   * `name` (the editable "Workspace N"/"Backend" label). Optional only for
   * pre-P2 session backward-compat — loadSession backfills it.
   */
  wsOrdinal?: number;
  /**
   * P2 — per-workspace high-water counter for `PaneLeaf.ordinal`. A new pane
   * (split) takes this value, then it increments; closing a pane never
   * decrements it, so ordinals are never recycled. Persisted on the workspace
   * (auto via the `...ws` spread in buildSessionData) and recomputed as
   * `max(leaf.ordinal)+1` on load for resilience. Optional only for pre-P2
   * backward-compat.
   */
  nextPaneOrdinal?: number;
  /**
   * Panes the user stashed out of the layout. They are NOT in `rootPane`, but
   * the workspace still owns them and their daemon sessions are still running.
   * Optional for backward-compat with pre-stash sessions (the `wsOrdinal`
   * precedent) — loadSession normalizes it and stashPane creates it on demand.
   */
  stashedPanes?: StashedPane[];
}

// === Cross-Pane Search (T-A) ===
export interface PaneSearchResult {
  paneId: string;
  surfaceId: string;
  ptyId: string;
  lineIdx: number;             // logical line idx (post wrap-coalesce — see T-B)
  /**
   * Physical row index of the FIRST row composing the matched logical line.
   * This is the value to feed into `xterm.scrollToLine(...)` — feeding
   * `lineIdx` instead would land on the wrong row when wrap-coalescing
   * collapsed multiple physical rows into one logical line. (I6 fix.)
   */
  physicalBaseY: number;
  text: string;                // matched logical line, ≤500 chars
  contextBefore: string[];     // up to N (default 2) lines, each ≤500 chars
  contextAfter: string[];
  paneLabel?: string;          // optional — populated when PR #16 metadata is present
}

export interface PaneSearchResponse {
  resultShapeVersion: 1;       // literal type, not number — for exhaustive switches
  results: PaneSearchResult[];
  truncated: boolean;
  totalMatches: number;
  workspaceId: string;
}

// === Notification ===
export type NotificationType = 'info' | 'warning' | 'error' | 'agent';

/**
 * What KIND of event produced a notification, independent of its severity
 * `type`. `type: 'agent'` alone conflated four very different events — a main
 * agent finishing its turn, a subagent finishing, an approval prompt waiting
 * on the user, and a channel nudge — so the only way to quiet subagent chatter
 * was a global mute that also killed the approval signal the user actually
 * needs (#516).
 *
 *   agent-turn — main agent finished its turn / is ready for input
 *   subagent   — a subagent finished (the noisiest class by far)
 *   approval   — the agent is BLOCKED waiting on the user (never mute by default)
 *   terminal   — OSC 9/99/777 desktop notification from a terminal program
 *   system     — process exit, supervision, channel nudge, external `notify` RPC
 *
 * Optional on the wire: an emitter that doesn't set it produces an
 * uncategorized notification, which no category mute can suppress (fail open —
 * a mute must never silence something we can't classify).
 */
export type NotificationCategory =
  | 'agent-turn'
  | 'subagent'
  | 'approval'
  | 'terminal'
  | 'system';

/** Category rows rendered in Settings, in display order. */
export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = [
  'agent-turn',
  'subagent',
  'approval',
  'terminal',
  'system',
];

export interface Notification {
  id: string;
  // Optional: app-level / workspace-level notifications (e.g. from MCP `notify` RPC
  // without an originating PTY) have no specific surface. Renderer resolves the
  // active surface from store when displaying, or treats it as workspace-scoped.
  surfaceId?: string;
  // Originating PTY, when the notification came from a specific terminal.
  // Strongest click-jump signal for the panel row (focusNotificationTarget);
  // surfaceId above is the durable fallback once the PTY has died or been
  // reconnected (surface ids outlive PTYs).
  ptyId?: string;
  workspaceId: string;
  type: NotificationType;
  title: string;
  body: string;
  /** Event class (#516). Undefined for records written before categories existed. */
  category?: NotificationCategory;
  timestamp: number;
  read: boolean;
}

// === Workspace Metadata ===
export interface WorkspaceMetadata {
  gitBranch?: string;
  cwd?: string;
  listeningPorts?: number[];
  lastNotification?: number;
  status?: string;
  progress?: number;
  agentName?: string;
  agentStatus?: AgentStatus;
  // Per-workspace notification mute (Notification System Expansion T4).
  // Policy A4: "surface off, data preserved" — muted workspaces still
  // record notifications in the panel, but the bell badge math excludes
  // them, and the listener (T7) skips toast/sound/ring/flashFrame.
  // undefined === false === not muted.
  notificationsMuted?: boolean;
  // "Wake the agent on PR events": when a PR event (CI failed, checks passed,
  // a review comment, a merge conflict) arrives for this workspace and no
  // brain hears it, write one pointer line into the agent pane that owns the
  // PR (renderer/hooks/fanoutCallerNudge.ts). undefined === true === on.
  wakeOnPrEvents?: boolean;
  // "Checks passed" is its own, lower-priority switch: undefined === false.
  wakeOnPrChecksPassed?: boolean;
  // ── X1 workspace-context sidebar (schema-freeze §2, additive) ──
  /** True when gitBranch comes from a linked worktree, not the main checkout. */
  gitIsWorktree?: boolean;
  /** PR for the current branch, from `gh pr view --json` (5 min TTL cache).
   *  Absent when gh is not installed or no PR exists. `null` clears. */
  pr?: PrStatus | null;
  /** Dirty count + ahead/behind vs upstream (git status --porcelain=v2,
   *  15 s TTL cache). Absent outside a repo. `null` clears. */
  gitSync?: GitSyncStatus | null;
  /** Latest notification.received summary for the sidebar line. */
  lastNotificationText?: LastNotificationText;
}

/** X1 — PR status for the current branch (schema-freeze §2). */
export interface PrStatus {
  number: number;
  state: 'open' | 'draft' | 'merged' | 'closed';
  checks: 'pending' | 'passing' | 'failing' | null;
  url: string;
  /** Set only when `checks` is 'failing' because of cancelled checks alone:
   *  'running' while another check still runs, 'settled' once none does. A job
   *  that never got a machine ends cancelled, so this is no failure to fix. */
  cancelled?: 'running' | 'settled';
  /** Set (true) only when GitHub reports the PR as conflicting with its base;
   *  absent otherwise (additive, read in the same `gh pr view` call). */
  conflicting?: true;
  /** The PR head commit (`headRefOid`), read in the same `gh pr view` call.
   *  Keys the PR owner nudge dedup (one line per PR, kind and head). */
  headSha?: string;
}

/** Sidebar git sync badge — dirty count + ahead/behind vs upstream
 *  (schema-freeze §2, additive). `hasUpstream=false` means ahead/behind are
 *  meaningless (no tracking branch) and only `dirty` carries information. */
export interface GitSyncStatus {
  /** Changed-path count: staged + unstaged + unmerged + untracked. */
  dirty: number;
  ahead: number;
  behind: number;
  hasUpstream: boolean;
  /** Lines added / removed in tracked files vs HEAD (`git diff HEAD
   *  --shortstat`). Absent when the count could not be read. */
  added?: number;
  removed?: number;
}

/** X1 — latest terminal notification summary (schema-freeze §2). */
export interface LastNotificationText {
  ts: number;
  title: string | null;
  body: string;
  source: 'osc9' | 'osc777' | 'osc99';
}

// === Agent status ===
// 'awaiting_input' — agent paused mid-turn for a confirmation prompt (y/N,
// approval gate) and is blocked until the user responds. Distinct from
// 'waiting' (which means "turn ended, ready for next instruction").
export type AgentStatus =
  | 'running'
  | 'complete'
  | 'error'
  | 'waiting'
  | 'awaiting_input'
  | 'idle';

// === Metadata update IPC payload ===
// Single discriminated payload shape used by IPC.METADATA_UPDATE. Sender (main)
// includes whichever fields changed; receiver (renderer) merges into the
// workspace identified by ptyId (preferred) or workspaceId (fallback for
// surface-less updates like session sanitize on restore).
//
// Migration: replaces the previous inconsistent 2-arg (ptyId, data) vs 1-arg
// (payload) patterns scattered across PTYBridge, meta.rpc, and metadata.handler.
export interface MetadataUpdatePayload {
  ptyId?: string;
  workspaceId?: string;
  gitBranch?: string;
  cwd?: string;
  listeningPorts?: number[];
  agentStatus?: AgentStatus;
  agentName?: string;
  /**
   * The question this pane's agent ended its turn on, when it ended on one.
   *
   * Deliberately NOT a new AgentStatus member: 'waiting' already means "turn
   * ended, ready for next instruction" and fifteen consumers switch on that
   * union. What was missing is not a new status but the CONTENT — "waiting"
   * and "waiting, blocked on this specific question" are the same status with
   * different follow-ups. Carried alongside so nothing that reads AgentStatus
   * has to change, and so `pane_list` can answer "is this pane blocked?"
   * without an orchestrator scraping the terminal for it.
   *
   * Empty string clears (same convention as `activity`).
   */
  pendingQuestion?: string;
  /**
   * Tail of the agent's closing message for the turn that just ended, question
   * or not, cut to at most 140 graphemes (`LAST_ASSISTANT_GRAPHEMES`, shared
   * with the phone list). Per-ptyId only, like `activity`: the renderer must
   * destructure it out before applying the payload to workspace metadata.
   * Empty string clears. Claude only today — other agents and failed turns
   * send ''.
   */
  lastMessage?: string;
  /**
   * The retained last activity line (the renderer's `surfaceLastActivity`)
   * outlives a Stop, so a finished row can say what it did. Only a session
   * start sends it, as '' — a fresh session (startup, `/clear`, a restarted
   * agent) must not inherit the previous session's line.
   */
  lastActivity?: '';
  // External RPC channels (meta.setStatus / meta.setProgress) write through
  // the same payload. Renderer applies these to the active workspace when no
  // ptyId/workspaceId is provided.
  status?: string;
  progress?: number;
  // X1 workspace-context fields (schema-freeze §2). `pr: null` clears a PR
  // that no longer applies (branch switched, PR closed without successor).
  gitIsWorktree?: boolean;
  pr?: PrStatus | null;
  gitSync?: GitSyncStatus | null;
  lastNotificationText?: LastNotificationText;
  // Fleet View per-pane activity line (fleet-activity-line-hook.md). Derived in
  // hooks.rpc from a PostToolUse hook's tool_name/tool_input via
  // summarizeActivity(). Per-ptyId ONLY — the renderer stores it in the
  // transient surfaceActivity[ptyId] map and MUST destructure it out before
  // applying any active-pane update to workspace metadata (it is not workspace
  // state). Never persisted.
  activity?: string;
  /**
   * An Agent Teams teammate of this pane's agent still works: refreshes the
   * pane's running stamp only, never its status. Per-ptyId, destructured out
   * like `activity`.
   */
  teammatesWorking?: true;
  /**
   * How many subagents this pane's agent has running, read by the daemon from
   * the agent's transcript (daemon/transcript/subagentCount). Per-ptyId only,
   * like `activity`: the renderer destructures it out before applying the
   * payload to workspace metadata. 0 clears.
   */
  subagents?: number;
  /**
   * #3275 — the chat-v2 agent whose chat holds this pane, or '' once none does
   * (closed, handed off). Published by the daemon's chat host (chatv2/paneState):
   * while set, the pane's anchor shell idling at its prompt is not "the agent
   * left", and its tab is named for the agent. Per-ptyId only, like `subagents`.
   */
  chatHolds?: ChatV2Agent | '';
  /**
   * A pane with no agent whose command waits on stdin (daemon/shellPrompt):
   * the prompt, or null to clear. Per-ptyId only, like `subagents`. A `secret`
   * carries no question.
   */
  shellPrompt?: ShellPromptSignal | null;
  // P2 — pane label relay. MetadataStore's `pane.metadata.changed` is teed to
  // the renderer as a paneId-only update (no ptyId/workspaceId);
  // useNotificationListener routes on `paneId` and writes ONLY the per-pane
  // label mirror, so these never leak into workspace metadata.
  paneId?: string;
  paneLabel?: string;
  // Orchestrator pane role relay — teed alongside paneLabel on the same
  // paneId-only METADATA_UPDATE (from MetadataStore's custom['orchestrator.role']).
  // '' clears the renderer's per-pane role mirror (unassigned / tombstone).
  paneRole?: string;
  // P2 — agent slug ('claude'/'codex'/…), computed in main next to agentName so
  // the renderer can build a pane's `(<agent>)` auto-name suffix without
  // importing the main-only display→slug map.
  agentSlug?: AgentSlug | null;
  /**
   * Which hook signal produced this update, when one did. Carried ONLY for
   * `agent.user_prompt_submit` today, and for one reason: the renderer's turn
   * latch (`surfaceTurnOpenAt`) must distinguish "the agent's own hook says a
   * turn just started" from every other source of `agentStatus:'running'` (the
   * byte-rate heuristic, the activity reconciliation). A latch opened by a
   * heuristic guess would never decay and could never be trusted to close.
   * `agent.teammate_wake` is main's own turn start for a lead turn an Agent
   * Teams teammate's message woke, read from the transcript (#2494): no hook
   * fires for it.
   */
  hookKind?: AgentSignalKind | 'agent.teammate_wake';
  /**
   * This `agentStatus:'idle'` is a SETTLE — one of main's turn-end edges
   * (interrupt keystroke, OSC 133 back-at-prompt, agent process death, latch
   * expiry) reporting that the pane's turn is over, not a byte-silence guess.
   *
   * The renderer needs the distinction because 'running' has two carriers: the
   * turn latch AND `surfaceActivityAt`, a 120 s freshness stamp the byte
   * heuristic writes. Clearing only the latch left the stamp to keep the dot
   * amber for up to two minutes after every settle — live-observed as a pane
   * still reading "Running" ten seconds after an interrupt. A settle clears
   * both; a plain idle still only ends the latch.
   */
  settled?: boolean;
  /**
   * With a settle that ended an interrupted turn: who stopped it, from Claude
   * Code's `Interrupt` hook (2.1.335+). The Fleet row says it instead of a
   * finished turn; any later status other than idle clears it.
   */
  stoppedBy?: TurnStopper;
  /** Daemon-owned agent turn; excludes boot paints and bare shell submissions. */
  daemonTurnOpen?: boolean;
  /** The daemon reads the pane's Claude turn as stuck: no progress since this time. Null clears it. */
  stalledSince?: number | null;
  /** With `stalledSince`: the turn keeps compacting without editing, this many times. */
  stallCompactions?: number;
}

/**
 * Stop and prefill on a stuck turn: `filled` = the last prompt was pasted into
 * the empty input, unsent; `kept` = the input already held text (Claude puts an
 * interrupted prompt back by itself); `stopped` = stopped, nothing pasted.
 */
export type StallPrefillResult = 'filled' | 'kept' | 'stopped' | 'not_running' | 'blocked' | 'unavailable' | 'error';

// === Status indicator colors ===
export type WorkspaceStatus = 'active' | 'idle' | 'error' | 'running';

// === Layout Templates ===
export interface LayoutNodeLeaf {
  type: 'leaf';
}

export interface LayoutNodeBranch {
  type: 'branch';
  direction: 'horizontal' | 'vertical';
  sizes: number[];
  children: LayoutNode[];
}

export type LayoutNode = LayoutNodeLeaf | LayoutNodeBranch;

export interface LayoutTemplate {
  id: string;
  name: string;
  builtin?: boolean;
  tree: LayoutNode;
}

export const BUILTIN_TEMPLATES: LayoutTemplate[] = [
  {
    id: 'builtin-2col',
    name: '2 Columns',
    builtin: true,
    tree: { type: 'branch', direction: 'horizontal', sizes: [50, 50], children: [{ type: 'leaf' }, { type: 'leaf' }] },
  },
  {
    id: 'builtin-2row',
    name: '2 Rows',
    builtin: true,
    tree: { type: 'branch', direction: 'vertical', sizes: [50, 50], children: [{ type: 'leaf' }, { type: 'leaf' }] },
  },
  {
    id: 'builtin-3col',
    name: '3 Columns',
    builtin: true,
    tree: { type: 'branch', direction: 'horizontal', sizes: [33, 34, 33], children: [{ type: 'leaf' }, { type: 'leaf' }, { type: 'leaf' }] },
  },
  {
    id: 'builtin-main-side',
    name: 'Main + Side',
    builtin: true,
    tree: { type: 'branch', direction: 'horizontal', sizes: [70, 30], children: [{ type: 'leaf' }, { type: 'leaf' }] },
  },
  {
    id: 'builtin-grid',
    name: '2x2 Grid',
    builtin: true,
    tree: {
      type: 'branch', direction: 'vertical', sizes: [50, 50],
      children: [
        { type: 'branch', direction: 'horizontal', sizes: [50, 50], children: [{ type: 'leaf' }, { type: 'leaf' }] },
        { type: 'branch', direction: 'horizontal', sizes: [50, 50], children: [{ type: 'leaf' }, { type: 'leaf' }] },
      ],
    },
  },
];

// === Custom keybinding ===
export interface CustomKeybinding {
  id: string;
  key: string;        // e.g. 'F7', 'Ctrl+Shift+1'
  label: string;      // user-defined name
  command: string;    // text to send to terminal
  sendEnter: boolean; // append \n after command
}

/**
 * Built-in custom keybindings seeded into uiSlice initial state and used as
 * the backfill source when restoring a saved session. Single source of truth
 * so the load-merge in workspaceSlice never drifts from the uiSlice default.
 * Entries are identified by their `kb-default-*` id; user edits to a default
 * win on load (saved entry kept), while a default missing from an older saved
 * session is back-filled so shipping a new built-in never silently drops it.
 *
 * 플랫폼 인자를 받는 순수 팩토리다. macOS 기본 설정
 * (`com.apple.keyboard.fnState` = 0)에서는 F1–F12가 미디어 키로 소비돼
 * 단독 F7 keydown이 앱에 전달되지 않고, 이전 시도였던 `Ctrl+F7`은 macOS
 * 시스템 단축키("Tab 키 이동 방식 변경", 기본 활성)가 OS 레벨에서 먼저
 * 소비한다 — 즉 Mac에서 F7 기반 조합은 전부 함정이다. 그래서 Mac은
 * F키가 아닌 `Ctrl+7`(F7의 7)로 시드한다. Win/Linux는 단타 F7 유지.
 * (`Ctrl+Shift+7` 류는 불가 — 매처가 e.key 기준이라 Shift+7이 레이아웃에
 * 따라 '&' 등으로 들어온다.) 기존 Mac 사용자의 저장된 F7·Ctrl+F7 원본은
 * {@link upgradeDefaultKeybindingsForPlatform}이 승격한다.
 * `window` 같은 전역에 접근하지 않아 main/renderer 양쪽에서 안전하다.
 */
export function buildDefaultCustomKeybindings(platform?: string): CustomKeybinding[] {
  const isMac = platform === 'darwin';
  return [
    {
      id: 'kb-default-f7',
      key: isMac ? 'Ctrl+7' : 'F7',
      label: 'Claude (skip permissions)',
      command: 'claude --dangerously-skip-permissions',
      sendEnter: true,
    },
    // F7's resume twin, on the next key for the same reasons (Mac: Ctrl+8).
    // An existing user gets it on load only if neither its id nor its key is
    // already taken by a saved binding (workspaceSlice back-fill).
    {
      id: 'kb-default-f8',
      key: isMac ? 'Ctrl+8' : 'F8',
      label: 'Claude (skip permissions, resume)',
      command: 'claude --dangerously-skip-permissions --resume',
      sendEnter: true,
    },
  ];
}

/**
 * 플랫폼 무관 기본값(F7). 팩토리를 인자 없이 호출한 결과와 동일하며,
 * 플랫폼을 알 필요 없는 참조·테스트용 폴백으로 유지한다. 실제 시드/백필은
 * {@link buildDefaultCustomKeybindings}에 플랫폼을 넘겨 호출한다.
 */
export const DEFAULT_CUSTOM_KEYBINDINGS: CustomKeybinding[] = buildDefaultCustomKeybindings();

/**
 * 이 기본 바인딩이 과거 버전들에서 출하됐던 키 이력. 저장 세션에 이 중 하나가
 * "손 안 댄 원본" 상태로 남아 있으면 현 플랫폼 기본 키로 승격 대상이 된다.
 *   F7      — 초기 전 플랫폼 공통 기본값 (Mac 미디어 키에 먹힘)
 *   Ctrl+F7 — v3.26 Mac 기본값 (macOS 시스템 단축키 ^F7이 가로챔)
 */
const LEGACY_DEFAULT_F7_KEYS = ['F7', 'Ctrl+F7'];

/**
 * 저장 세션 로드 시, "손 안 댄 원본 기본값"(키가 과거 출하 이력 중 하나)을 현재
 * 플랫폼의 기본 키로 1회 승격한다.
 *
 * 배경: 기본 키가 바뀌기 전에 설치한 기존 사용자는 저장 세션에 옛 기본 키를 갖고
 * 있다. 백필은 id로 이를 "사용자 편집"처럼 보존하므로, 승격이 없으면 정작 옛 키가
 * macOS에 먹혀 안 뜨던 그 사용자들은 계속 깨진 채 남는다.
 *
 * 오작동 방지: 사용자가 해당 키를 "의도적으로 다른 용도"로 바꿨을 수 있으므로,
 * id·키 이력뿐 아니라 command·label·sendEnter까지 원본 shipped 기본값과 **완전히
 * 동일**할 때만 승격한다. 조금이라도 편집한 항목은 command 등이 달라 여기 걸리지
 * 않는다. 키가 이미 현 플랫폼 기본이거나 이력에 없으면 그대로 반환(idempotent).
 */
export function upgradeDefaultKeybindingsForPlatform(
  saved: CustomKeybinding[],
  platform?: string,
): CustomKeybinding[] {
  const shipped = buildDefaultCustomKeybindings(undefined)[0]; // 플랫폼 무관 원본(F7) — 비교 기준
  const platformDefault = buildDefaultCustomKeybindings(platform)[0];
  // 플랫폼 기본이 원본과 같으면(비-Mac·platform 미상) 엄격 no-op. 이 가드가 없으면
  // (a) win/linux에서 사용자가 의도적으로 기본 바인딩을 Ctrl+F7로 재지정한 편집이
  // F7로 되돌려지고, (b) mac에서 platform이 일시적으로 undefined일 때(preload
  // race) 멀쩡한 Ctrl+F7이 mac 최악의 키인 F7로 "역승격"돼 저장된다.
  if (platformDefault.key === shipped.key) return saved;
  // 승격 목적지 키를 다른 바인딩이 이미 쓰고 있으면 승격하지 않는다 — 키 매칭은
  // first-match라 기본 바인딩(항상 배열 앞쪽)이 사용자 바인딩을 소리 없이
  // 가려버린다. 이 경우 죽은 레거시 키를 그대로 두는 쪽이 안전하다.
  const keyTaken = saved.some(
    (kb) => kb.id !== shipped.id && kb.key === platformDefault.key,
  );
  if (keyTaken) return saved;
  return saved.map((kb) =>
    kb.id === shipped.id &&
    kb.key !== platformDefault.key &&
    LEGACY_DEFAULT_F7_KEYS.includes(kb.key) &&
    kb.command === shipped.command &&
    kb.label === shipped.label &&
    kb.sendEnter === shipped.sendEnter
      ? { ...kb, key: platformDefault.key }
      : kb,
  );
}

// === Prefix mode bindings ===
export interface PrefixConfig {
  key: string;  // e.code value for the prefix trigger, e.g. 'KeyB'
  bindings: Record<string, string>;  // key → action id
}

export const DEFAULT_PREFIX_CONFIG: PrefixConfig = {
  key: 'KeyB',
  bindings: {
    '%': 'splitHorizontal',
    '"': 'splitVertical',
    'x': 'closePane',
    'c': 'newWorkspace',
    'n': 'nextWorkspace',
    'p': 'prevWorkspace',
    'd': 'hideWindow',
    'z': 'toggleZoom',
    ':': 'commandPalette',
    ',': 'renameWorkspace',
    '&': 'killWorkspace',
    '?': 'showCheatSheet',
    'ArrowUp': 'focusUp',
    'ArrowDown': 'focusDown',
    'ArrowLeft': 'focusLeft',
    'ArrowRight': 'focusRight',
    // #645 — pane movement. `{`/`}` are tmux's swap-pane keys; the uppercase
    // arrows pair with the lowercase ones above (focus vs move the pane).
    '{': 'swapPanePrev',
    '}': 'swapPaneNext',
    // #977 — stash the active pane. `!` is tmux's break-pane, which is the
    // closest gesture in muscle memory: take this pane out of the layout.
    '!': 'stashPane',
    // Rebalance the whole layout: every column and row back to an equal share.
    '=': 'balanceLayout',
    'K': 'movePaneUp',
    'J': 'movePaneDown',
    'H': 'movePaneLeft',
    'L': 'movePaneRight',
  },
};

// === Session: serialized app state ===

/**
 * #1011 — an archived workspace: the CONFIGURATION snapshot of a workspace
 * the user put away. Sessions do not survive archiving (closing them is part
 * of the point — the sidebar goes quiet); what persists is everything it
 * takes to bring the workspace back: name, color tag, profile, and the pane
 * arrangement. Restore mints a FRESH workspace id, fresh pane ids and a
 * fresh ordinal (the LayoutNode snapshot carries none), so a restored
 * workspace can never collide with live A2A addresses or auto-names — the
 * name is what the user recognizes, not the w<N> coordinate.
 */
export interface ArchivedWorkspace {
  id: string;                // archived-entry id (NOT the live workspace id restore mints)
  name: string;
  color?: string;            // WorkspaceColorId — string-typed like the persisted tag
  profile?: WorkspaceProfile;
  tree: LayoutNode;
  /** Each leaf's working directory when it was archived, in `tree`'s leaf
   *  order ('' for a leaf without a terminal cwd). Restore opens each
   *  terminal there instead of the startup directory. Absent on entries
   *  archived before this field existed. */
  leafCwds?: string[];
  archivedAt: number;        // epoch ms, for the "3d ago" trailer
}

/** The Fleet page's layout: the attention list, or the same rows as a four-column board. */
export type FleetLayout = 'list' | 'board';

/** How the Fleet list groups the rows below Needs you: by status (default) or by device. */
export type FleetGroupBy = 'status' | 'device';

/** Per-agent prompt-cache lifetime overrides in minutes (0 = unknown). An
 *  agent missing here uses Fleet's documented default, if it has one. */
export type PromptCacheTtlMinutes = Partial<Record<AgentSlug, number>>;

/** Upper bound of a prompt-cache lifetime setting, in minutes (a day). */
export const PROMPT_CACHE_TTL_MAX_MINUTES = 1440;

/** One app window's slice of the session. A workspace belongs to exactly one
 *  window. Bounds live in window-state.json, not here. */
export interface SessionWindow {
  id: string;
  workspaceIds: string[];
  activeWorkspaceId?: string;
}

export interface SessionData {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  /** #1011 — archived workspace snapshots, oldest first. */
  archivedWorkspaces?: ArchivedWorkspace[];
  /** Issued phone creation identities, retained after close/archive. */
  phoneWorkspaceRequestIds?: string[];
  /** P2 — persisted global high-water for Workspace.wsOrdinal (stable
   *  workspace numbers across restart). Optional for pre-P2 sessions. */
  nextWorkspaceOrdinal?: number;
  sidebarVisible: boolean;
  /** Multiple windows (roadmap P2-1). Which window shows which workspaces;
   *  windows[0] is the primary window. `workspaces` above stays the union of
   *  every window's workspaces, so an older version that ignores this field
   *  still restores every workspace (in its one window). Absent or unusable =
   *  one window with every workspace. Read through resolveSessionWindows()
   *  (sessionWindows.ts), never directly. Not written yet: the renderer still
   *  saves a single-window session. */
  windows?: SessionWindow[];
  /** Right-side channel dock visibility. Optional for backward-compat with
   *  pre-dock sessions (defaults to false on load). */
  channelDockVisible?: boolean;
  // User preferences (persisted across restarts)
  /** The theme on screen at save time (what `themeMode` resolved to). */
  theme?: string;
  /** 'light' | 'dark' | 'system'. Absent on sessions saved before modes: the fixed mode of `theme`'s polarity (renderer/themeMode.ts). */
  themeMode?: string;
  /** The theme Light mode (and System on a light OS) shows. */
  lightTheme?: string;
  /** The theme Dark mode (and System on a dark OS) shows. */
  darkTheme?: string;
  locale?: string;
  terminalFontSize?: number;
  /** Whole-interface zoom multiplier (1 = 100%). Absent = no zoom. */
  uiScale?: number;
  terminalFontFamily?: string;
  /** xterm.js cursorStyle. Absent = block (the historical default). */
  terminalCursorStyle?: 'block' | 'bar' | 'underline';
  /** Image-only clipboard paste route. Absent = 'auto' (#1196). */
  imagePasteMode?: 'auto' | 'native' | 'path';
  defaultShell?: string;
  /** #1103 — WSL distro for the WSL default terminal. Absent = system default. */
  defaultWslDistro?: string;
  /** Orchestrator (deck brain) model override — '' / absent = the
   *  subscription's default model. A claude model alias or full id. */
  deckBrainModel?: string;
  /** Orchestrator effort (claude --effort level). Absent = the CLI default. */
  deckBrainEffort?: string;
  /** D2 — global operator role→model enforcement map. Absent = no bindings.
   *  Keyed by role name; re-normalized on load (session.json is hand-editable). */
  orchestratorRoleBindings?: OrchestratorRoleBindings;
  /** One-shot marker: role bindings a token profile wrote with full Claude ids
   *  were moved to short names (tokenProfiles.ts). Absent = not yet; present =
   *  a stored id is the person's choice. */
  tokenProfileShortNames?: boolean;
  /** Orchestrator full-power mode (BYOB approach A) — load the user's Claude
   *  Code ecosystem (skills/CLAUDE.md/hooks) into brain turns. Absent/false =
   *  raw mode (the safe default). */
  deckBrainFullPower?: boolean;
  /** Orchestrator brain vendor (BYOB M0). 'claude-pty' = the terminal brain
   *  that drives the user's own claude binary (the default since 2026-07-30);
   *  'claude' = the Claude SDK brain; 'hermes' = the generic ACP adapter
   *  configured for Hermes Agent. Read together with deckBrainVendorMigrated —
   *  before that marker exists a recorded 'claude' cannot be trusted as a
   *  choice. */
  deckBrainVendor?: BrainVendor;
  /** One-shot marker for the terminal-brain default migration (2026-07-30).
   *
   *  It exists because the old schema recorded no INTENT. AppLayout has always
   *  serialized deckBrainVendor unconditionally, so every pre-migration session
   *  carries a literal 'claude' whether the user picked the SDK brain or simply
   *  never opened Settings — the two are indistinguishable by value, and
   *  treating them alike either strands the whole install base on the old
   *  default or silently overrides deliberate picks on every load.
   *
   *  Absent = pre-migration: 'claude' is read as the OLD DEFAULT and upgraded
   *  once ('hermes'/'claude-pty' were only ever reachable by an explicit pick,
   *  so they survive). Present = every recorded vendor is authoritative,
   *  including a 'claude' the user chooses AFTER the migration.
   *
   *  The upgrade is non-destructive: commander sessions are keyed per vendor
   *  and nothing is cleared, so switching back in Settings resumes the exact
   *  SDK conversation the migration stepped away from. */
  deckBrainVendorMigrated?: boolean;
  /** Whether the deck shows the Channels tab (human channel UI). Default
   *  false — the orchestrator is the single interface; the tab is an
   *  opt-in inspection surface (Settings). */
  channelsTabVisible?: boolean;
  /** Whether each pane's tab strip shows the action-button cluster (new
   *  terminal / split right / split down / new browser). Default true —
   *  hideable for minimal-chrome setups. */
  paneActionsVisible?: boolean;
  /** Chat presentation for local Claude Code sessions. Default false while
   *  experimental; persisted so an opt-in survives restarts. */
  chatViewEnabled?: boolean;
  /** The one-time "Show this as a chat?" question; see uiSlice.chatViewFirstAsk. */
  chatViewFirstAsk?: ChatViewFirstAsk;
  // Titlebar wall-clock (2026-09-05). Default off; persisted so the people who
  // turn it on keep it across restarts.
  titlebarClockVisible?: boolean;
  /** Memory/CPU chips at every reading. Default off; persisted like the clock. */
  titlebarVitalsAlwaysVisible?: boolean;
  /** Experimental opt-in; absent means off. See uiSlice.paneNewTerminalButton. */
  paneNewTerminalButton?: boolean;
  /** Experimental opt-in; absent means off. See uiSlice.terminalCompactScrollback. */
  terminalCompactScrollback?: boolean;
  /** Where a clicked terminal file path opens; absent means `wmux`. See uiSlice.terminalOpenFileLinksIn. */
  terminalOpenFileLinksIn?: 'wmux' | 'os';
  /** Experimental opt-in; absent means off. See uiSlice.terminalSharedWebgl. */
  terminalSharedWebgl?: boolean;
  /** Experimental opt-in; absent means off. See uiSlice.terminalWongtty. */
  terminalWongtty?: boolean;
  /** Experimental opt-in; absent means off. See uiSlice.a2aTerminalNames. */
  a2aTerminalNames?: boolean;
  scrollbackLines?: number;
  /**
   * Issue #174: whether a pane created by splitting inherits the splitting
   * pane's current working directory (OSC 7-tracked). Default true.
   */
  splitInheritsCwd?: boolean;
  /** #1838: a clean shell exit (code 0) closes its tab. Default true. */
  closeTabOnShellExit?: boolean;
  /**
   * Issue #167 idle-clearing of xterm's hidden IME textarea (protects
   * against field-replacing voice injectors). Default false since v3.1.1 —
   * the wipe is the prime suspect for IME claim storms that deaden input.
   */
  imeResidueGuardEnabled?: boolean;
  /**
   * Phase 3 hidden-pane retention: hidden panes' PTY output is queued but
   * never parsed by the renderer; overflowed panes re-synchronize from the
   * daemon RingBuffer on reveal. Default false while dogfooding.
   */
  hiddenPaneRetentionEnabled?: boolean;
  /**
   * TASK-9 cold-park: hidden workspaces idle past a threshold unmount their
   * terminal components to reclaim renderer RAM (reveal replays from the daemon
   * snapshot). Default true; this persists an explicit opt-out.
   */
  coldParkEnabled?: boolean;
  /** #1641: draw sixel / iTerm2 inline images (default true). */
  inlineImagesEnabled?: boolean;
  /** Ask before opening an OSC 8 link from a local terminal (default true). */
  linkWarningEnabled?: boolean;
  /** The same for a link printed by a remote terminal (default true). */
  remoteLinkWarningEnabled?: boolean;
  /** #1947: plain left-drag selects text under app mouse tracking (default true). */
  plainDragSelectEnabled?: boolean;
  /**
   * #517 browser lightweight mode: CPU-throttle effectively-invisible embedded
   * browser guests (automation-leased guests stay full-speed). Default false.
   */
  browserLightweightMode?: boolean;
  /**
   * #517 slice C: discard (unmount + reload-on-return) browser guests that
   * stay invisible for several minutes, freeing their renderer memory.
   * Effective only alongside browserLightweightMode. Default false.
   */
  browserDiscardHidden?: boolean;
  /**
   * Per-site procedural memory ("browser.siteMemory.enabled" in the UI).
   *
   * Default ON, so absent is read as enabled (`!== false`) and only an
   * explicit false opts out. Flat and camelCase because that is what this
   * interface is — the dotted name exists only as a label.
   */
  siteMemoryEnabled?: boolean;
  /**
   * Site guide pointers: on a landing, name local notes under
   * `<wmuxDir>/site-guides/` whose frontmatter matches the page.
   * Default OFF — absent is read as disabled, only an explicit true opts in.
   */
  siteGuidesEnabled?: boolean;
  /**
   * Site guides were already turned on automatically once because the Chrome
   * agent browser was chosen. Set, it stops that from ever happening again.
   */
  siteGuidesAutoEnabled?: boolean;
  /**
   * Issue #175: global default starting directory for new terminals.
   * Empty/unset → os.homedir(). Per-workspace profile.startupCwd overrides.
   */
  startupDirectory?: string;
  /**
   * User setting: whether to attempt scrollback restore on launch.
   * true (default) — daemon-side ringBuffer replay + reconnect on Terminal mount.
   * false — startup clearAllPtyState; every pane mounts fresh. Daemon still
   *   dumps ringBuffers on graceful Quit (renderer just doesn't read them);
   *   StateWriter.cleanOrphanedBuffers + SUSPENDED_TTL_HOURS reap the .buf
   *   files within ~1 launch cycle and 7 days respectively.
   */
  scrollbackRestoreEnabled?: boolean;
  /**
   * Global YOLO setting for A2A execute:true requests. Default false.
   * When true, incoming A2A execute requests may spawn Claude with
   * bypassPermissions without showing the per-request approval prompt.
   */
  a2aAutoApproveExecute?: boolean;
  sidebarPosition?: 'left' | 'right';
  /** Whether the sidebar lifts needs-you workspaces to the top. Default false. */
  sidebarAttentionFirst?: boolean;
  /** Whether workspace rows show the "Open in File Explorer" button. Default true. */
  sidebarShowExplorerButton?: boolean;
  /** Whether workspace rows show the "Copy session info" button. Default true. */
  sidebarShowCopyInfoButton?: boolean;
  /** Whether listening port numbers appear in the sidebar. Default true. */
  sidebarShowPorts?: boolean;
  /** #1326 — whether the agent roster's muted trailer shows the auto `w<ws>-<pane>`
   *  coordinate for unlabeled panes. Default true. */
  sidebarShowPaneCoordinates?: boolean;
  /** Attention blink (2026-10-07): 'off' | 'once' | 'remind' | 'continuous',
   *  the remind interval in ms, and 'dot' | 'pulse' for finished turns.
   *  Whitelisted on load (attentionBlink.ts). */
  attentionBlink?: string;
  attentionBlinkRemindMs?: number;
  attentionBlinkFinished?: string;
  /** Window glass level ('off' | 'soft' | 'clear'), macOS and Windows 11. Whitelisted on load (shared/windowGlass.ts). */
  windowGlass?: string;
  /** The theme's polarity ('dark' | 'light') at save time. Main reads it before the window exists to set the acrylic's tone on Windows. */
  windowAppearance?: string;
  /** Windows: the glass level the renderer last applied to the window ('off' | 'soft' | 'clear'): the user's level, or 'off' while the theme cannot keep its text legible over glass (renderer/utils/glassCoverage.ts). Main starts the window from it, so such a launch is opaque from the first frame. The user's level stays in `windowGlass`. */
  windowGlassEffective?: string;
  /** #1481 — workspace list order ('manual' | 'attention' | 'recent'). Absent in
   *  older sessions; `sidebarAttentionFirst` then decides. Whitelisted on load. */
  sidebarSortMode?: string;
  /** The sort mode was chosen by the user (kept across the 2026-09-25 default flip). */
  sidebarSortModeChosen?: boolean;
  /** Workspaces pinned to the top of the sidebar (2026-09-26; before that a pin
   *  held a manual slot in the Attention order — same shape, loaded as pinned-to-top). */
  sidebarPinnedIds?: string[];
  /** Bookmarked workspaces: a mark the sidebar filter can narrow to. Unlike a
   *  pin it never changes the order. */
  sidebarBookmarkedIds?: string[];
  /** #3069 — user-defined sidebar groups, in display order. Normalized on load
   *  (shared/workspaceGroups.ts); a workspace's `groupId` naming no group here
   *  is dropped. */
  workspaceGroups?: WorkspaceGroup[];
  /** #1481 — expanded sidebar width in px. Clamped on load. */
  sidebarWidth?: number;
  /** The file tree column, opposite the sidebar: shown, and its width in px (clamped on load). */
  fileTreeVisible?: boolean;
  fileTreeWidth?: number;
  /** #1481 — owner workspace id → user-chosen expansion of its fan-out task group. */
  sidebarTaskGroupExpanded?: Record<string, boolean>;
  /** ptyId → the pending question the user dismissed. Persisted because the
   *  daemon's PTYs outlive an app restart and a later Stop re-reads the same
   *  question from the transcript; pruned on load to ptyIds the session holds. */
  surfaceDismissedQuestion?: Record<string, string>;
  /** How the multiview grid arranges its tiles (#746). Whitelisted on load. */
  multiviewArrangement?: 'auto' | 'columns' | 'rows';
  /** Multiview groups, the one on screen first (renderer/utils/multiviewGroups.ts). Shape-checked on load. */
  multiviewGroups?: string[][];
  notificationSoundEnabled?: boolean;
  toastEnabled?: boolean;
  notificationRingEnabled?: boolean;
  /** #2294 — the notification-effect toggles and the unread-glow opacity.
   *  Absent in older sessions; each then keeps its default (on, on, on, 0.6). */
  paneRingEnabled?: boolean;
  paneFlashEnabled?: boolean;
  /** What blinks on a finished pane (shared/finishedPane.ts); whitelisted on load. */
  finishedPaneMode?: string;
  taskbarFlashEnabled?: boolean;
  /** Windows taskbar overlay count + running progress. Absent keeps it on. */
  taskbarBadgeEnabled?: boolean;
  paneGlowOpacity?: number;
  /** Whether the user opted in to Anthropic usage polling (#896). No credentials are persisted. */
  anthropicUsageEnabled?: boolean;
  /** Arm a pane held at a usage limit to continue after the reset, unless the pane decided otherwise. */
  usageLimitAutoResume?: boolean;
  /** #1826 — type the resume line into Claude Code panes recovered at app start. Opt-in. */
  claudeResumeOnStart?: boolean;
  /** Open the Inbox once when the main window first shows. Opt-in. */
  inboxOnLaunch?: boolean;
  /** How the Fleet page lays out its agents: one list (default) or a four-column board. */
  fleetLayout?: FleetLayout;
  /** How the Fleet list groups its rows: by status (default) or by device. */
  fleetGroupBy?: FleetGroupBy;
  /** Prompt-cache lifetime overrides that order Fleet's Needs you rows. */
  promptCacheTtlMinutes?: PromptCacheTtlMinutes;
  /** Categories whose surface actions are suppressed (#516). */
  mutedNotificationCategories?: NotificationCategory[];
  customKeybindings?: CustomKeybinding[];
  /**
   * #1152 — built-in combos (WMUX_KEYMAP storage form) the user disabled.
   * Read-only legacy: loaded into `shortcutOverrides` when that is absent.
   */
  disabledShortcuts?: string[];
  /** #1455 — per-action changes to the built-in shortcuts (combo, or null = off). */
  shortcutOverrides?: Partial<Record<string, string | null>>;
  autoUpdateEnabled?: boolean;
  /** Settings › General: refuse commits, pushes and PRs that carry passwords or keys. Absent = on. */
  secretGuardEnabled?: boolean;
  /** Settings › Git safety "Show pull request status"; absent = on. */
  prStatusEnabled?: boolean;
  /** Settings › Git safety "Fix cycles before asking you" (#1904): 0 = no cap. */
  prFixCycleCap?: number;
  /** Settings › Git safety "Wait for checks before ready for review" (#1904), minutes: 0 = off. */
  reviewNudgeHoldMinutes?: number;
  /** Settings › Language and updates "Spell check"; absent = on. */
  spellcheckEnabled?: boolean;
  /** Settings › General: mark panes whose sibling worktrees touch the same file. Absent = on. */
  siblingCollisionWatch?: boolean;
  /** Minutes between those checks (1, 2, 5 or 10). Absent = 2. */
  siblingCollisionIntervalMin?: number;
  /** Settings › General: when wmux keeps the computer awake. Absent = 'working'. */
  sleepPreventionMode?: SleepPreventionMode;
  customThemeColors?: CustomThemeColors;
  /** PC rail: the selected computer, the last workspace per computer, muted hosts. Never a shadow id. */
  pcRail?: PcRailPersisted;
  onboardingCompleted?: boolean;
  // First-run wizard (Plan 1.15) — magical-moment onboarding marker.
  // Optional so older saved sessions deserialize cleanly (default: false on read).
  firstRunCompleted?: boolean;
  // Cheat sheet "Don't show again" toggle (Plan 1.18, D11). Persisted via uiSlice.
  cheatSheetDismissed?: boolean;
  /** The sidebar's "Star on GitHub" row (shared/starPrompt.ts). Local only;
   *  absent in a session from before it, which starts the wait afresh. */
  starPrompt?: StarPromptState;
  floatingPanePtyId?: string | null;
  layoutTemplates?: LayoutTemplate[];
  recentCommands?: string[];
  prefixConfig?: PrefixConfig;
  // Agent toolbar (2026-06-14). Non-sensitive prefs only — rich-input drafts
  // and transcript content are never persisted.
  agentToolbarEnabled?: boolean;
  agentToolbarPinned?: boolean;
  agentToolbarSnippets?: { id: string; label: string; text: string }[];
}

// === xterm 20-slot ANSI palette ===
// Background, foreground, cursor, selection + 16 ANSI colors (8 normal + 8 bright).
// Lives in shared/types so CustomThemeColors can reference Partial<XtermThemeColors>
// for per-color overrides without an import cycle into the renderer-side themes.ts.
export interface XtermThemeColors {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

// === Custom Theme Colors ===
// 10 manual UI tokens + an xterm palette preset id + optional per-color overrides.
// The renderer derives the remaining 4 CSS variables (bgOverlay, textSubtle,
// textSub2, accentCursor) from the 10 tokens via deriveFullPalette().
// xtermOverrides lets the user fine-tune the terminal palette on top of the
// chosen preset; any key present here replaces the preset value at runtime.
export interface CustomThemeColors {
  // Background tier
  bgBase: string;
  bgSurface: string;
  bgMantle: string;
  // Text tier
  textMain: string;
  textSub: string;
  textMuted: string;
  // Semantic accents
  accent: string;
  accentSecondary: string; // link/info accent (--accent-blue); defaults to `accent`
  success: string;
  danger: string;
  warning: string;
  // Terminal 16-color ANSI palette: pick a preset, then optionally override
  // individual slots. Unset slots fall through to the preset.
  xtermPaletteId: string;
  xtermOverrides?: Partial<XtermThemeColors>;
}

// === A2A Protocol Types (Google A2A Standard) ===

// --- Part types (kind discriminant, per A2A spec) ---

export type TextPart = { kind: 'text'; text: string; metadata?: Record<string, unknown> };
export type FilePart = { kind: 'file'; file: { name?: string; mimeType?: string; bytes?: string; uri?: string }; metadata?: Record<string, unknown> };
export type DataPart = { kind: 'data'; data: Record<string, unknown>; metadata?: Record<string, unknown> };
export type Part = TextPart | FilePart | DataPart;

// --- Message ---

export interface Message {
  kind: 'message';
  messageId: string;
  role: 'user' | 'agent';
  parts: Part[];
  metadata?: Record<string, unknown>;
}

// --- Task state & status ---

export type TaskState = 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'canceled';

/** Every valid TaskState, in declaration order — the single source for isTaskState. */
export const TASK_STATES: readonly TaskState[] = [
  'submitted',
  'working',
  'input-required',
  'completed',
  'failed',
  'canceled',
];

/**
 * Runtime type guard for TaskState. Authored for LanLink PR-4 (C10): a `state`
 * field decoded from an UNTRUSTED LAN wire message must be membership-validated
 * before it is attached to a durable inbox record, so a hostile value can never
 * become a `VALID_TRANSITIONS[state]` lookup key (prototype / type-confusion) on
 * any downstream consumer. Rejects non-strings, objects, and `'constructor'` etc.
 */
export function isTaskState(v: unknown): v is TaskState {
  return typeof v === 'string' && (TASK_STATES as readonly string[]).includes(v);
}

export interface TaskStatus {
  state: TaskState;
  message?: Message;
  timestamp: string; // ISO 8601
  evidence?: CompletionEvidence; // additive — completed/failed 전이의 구조화 증거(§6.M P1)
  /** A cancel made by the task supervisor (shared/a2aTaskSupervisor.ts): who, and why. */
  actedBy?: A2aTaskActedBy;
}

/** Valid state transitions for A2A tasks */
export const VALID_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  submitted: ['working', 'canceled'],
  working: ['completed', 'failed', 'canceled', 'input-required'],
  // -> completed: a report is accepted as done (a company task's coordinator
  // marks a seat's report done).
  'input-required': ['working', 'completed', 'canceled'],
  completed: [],
  failed: [],
  canceled: [],
};

/** Validate whether a status transition is allowed */
export function validateTransition(from: TaskState, to: TaskState): boolean {
  const allowed = VALID_TRANSITIONS[from];
  if (!allowed) return false;
  return allowed.includes(to);
}

/** Terminal states — tasks in these states are eligible for GC */
export const TERMINAL_STATES: readonly TaskState[] = ['completed', 'failed', 'canceled'];

// --- 완료증거 (§6.M P1 — completed/failed 전이의 구조화 증거) ---

/**
 * 완료증거 아이템 — discriminated union. status가 kind별 닫힌 enum이라
 * 오타·위장 status(예: command+verified)가 well-formed로 통과할 수 없다.
 * "검증됨" 판정 = (command && passed) | (inspection|artifact && verified) —
 * shared/completionEvidence.ts isVerifiedItem. 검증 여부는 전이 게이트가 아니라
 * completed의 "검증 등급"(verifiedItemCount)으로 정직 표기된다.
 */
export type EvidenceItem =
  | {
      kind: 'command'; // 실행된 명령 — 검증됨 = status 'passed'
      status: 'passed' | 'failed';
      summary: string; // 필수·비어있지 않음 — 이 아이템이 무엇을 검증했나
      command: string; // 필수 — 무엇을 실행했나
      output?: string; // 출력 발췌(캡: EVIDENCE_MAX_STR_BYTES)
    }
  | {
      kind: 'inspection' | 'artifact'; // 점검/산출물 — 검증됨 = status 'verified'
      status: 'verified' | 'unverified';
      summary: string; // 필수·비어있지 않음
      location?: string; // 대상 위치(선택)
      output?: string;
    };

/**
 * completed/failed 전이에 첨부되는 구조화 완료증거 — 전이 API의 별도 1급 입력
 * (자유서술 message에 태우지 않는다: message는 전이 후 append라 원자적 게이팅 불가).
 * recordedBy/recordedAt는 wire에서 드롭되고(normalizeCompletionEvidenceWire)
 * 정본 writer가 authContext로 스탬프한다(클라 위조 불가).
 */
export interface CompletionEvidence {
  summary: string; // 필수·비어있지 않음(completed=전이 요약 / failed=실패 사유)
  items: EvidenceItem[]; // completed → ≥1 well-formed / failed → 선택(제공 시 형태 검증 동일)
  files?: string[]; // 상대경로만(isSafeRelPath). 캡: EVIDENCE_MAX_FILES
  recordedBy?: string; // 서버 전용 스탬프 — wire 값은 normalize에서 드롭
  recordedAt?: string; // 서버 전용 스탬프(ISO 8601) — wire 값은 normalize에서 드롭
}

// --- Artifact ---

export interface Artifact {
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
  index?: number;
  append?: boolean;
  lastChunk?: boolean;
}

// --- wmux task metadata extension ---

export interface WmuxTaskMetadata {
  title: string;
  /**
   * The sender named the title. Without it the title was taken from the
   * message (its start or first line), so the task supervisor's rows leave it out.
   */
  titleExplicit?: true;
  // Pane-level addressing: `paneId`/`surfaceId` pin the task to a specific
  // pane/surface inside a workspace so delivery lands on the intended agent when
  // a workspace hosts more than one. `to` is the receiver pin (Part A, #235);
  // `from` is the symmetric sender pin (S-C2) so a reply can return to the exact
  // originating pane and the stored history role is computed per-pane. Both
  // sides optional — a ws-only side keeps active-pane delivery / ws-level role.
  // Always ws-scoped: the id must belong to its own `workspaceId` (validated at
  // delivery; cross-ws is refused).
  // `from.ptyId` (optional): cross-host A2A only — the sender pane's pty when a
  // remote task was sent, so a reply from the other host is held instead of
  // landing on a different agent that took the pane since.
  // `displayName` (optional, both sides): display only — the A2A party name
  // (`<workspace>.<terminal>`, a2aPartyName) at send time, so a reader of the
  // task sees the same name the delivered message showed. Never an address;
  // `name` stays the workspace name.
  from: { workspaceId: string; name: string; paneId?: string; surfaceId?: string; ptyId?: string; displayName?: string };
  // `to.ptyId` (optional) is a delivery-time pty SNAPSHOT — channel-mention
  // autoresponse stores it so a deferred flush can fail closed if the pane
  // restarted (successor agent now holds the paneId) before delivery.
  to: { workspaceId: string; name: string; paneId?: string; surfaceId?: string; ptyId?: string; displayName?: string };
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  [key: string]: unknown;
}

// --- Task (A2A standard + wmux extensions in metadata) ---

export interface Task {
  kind: 'task';
  id: string;
  status: TaskStatus;
  history: Message[];
  artifacts: Artifact[];
  metadata: WmuxTaskMetadata;
}

// --- Agent discovery ---

export interface AgentSkill {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
}

export interface AgentCard {
  name: string;
  description?: string;
  url: string;
  version: string;
  capabilities: {
    streaming?: boolean;
    pushNotifications?: boolean;
    stateTransitionHistory?: boolean;
  };
  skills: AgentSkill[];
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  metadata?: {
    workspaceId: string;
    status: 'idle' | 'busy' | 'offline';
    [key: string]: unknown;
  };
}

// === Utility: generate unique IDs ===
export function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

// === Security: sanitize text before PTY write ===

/**
 * Strips dangerous control characters from text before writing to a PTY.
 * Removes: NULL byte (\x00) and C1 control characters (\x80-\x9f).
 * Preserves: CR (\r), LF (\n), Tab (\t), ESC sequences (\x1b[...),
 * and other standard terminal control characters needed for normal operation.
 */
export function sanitizePtyText(text: string): string {
  // Remove NULL byte and C1 control characters (U+0080–U+009F)
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00\u0080-\u009f]/g, '');
}

/**
 * sanitizePtyText for what the user typed in a pane. Ctrl+Space (with Alt too)
 * is a key whose byte is NUL: that chunk passes as it is. A NUL among other
 * text is no key and is removed as everywhere else.
 */
export function sanitizeTypedPtyText(data: string): string {
  return data === '\x00' || data === '\x1b\x00' ? data : sanitizePtyText(data);
}

/**
 * Validates and clamps a user-supplied name string.
 * Returns the trimmed string if valid, or throws if invalid.
 */
export function validateName(value: string, label: string, maxLength = 100): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw new Error(`${label} must be ${maxLength} characters or fewer`);
  }
  return trimmed;
}

/**
 * Validates a message body string.
 * Returns the trimmed string if valid, or throws if invalid.
 */
export function validateMessage(value: string, maxLength = 10000): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error('Message must not be empty');
  }
  if (trimmed.length > maxLength) {
    throw new Error(`Message must be ${maxLength} characters or fewer`);
  }
  return trimmed;
}

// === Factory functions ===
export function createSurface(ptyId: string, shell: string, cwd: string): Surface {
  return {
    id: generateId('surface'),
    ptyId,
    title: shell,
    shell,
    cwd,
  };
}

/** #1086/#1091 — a leaf mirroring a session on a paired remote host, living
 *  in an ordinary local workspace's own pane tree (not a separate remote
 *  workspace). `ptyId: ''` mirrors the `browser` surface convention so every
 *  existing ptyId-gated check already treats it as non-local without edits. */
export function createRemoteSurface(
  hostId: string,
  sessionId: string,
  shell: string,
  cwd: string,
  /** #1129 — true only when this desktop minted `sessionId` and is therefore
   *  the thing responsible for destroying it when the tab closes. Defaults to
   *  false so a future attach-to-existing caller is non-destructive unless it
   *  says otherwise. */
  owned = false,
  /** #1329 — the host-side workspace `sessionId` lives in, when the caller
   *  knows it (the mint flows do: they chose the id). Omitted leaves the
   *  surface without a liveness feed, exactly as before this field existed. */
  remoteWorkspaceId?: string,
): Surface {
  return {
    id: generateId('surface'),
    ptyId: '',
    title: shell || 'Remote',
    shell,
    cwd,
    surfaceType: 'remote-terminal',
    remoteHostId: hostId,
    remoteSessionId: sessionId,
    ...(remoteWorkspaceId ? { remoteWorkspaceId } : {}),
    ...(owned ? { remoteOwned: true } : {}),
  };
}

export function createLeafPane(surface?: Surface, ordinal?: number): PaneLeaf {
  const surfaces = surface ? [surface] : [];
  return {
    id: generateId('pane'),
    type: 'leaf',
    surfaces,
    activeSurfaceId: surfaces[0]?.id || '',
    // P2: single-leaf direct callers (e.g. splitPane) pass an explicit ordinal
    // from the workspace high-water counter; multi-leaf factory callers omit it
    // and rely on a post-construction `assignPaneOrdinals` DFS renumber.
    ...(ordinal !== undefined ? { ordinal } : {}),
  };
}

/**
 * P2 — assign a per-workspace `ordinal` to every leaf in a pane tree in DFS
 * order (matches getLeafPanes/collectLeafPanes traversal), starting at `start`.
 * Returns the next free ordinal — the workspace's new `nextPaneOrdinal`
 * high-water mark. Mutates the tree in place; callers pass a freshly built or
 * cloned tree. This is the single allocation primitive for every multi-leaf
 * construction path (createWorkspace, presets, layout templates, duplicate,
 * hydration backfill), so adding a leaf-construction site never needs to thread
 * a counter through the factory — it renumbers at the workspace boundary.
 */
export function assignPaneOrdinals(root: Pane, start: number): number {
  let n = start;
  const walk = (p: Pane): void => {
    if (p.type === 'leaf') {
      p.ordinal = n;
      n += 1;
    } else {
      for (const child of p.children) walk(child);
    }
  };
  walk(root);
  return n;
}

export function createWorkspace(name: string, wsOrdinal = 1): Workspace {
  const rootPane = createLeafPane();
  const nextPaneOrdinal = assignPaneOrdinals(rootPane, 1);
  return {
    id: generateId('ws'),
    name,
    rootPane,
    activePaneId: rootPane.id,
    wsOrdinal,
    nextPaneOrdinal,
  };
}

/**
 * Deep-clone a pane tree for workspace duplication.
 *
 * Every pane and surface id is regenerated (ids must stay globally unique) and
 * each surface's `ptyId` is cleared + `scrollbackFile` dropped, so the cloned
 * panes spawn FRESH PTYs on mount (Terminal self-create path) instead of
 * aliasing the source workspace's live sessions or replaying its scrollback.
 *
 * Everything that defines the *shape and intent* of the layout is preserved:
 * branch direction/sizes, and each surface's shell, cwd, surfaceType, browser
 * URL/partition, editor path, and title — plus leaf pane metadata. Browser and
 * editor surfaces keep their content pointer (URL / file path) so a duplicated
 * layout reopens to the same places.
 */
export function clonePaneTreeFresh(pane: Pane): Pane {
  if (pane.type === 'leaf') {
    const surfaces: Surface[] = pane.surfaces.map((s) => {
      // Spread to preserve shell/cwd/type and any browser/editor pointers,
      // then reset ptyId and drop scrollbackFile (keyed by the OLD surface id)
      // so the clone is a clean slate that spawns its own PTY on mount.
      const next: Surface = { ...s, id: generateId('surface'), ptyId: '' };
      delete next.scrollbackFile;
      // #1100, CodeRabbit round 1 — remoteHostId/remoteSessionId identify a
      // LIVE remote session. Spreading them onto the clone double-attaches
      // the same session from two tabs, which then fight over input. The
      // clone gets an empty remote-terminal placeholder instead (same "spawns
      // fresh on mount" contract a local terminal's reset ptyId gets).
      delete next.remoteHostId;
      delete next.remoteSessionId;
      // #1329 — the host-side workspace id is part of that same session
      // pointer: keeping it would make the clone register a liveness feed for
      // a workspace it holds no session in.
      delete next.remoteWorkspaceId;
      // …and with the session pointer gone, the ownership claim over it must
      // go too (#1129): a clone that kept `remoteOwned` would offer to
      // destroy a session it does not point at.
      delete next.remoteOwned;
      // #2398 — a staged dead-pane recovery names the SOURCE pane's dead
      // session (its directory, WSL target and resume binding); the clone is
      // a fresh pane under the copied profile, not that session's replacement.
      delete next.pendingRecovery;
      return next;
    });
    // Preserve which surface was active by POSITION, since ids changed.
    const activeIdx = pane.surfaces.findIndex((s) => s.id === pane.activeSurfaceId);
    // P2 (checklist G): do NOT carry `metadata` onto the clone. The clone is a
    // new paneId, so a copied `label` would be an orphan that round-trips to
    // session.json (a second persist path competing with MetadataStore) and
    // shadows the fresh auto name. `ordinal` is intentionally omitted too —
    // duplicateWorkspace renumbers the whole clone via assignPaneOrdinals so the
    // duplicate gets a fresh 1..n sequence rather than the source's numbers.
    return {
      id: generateId('pane'),
      type: 'leaf',
      surfaces,
      activeSurfaceId: surfaces[activeIdx >= 0 ? activeIdx : 0]?.id ?? '',
    };
  }
  return {
    id: generateId('pane'),
    type: 'branch',
    direction: pane.direction,
    children: pane.children.map(clonePaneTreeFresh),
    ...(pane.sizes ? { sizes: [...pane.sizes] } : {}),
  };
}

// === Security: URL validation for SSRF prevention ===

type UrlValidationResult = { valid: boolean; reason?: string };

/**
 * The one opt-in that widens the navigation policy: RFC1918 private ranges
 * (10/8, 172.16/12, 192.168/16 and their IPv6 ULA analogue fc00::/7).
 *
 * Two switches turn it on: the Settings toggle (Settings → Browser, owned and
 * persisted by wmux main) and this environment variable. Either is enough.
 *
 * #1359: every entry point that loads a URL — browser_navigate, browser_tabs
 * new, browser_open, replay — must reach the same verdict for the same URL, so
 * the policy stays one function. The switch is an INPUT to it
 * (`NavigationPolicyOptions`), built only by `navigationPolicyOptions()`, and
 * never read or OR-ed at a call site.
 *
 * Link-local (169.254.0.0/16, fe80::/10), the null address, non-127.0.0.1
 * loopback and the cloud instance metadata addresses that sit inside otherwise
 * reachable ranges (fd00:ec2::/64 in fc00::/7, 100.100.100.200 in
 * 100.64.0.0/10) stay blocked even with the opt-in: the SSRF hardening this
 * policy exists for is aimed at instance metadata, which an intranet user has
 * no reason to reach through an agent.
 */
export const ALLOW_PRIVATE_NETWORK_ENV = 'WMUX_ALLOW_PRIVATE_NETWORK';

/**
 * How a caller turns the private ranges on. Appended to every block reason the
 * opt-in would lift, so a refusal carries its own remedy. The setting comes
 * first: it is the switch a user can reach, and it takes effect on the next
 * navigation without a restart.
 */
const ALLOW_PRIVATE_NETWORK_HINT =
  'to allow private ranges, turn on Settings → Browser → Allow private network addresses ' +
  `(or set ${ALLOW_PRIVATE_NETWORK_ENV}=1 in the environment that launches wmux)`;

/** The inputs the navigation policy takes. Build with `navigationPolicyOptions`. */
export interface NavigationPolicyOptions {
  /** RFC1918 and fc00::/7 are reachable. */
  readonly allowPrivateNetwork: boolean;
}

/** Whether this process's environment turns the private ranges on. */
export function privateNetworkEnvAllowed(): boolean {
  // `process` is absent in the renderer bundle; an absent switch means off.
  const value =
    typeof process !== 'undefined' ? process.env?.[ALLOW_PRIVATE_NETWORK_ENV] : undefined;
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

/**
 * The ONE place the opt-in is decided: the Settings toggle OR the environment
 * variable. `settingOn` is the toggle as the caller's process knows it — main
 * reads its own store; the MCP server asks main, and passes `false` when main
 * cannot answer, which leaves the environment variable as the only switch.
 */
export function navigationPolicyOptions(settingOn: boolean): NavigationPolicyOptions {
  return { allowPrivateNetwork: settingOn || privateNetworkEnvAllowed() };
}

function blockedPrivate(range: string): UrlValidationResult {
  return {
    valid: false,
    reason: `Blocked private IP address (${range}) — ${ALLOW_PRIVATE_NETWORK_HINT}`,
  };
}

function parseIpv4Octets(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;

  const octets = parts.map((part) => Number.parseInt(part, 10));
  if (octets.some((octet) => Number.isNaN(octet) || octet < 0 || octet > 255)) {
    return null;
  }

  return octets;
}

function validateIpv4NavigationAddress(
  address: string,
  options: NavigationPolicyOptions,
): UrlValidationResult {
  const octets = parseIpv4Octets(address);
  if (!octets) return { valid: false, reason: `Invalid IPv4 address: ${address}` };

  // 127.0.0.1 is allowed for local development; block other 127.x.x.x.
  if (octets[0] === 127) {
    return octets[1] === 0 && octets[2] === 0 && octets[3] === 1
      ? { valid: true }
      : { valid: false, reason: 'Blocked loopback address' };
  }

  // A cloud provider's instance metadata address. It sits in 100.64.0.0/10
  // (shared address space: CGNAT, Tailscale), which stays reachable, so only
  // this one address is refused.
  if (octets[0] === 100 && octets[1] === 100 && octets[2] === 100 && octets[3] === 200) {
    return { valid: false, reason: 'Blocked cloud instance metadata address (100.100.100.200)' };
  }

  // Block 10.0.0.0/8
  if (octets[0] === 10) {
    return options.allowPrivateNetwork ? { valid: true } : blockedPrivate('10.0.0.0/8');
  }

  // Block 172.16.0.0/12 (172.16.x.x – 172.31.x.x)
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) {
    return options.allowPrivateNetwork ? { valid: true } : blockedPrivate('172.16.0.0/12');
  }

  // Block 192.168.0.0/16
  if (octets[0] === 192 && octets[1] === 168) {
    return options.allowPrivateNetwork ? { valid: true } : blockedPrivate('192.168.0.0/16');
  }

  // Block 169.254.0.0/16 (link-local, includes cloud metadata 169.254.169.254)
  if (octets[0] === 169 && octets[1] === 254) {
    return { valid: false, reason: 'Blocked link-local/cloud metadata address (169.254.0.0/16)' };
  }

  // Block 0.0.0.0
  if (octets.every((o) => o === 0)) {
    return { valid: false, reason: 'Blocked null address (0.0.0.0)' };
  }

  return { valid: true };
}

function expandIpv6NavigationAddress(address: string): string[] | null {
  let normalized = address.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');

  if (normalized.includes('.') && lastColon !== -1) {
    const embeddedIpv4 = normalized.slice(lastColon + 1);
    const octets = parseIpv4Octets(embeddedIpv4);
    if (!octets) return null;

    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const pieces = normalized.split('::');
  if (pieces.length > 2) return null;

  const [head, tail] = pieces;
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail ? tail.split(':').filter(Boolean) : [];
  const allParts = [...headParts, ...tailParts];
  if (allParts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) {
    return null;
  }

  if (!normalized.includes('::')) {
    return headParts.length === 8 ? headParts.map((part) => part.padStart(4, '0')) : null;
  }

  const missingGroups = 8 - allParts.length;
  if (missingGroups < 1) return null;

  return [
    ...headParts.map((part) => part.padStart(4, '0')),
    ...Array.from({ length: missingGroups }, () => '0000'),
    ...tailParts.map((part) => part.padStart(4, '0')),
  ];
}

/** The dotted IPv4 address two expanded IPv6 groups carry. */
function ipv4FromGroups(hiGroup: string, loGroup: string): string {
  const hi = Number.parseInt(hiGroup, 16);
  const lo = Number.parseInt(loGroup, 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

function validateIpv6NavigationAddress(
  address: string,
  options: NavigationPolicyOptions,
): UrlValidationResult {
  const expanded = expandIpv6NavigationAddress(address);
  if (!expanded) return { valid: false, reason: `Invalid IPv6 address: ${address}` };

  const compact = expanded.join(':');
  if (compact === '0000:0000:0000:0000:0000:0000:0000:0000') {
    return { valid: false, reason: 'Blocked null IPv6 address (equivalent to 0.0.0.0)' };
  }
  if (compact === '0000:0000:0000:0000:0000:0000:0000:0001') {
    return { valid: true };
  }

  // Block IPv4-mapped IPv6 (::ffff:x.x.x.x / ::ffff:hhhh:hhhh) and
  // IPv4-compatible IPv6 (::x.x.x.x / ::hhhh:hhhh) by validating the embedded
  // IPv4 address after WHATWG URL normalization has converted dotted quads to
  // hexadecimal groups.
  const isIpv4Mapped = expanded.slice(0, 5).every((group) => group === '0000') && expanded[5] === 'ffff';
  const isIpv4Compatible = expanded.slice(0, 6).every((group) => group === '0000');
  if (isIpv4Mapped || isIpv4Compatible) {
    const ipv4 = ipv4FromGroups(expanded[6], expanded[7]);
    const embeddedResult = validateIpv4NavigationAddress(ipv4, options);
    if (!embeddedResult.valid) {
      return { valid: false, reason: `Blocked IPv4-mapped/compatible IPv6: embedded ${ipv4} — ${embeddedResult.reason}` };
    }
  }

  // Two more forms carry an IPv4 address a translator or relay delivers to:
  // NAT64 (64:ff9b::/96, the address in the last 32 bits) and 6to4
  // (2002::/16, the address in bits 16-47). Same rule: the embedded address
  // gets the IPv4 verdict.
  const isNat64 =
    expanded[0] === '0064' && expanded[1] === 'ff9b' && expanded.slice(2, 6).every((group) => group === '0000');
  if (isNat64) {
    const ipv4 = ipv4FromGroups(expanded[6], expanded[7]);
    const embeddedResult = validateIpv4NavigationAddress(ipv4, options);
    if (!embeddedResult.valid) {
      return { valid: false, reason: `Blocked NAT64 IPv6 (64:ff9b::/96): embedded ${ipv4} — ${embeddedResult.reason}` };
    }
  }
  if (expanded[0] === '2002') {
    const ipv4 = ipv4FromGroups(expanded[1], expanded[2]);
    const embeddedResult = validateIpv4NavigationAddress(ipv4, options);
    if (!embeddedResult.valid) {
      return { valid: false, reason: `Blocked 6to4 IPv6 (2002::/16): embedded ${ipv4} — ${embeddedResult.reason}` };
    }
  }

  // A cloud provider's IPv6 instance metadata range. It sits in fc00::/7, so it
  // is refused here, before the private-network switch is consulted.
  if (expanded[0] === 'fd00' && expanded[1] === '0ec2' && expanded[2] === '0000' && expanded[3] === '0000') {
    return { valid: false, reason: 'Blocked cloud instance metadata address (fd00:ec2::/64)' };
  }

  const firstGroup = Number.parseInt(expanded[0], 16);
  if ((firstGroup & 0xfe00) === 0xfc00) {
    return options.allowPrivateNetwork
      ? { valid: true }
      : {
          valid: false,
          reason: `Blocked private IPv6 address (fc00::/7) — ${ALLOW_PRIVATE_NETWORK_HINT}`,
        };
  }
  // Deprecated site-local (fec0::/10): the older form of a private range, so
  // it follows the same switch.
  if ((firstGroup & 0xffc0) === 0xfec0) {
    return options.allowPrivateNetwork
      ? { valid: true }
      : {
          valid: false,
          reason: `Blocked site-local IPv6 address (fec0::/10) — ${ALLOW_PRIVATE_NETWORK_HINT}`,
        };
  }
  if ((firstGroup & 0xffc0) === 0xfe80) {
    return { valid: false, reason: 'Blocked link-local IPv6 address (fe80::/10)' };
  }

  return { valid: true };
}

/**
 * The address-level half of the navigation policy, for callers that already
 * hold a literal IP — notably the main-process guard, which re-checks every
 * address a hostname resolved to (#1359: it used to carry its own copy of
 * these ranges, which had drifted from this one).
 */
export function validateNavigationAddress(
  address: string,
  options: NavigationPolicyOptions,
): UrlValidationResult {
  return address.includes(':')
    ? validateIpv6NavigationAddress(address, options)
    : validateIpv4NavigationAddress(address, options);
}

/**
 * Fast preflight validation for browser navigation URLs.
 *
 * This blocks dangerous schemes and obvious private/null/link-local literal
 * addresses before navigation requests leave the caller. Hostname resolution
 * checks are enforced separately in the main process at the actual navigation
 * boundary.
 */
export function validateNavigationUrl(
  url: string,
  options: NavigationPolicyOptions,
): UrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, reason: 'Invalid URL' };
  }

  // Only allow http and https schemes
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:') {
    return { valid: false, reason: `Blocked URL scheme: ${scheme}` };
  }

  // WHATWG URL keeps IPv6 literals bracketed in Node/Electron. Strip the
  // brackets before doing range checks so private/link-local prefixes and
  // IPv4-mapped forms cannot bypass validation.
  const rawHostname = parsed.hostname.toLowerCase();
  const hostname = rawHostname.startsWith('[') && rawHostname.endsWith(']')
    ? rawHostname.slice(1, -1)
    : rawHostname;

  // Allow localhost and IPv4/IPv6 loopback
  if (hostname === 'localhost') {
    return { valid: true };
  }

  if (hostname.includes(':')) {
    return validateIpv6NavigationAddress(hostname, options);
  }

  // Check for IPv4 addresses
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
    return validateIpv4NavigationAddress(hostname, options);
  }

  return { valid: true };
}


/** The agents the one-time "Show this as a chat?" question is asked for. */
export type ChatViewAskAgent = 'claude' | 'codex';

/**
 * The one-time "Show this as a chat?" question: each supported agent's answer
 * once given, or `'never'` when it is not asked at all (an existing user, or
 * one who changed the setting in Settings).
 */
export type ChatViewFirstAsk = 'never' | Partial<Record<ChatViewAskAgent, 'show' | 'terminal'>>;
