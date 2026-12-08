import type { AgentStatus, Task, PaneLeaf, Surface } from '../../../shared/types';
import { getLeafPanes, getWorkspaceLeafPanes, getWorkspacePtyIds } from '../../../shared/paneUtils';
import { stashedPaneLiveness } from '../../../shared/paneStash';
import { isBrainPtyId } from '../../../shared/constants';
import { remoteAgentKey } from '../../../shared/remoteHosts';
import { isShadowWorkspaceId, LOCAL_PC_ID } from '../../../shared/pcRail';
import { isWorkSurfaceType, splitShownTerminal } from '../../components/Pane/surfaceKinds';
import type { AttachedRemoteWorkspace } from '../slices/remoteWorkspacesSlice';
import type { StoreState } from '../index';
import { selectDownHostIds, selectOutdatedRemoteKeys } from './pcRail';
import { flattenAgentText } from '../../../shared/assistantPreview';
import type { WorkTask } from '../../../shared/workTask';
import { quietProviderWaitStatus } from '../slices/providerWaitSlice';

// ─── S-C1 Fleet View — derived "all agents, all workspaces" model ────────────
//
// Pure derivation over `state.workspaces`. Every workspace is eagerly loaded
// with its full pane tree (workspaceSlice.loadSession sets
// `state.workspaces = data.workspaces`), so background workspaces are complete
// data structures — just unrendered. There is therefore no daemon round-trip
// and no dedicated `fleetSlice`: duplicating the tree into a second store would
// only invite staleness. Fleet View adds a UI flag (uiSlice) and this selector.

export interface FleetPane {
  workspaceId: string;
  workspaceName: string;
  paneId: string;
  surfaceId: string;
  /** Active surface's PTY id. '' when the surface has not spawned a PTY yet. */
  ptyId: string;
  agentStatus: AgentStatus;
  /** Only populated for the workspace's ACTIVE pane — see status fidelity note. */
  agentName?: string;
  /** P2 — the user's pane rename (paneLabel mirror), if any. The card's
   *  displayName prefers this so a rename shows in the cockpit too; undefined
   *  falls back to agentName/title. */
  paneLabel?: string;
  cwd?: string;
  title: string;
  surfaceType: 'terminal' | 'browser' | 'editor' | 'preview' | 'diff' | 'board' | 'git' | 'review' | 'remote-terminal' | 'placeholder';
  /** True when this leaf is its workspace's active pane (badge fidelity hint). */
  isActivePane: boolean;
  /**
   * Hook-driven activity line for the active surface's PTY (fleet-activity-line
   * -hook.md). Sourced from the per-ptyId `surfaceActivity` map (PostToolUse →
   * summarizeActivity → throttled in main). Present only for panes whose agent
   * emits PostToolUse hooks; FleetCard falls back to the raw scrollback tail
   * when absent. Reflects the most recent FINISHED tool, not the live one.
   */
  activity?: string;
  /**
   * X8 supervision mirror for this pane's active-surface PTY, from the per-ptyId
   * `supervisionByPtyId` slice (daemon PaneSupervisor sticky status + restart
   * count). Undefined when the pane is unsupervised. Lets the cockpit show that
   * a declared/unattended agent is armed (and how many times it has restarted)
   * or that its runaway guard tripped (`stopped` — the supervisor gave up and a
   * human is needed).
   */
  supervision?: { status: 'armed' | 'stopped'; restartCount: number };
  /**
   * The pane is quietly waiting out a provider usage limit (shared/usageLimit):
   * its `error` is not counted as attention and the row reads "Waiting". Unset
   * once the hold ends, so a reset that passed without a release is attention again.
   */
  usageLimitWaiting?: true;
  /** The pane's Codex is waiting on its provider (shared/providerWait): its
   *  running claim reads idle and the row reads "Waiting (provider)". */
  providerWaiting?: true;
  /**
   * True when this pane is stashed (#977) — owned and running, but not in the
   * layout. Fleet is deliberately layout-independent (README: "every roster in
   * the app derives from this one selector"), so a stashed agent that starts
   * waiting on the user must still light the workspace dot and the "N need you"
   * chip. Consumers use the flag to unstash before jumping, since every focus
   * path filters on the visible tree and would otherwise no-op in silence.
   */
  stashed?: boolean;
  /**
   * DISPLAY state, not a status: this pane reads 'running' but nothing has
   * reported in for UNVERIFIABLE_AFTER_MS, so "busy" is no longer a claim the
   * app can stand behind. Deliberately NOT a new AgentStatus value — the
   * roll-up ranking, the needs-you ordering and the pane_list schema all stay
   * exactly as they are; only the rendition changes (hollow amber ring +
   * "No update for 34m").
   */
  unverifiable: boolean;
  /** Milliseconds since this pane's last activity stamp. Only set when
   *  `unverifiable` — it is that state's evidence, and its label. */
  staleForMs?: number;
  /**
   * #1343 — this row is an agent session running on a REMOTE host, mirrored in
   * as a remote-terminal surface. Present only when the caller supplied
   * `remoteWorkspaces` AND a live (non-stale) host entry carries agent
   * metadata for the session. `ptyId` is then the synthetic
   * `remote:{hostId}:{sessionId}` key, never a local ptyId.
   *
   * Consumers that COMMAND panes (DeckFleet) must not list these: a remote
   * pane is only drivable through the host's own input API, not the local
   * input path. They already exclude them twice over — by not passing
   * `remoteWorkspaces` at all, and by filtering on `surfaceType === 'terminal'`
   * (a remote row keeps `surfaceType: 'remote-terminal'`).
   */
  remote?: { hostId: string; hostLabel: string };
  /** The host of a remote-terminal row, set even when no agent resolved
   *  (`remote` absent): the list grouped by device puts it under that host. */
  remoteHostId?: string;
  /**
   * The local ptyId of the BACKGROUND tab whose attention status won this
   * row's rollup (a background tab awaiting input while the active tab is
   * idle). Set only when it differs from `ptyId`. Whatever acts on or reads
   * the row's urgent state — its question, its last message, a Message verb,
   * a jump — targets this pty (`fleetTargetPtyId`), not the active tab.
   */
  attentionPtyId?: string;
}

/** The pty a row's urgent state lives on: the winning background tab, else
 *  the active surface. */
export function fleetTargetPtyId(pane: Pick<FleetPane, 'ptyId' | 'attentionPtyId'>): string {
  return pane.attentionPtyId ?? pane.ptyId;
}

/** Minimal store surface the selector reads — keeps the fixture trivial and the
 *  subscription narrow (the FleetView memoizes on exactly these fields). */
export type FleetSelectorState = Pick<StoreState, 'workspaces' | 'surfaceAgentStatus' | 'surfaceActivity'> & {
  /** P2 — pane rename mirror. Optional so existing fixtures stay terse; the
   *  live FleetView always passes the real map. */
  paneLabel?: StoreState['paneLabel'];
  /** X8 supervision mirror (per-ptyId). Optional so existing fixtures stay
   *  terse; the live FleetView always passes the real map. */
  supervisionByPtyId?: StoreState['supervisionByPtyId'];
  /** ptyIds quietly waiting out a usage limit (usageLimitSlice). Optional so
   *  existing fixtures stay terse. */
  usageLimitWaiting?: StoreState['usageLimitWaiting'];
  /** ptyIds whose Codex waits on its provider (providerWaitSlice). Optional
   *  so existing fixtures stay terse. */
  providerWaiting?: StoreState['providerWaiting'];
  /** Hook-driven 'running' inputs (orca-style). Both optional so existing
   *  fixtures/tests get the pre-existing behavior (no hook-freshness); the live
   *  store always provides them. `agentClockMs` is the read-time clock so a
   *  stale stamp decays without a new event (bumped by useAgentActivityClock). */
  surfaceActivityAt?: StoreState['surfaceActivityAt'];
  agentClockMs?: StoreState['agentClockMs'];
  /** Per-PTY agent identity — gates workspace-level metadata inheritance so a
   *  non-agent active pane (e.g. btop) never borrows the agent's name/status.
   *  Optional so existing fixtures stay terse. */
  surfaceAgent?: StoreState['surfaceAgent'];
  /** #1168 — per-PTY transcript-derived pending question. The roster promotes
   *  this straight to `awaiting_input` ("the strongest evidence that this agent
   *  needs input"); this pass has to read the same signal or the dot above the
   *  roster contradicts it. Optional so existing fixtures stay terse. */
  surfacePendingQuestion?: StoreState['surfacePendingQuestion'];
  /** A pane with no agent whose command waits on stdin (daemon/shellPrompt):
   *  Needs you, like a pending question. Optional so existing fixtures stay terse. */
  surfaceShellPrompt?: StoreState['surfaceShellPrompt'];
  /** Liveness inputs for the `unverifiable` display state — the same two maps
   *  `isPaneAgentBusy` ranks above the heuristic. A pane whose shell is back at
   *  a prompt or whose agent process is gone is IDLE, not unverifiable, so a
   *  `false` in either map vetoes the ring. Optional so existing fixtures stay
   *  terse; the live store always provides them. */
  commandRunningByPtyId?: StoreState['commandRunningByPtyId'];
  agentAliveByPtyId?: StoreState['agentAliveByPtyId'];
  /** The hook turn latch — ptyId → turn-start stamp, present only while the
   *  pane's agent has an open turn nobody has ended. See surfaceTurnOpenAt in
   *  paneSlice: this is a CLAIM the selector must not age out, unlike
   *  `surfaceActivityAt`, which is evidence and decays at HOOK_RUNNING_TTL_MS.
   *  Optional so existing fixtures stay terse. */
  surfaceTurnOpenAt?: StoreState['surfaceTurnOpenAt'];
  /** #1463 — ptyId → when its last turn ended (complete/waiting/error). Activity evidence
   *  older than this belongs to the finished turn (see isHookRunning).
   *  Optional so existing fixtures stay terse. */
  surfaceTurnEndAt?: StoreState['surfaceTurnEndAt'];
  /** ptyId → when an Agent Teams teammate of the pane's agent last reported
   *  working (see isTeammateRunning). Optional so existing fixtures stay terse. */
  surfaceTeammatesAt?: StoreState['surfaceTeammatesAt'];
  /**
   * PRECOMPUTED hook-'running' verdicts, ptyId → true. Supplied instead of
   * `agentClockMs` by a consumer that must not re-run on every clock tick: the
   * decay clock bumps every 2 s while any agent is fresh, and the ONLY thing it
   * can change about a roster row is whether that row's activity stamp has aged
   * past HOOK_RUNNING_TTL_MS — which is precisely this map. Subscribing to it
   * shallowly turns "re-derive the fleet every 2 s" into "re-derive it when a
   * dot actually flips".
   *
   * Produced by `selectHookRunningByPtyId`, which calls the same `isHookRunning`
   * this selector would have called, so the two cannot drift. When absent the
   * selector derives it inline from the clock, exactly as before.
   */
  hookRunningByPtyId?: Record<string, boolean>;
  /**
   * #1343 — attached remote-host mirrors. Supplied ONLY by consumers that
   * should see remote agents (Fleet View, the titlebar vitals chip). Left out,
   * remote-terminal surfaces derive exactly as before: an anonymous idle row
   * with an empty ptyId. See FleetPane.remote.
   */
  remoteWorkspaces?: AttachedRemoteWorkspace[];
  /** Paired PCs the rail calls down (`selectDownHostIds`, the rule the
   *  "Lost the connection" notice uses): their remote-terminal rows leave,
   *  agent or not. A consumer passing an explicit object supplies this; one
   *  passing the live store is read through the two rail fields below. */
  downHostIds?: ReadonlySet<string>;
  /** Attachment keys whose kept snapshot the rail has outdated
   *  (`selectOutdatedRemoteKeys`): they resolve no agent. Supplied like
   *  `downHostIds`. */
  outdatedRemoteKeys?: ReadonlySet<string>;
  pcRailHostStatus?: StoreState['pcRailHostStatus'];
  pcRailFeeds?: StoreState['pcRailFeeds'];
  /** ptyId → the agent's last reported message (the Fleet row's one-line
   *  detail for finished and idle turns). Optional so existing fixtures stay
   *  terse; the live store always provides it. */
  surfaceLastMessage?: StoreState['surfaceLastMessage'];
};

/**
 * The agent metadata a remote-terminal surface can claim, or undefined.
 *
 * Shared by the sidebar roster (#1163) and the fleet pass (#1343) so the two
 * can never disagree about which remote sessions count as agents.
 *
 * Two rules, both load-bearing:
 *   - Search EVERY entry on the host, not just the first: multiple attached
 *     workspaces per host are supported (the dedup key is hostId:workspaceId),
 *     so a session in the host's second workspace must still resolve.
 *   - A host the rail calls down (`downHostIds`) resolves nothing: its agent
 *     status is frozen at the last good poll, and counting it would report a
 *     disconnected agent as live (or as needing you) indefinitely. One
 *     unanswered round is not down yet, so that entry keeps its last
 *     snapshot, until the rail hears from the host after it went stale
 *     (`outdatedKeys`): then the snapshot is no longer the host's last word.
 *     An entry the host answered without (gone) or refused resolves nothing
 *     at once, as it will not heal by itself.
 */
export function resolveRemoteAgent(
  remoteWorkspaces: AttachedRemoteWorkspace[] | undefined,
  hostId: string | undefined,
  sessionId: string | undefined,
  downHostIds?: ReadonlySet<string>,
  outdatedKeys?: ReadonlySet<string>,
): { agentName: string; status: AgentStatus; hostLabel: string } | undefined {
  if (!remoteWorkspaces || !hostId || !sessionId || downHostIds?.has(hostId)) return undefined;
  const attached = remoteWorkspaces.find(
    (r) => r.hostId === hostId
      && (!r.stale || (r.staleReason === 'unanswered' && !outdatedKeys?.has(r.key)))
      && r.panes.some((p) => p.sessionId === sessionId),
  );
  const pane = attached?.panes.find((p) => p.sessionId === sessionId);
  if (!pane?.agentName) return undefined;
  return {
    agentName: pane.agentName,
    status: pane.agentStatus ?? 'idle',
    hostLabel: attached?.hostLabel ?? hostId,
  };
}

/**
 * How long after a pane's last PostToolUse hook it still counts as 'running'
 * with no further signal. Generous on purpose (orca uses a 30-min safety net):
 * a real Claude turn ends via the Stop hook → 'complete' (an attention status
 * that outranks this), so this window only governs the "agent is thinking
 * between tools / a hook-less agent is working" case. Long enough to survive a
 * quiet reasoning gap or a multi-second tool, short enough that a crashed agent
 * (no Stop) settles to idle promptly.
 */
export const HOOK_RUNNING_TTL_MS = 120_000;

/**
 * The 'running' claim, from the two things that can make it — shared so every
 * per-pane consumer derives it identically.
 *
 * Two inputs, and the difference between them is the whole point:
 *   - `turnOpenAt` is a CLAIM. The agent's own turn-start hook said a turn
 *     began and nothing has said it ended, so it does not decay: a quiet turn
 *     (a long bash, a web search, silent reasoning) is still a turn.
 *   - `activityAt` is EVIDENCE, and evidence goes stale. It carries panes whose
 *     agent reports no turn start at all, and only within HOOK_RUNNING_TTL_MS.
 *
 * A consumer that reads only the second one disagrees with the workspace dot
 * about the same pane the moment a turn goes quiet past the TTL — live-observed
 * as an amber workspace row over a roster row reading "Idle".
 */
/**
 * An Agent Teams teammate of the pane's agent still works after the lead's
 * turn: its stamp is fresh, newer than the lead's last turn end, and the lead
 * is not waiting, on an error or on a question (those keep their status).
 * Its own stamp, never the activity one, so nothing else's running evidence
 * is touched; Fleet and the roster both read it here.
 */
export function isTeammateRunning(args: {
  teammatesAt: number | undefined;
  turnEndAt: number | undefined;
  agentClockMs: number | undefined;
  /** The lead's lifecycle status (surfaceAgent). */
  lifecycle: AgentStatus | undefined;
}): boolean {
  const { teammatesAt, turnEndAt, agentClockMs, lifecycle } = args;
  if (lifecycle === 'waiting' || lifecycle === 'error' || lifecycle === 'awaiting_input') return false;
  if (!teammatesAt || agentClockMs === undefined || agentClockMs - teammatesAt > HOOK_RUNNING_TTL_MS) return false;
  return turnEndAt === undefined || teammatesAt > turnEndAt;
}

export function isHookRunning(args: {
  /** `surfaceActivityAt[ptyId]` — last agent-activity stamp (ms), if any. */
  activityAt: number | undefined;
  /** `surfaceTurnOpenAt[ptyId]` — the open-turn latch stamp, if any. */
  turnOpenAt: number | undefined;
  /** The reactive decay clock (`state.agentClockMs`). */
  agentClockMs: number | undefined;
  /** `surfaceTurnEndAt[ptyId]` — when the last turn ended (complete/waiting/error). */
  turnEndAt?: number;
}): boolean {
  const { activityAt, turnOpenAt, agentClockMs, turnEndAt } = args;
  if (turnOpenAt !== undefined && turnOpenAt > 0) return true;
  // #1463 — evidence from BEFORE the turn's own end is about the finished
  // turn. Counting it repainted a seen, finished pane 'running' for the rest
  // of the TTL in Fleet while the roster showed it finished. Any new running
  // edge drops `turnEndAt` (setSurfaceAgentStatus), so fresh work still counts.
  if (turnEndAt !== undefined && activityAt !== undefined && activityAt <= turnEndAt) return false;
  return (
    activityAt !== undefined
    && activityAt > 0
    && agentClockMs !== undefined
    && agentClockMs - activityAt <= HOOK_RUNNING_TTL_MS
  );
}

/**
 * How long a pane may sit at 'running' with no signal of any kind before the
 * UI stops repeating the claim and says so instead ("No update for 34m").
 *
 * Mirrors `HOOK_AUTHORITY_TTL_MS` in `src/shared/hooks/HookSignalRouter.ts`:
 * past that window main no longer treats the hook stream as the authority on
 * this pane, so the renderer should not keep painting a confident amber dot
 * from it either. Deliberately a copy of the number rather than an import —
 * this file is renderer-pure and must not reach into main.
 */
export const UNVERIFIABLE_AFTER_MS = 30 * 60_000;

/**
 * Whole minutes of silence → the compact duration the ring's tooltip names.
 *
 * Caps at "30m+" rather than counting on: UNVERIFIABLE_AFTER_MS is 30 minutes,
 * so every value this is ever called with is already ≥ 30, and the precise
 * figure past that point is not something the app can stand behind either — the
 * clock that produces it ticks every 30 s only while a turn latch is open, and
 * exact minutes would be a second confident claim layered on top of the one the
 * ring exists to withdraw. "30m+" is the honest reading, and it is stable, so
 * the label stops re-rendering the sidebar for a number nobody is watching.
 */
export function formatStaleMinutes(minutes: number): string {
  return minutes >= 30 ? '30m+' : `${minutes}m`;
}

/**
 * Whether an agent is actively occupying a pane's active surface — the gate the
 * persistent resume chip (ResumeInfoChip) uses to stay hidden while a live agent
 * TUI owns the pane. Typing a resume command into a running agent would land in
 * the agent's input, not a shell, so the chip only surfaces once the agent has
 * settled or exited.
 *
 * Three tiers:
 *   1. AUTHORITATIVE — the OSC 133 shell-integration signal (`commandRunning`),
 *      when the pane's shell emits markers. `true` = a foreground command owns
 *      the PTY (busy); `false` = at a shell prompt (idle). This closes the gap
 *      the heuristic can't: a `claude` that sits idle past the activity TTL is
 *      still `commandRunning: true`, so the chip stays hidden the whole time it
 *      is up, and reappears the moment the shell is back at a prompt.
 *   2. PROCESS TRUTH (`agentProcessAlive`, daemon AgentProcessTracker) — the
 *      edge trigger for panes WITHOUT shell integration. `true` = the agent
 *      process is observed alive (a quiet claude past the TTL is still busy);
 *      `false` = it was observed and DIED — the alive→dead edge, however the
 *      agent exited (double Ctrl+C, /exit, crash). `undefined` = never
 *      attributed → fall through.
 *   3. HEURISTIC FALLBACK (both above undefined) — an OPEN HOOK TURN
 *      (`turnOpen`, which does not decay: the agent's own hook said a turn
 *      started and nothing has said it ended) OR
 *      recent hook activity within the TTL (focus-safe — `surfaceActivityAt` is
 *      NOT cleared on focus the way `surfaceAgentStatus` is) OR a live attention
 *      status still carried on a non-focused pane. `agentClockMs` freezes at
 *      `activityAt + TTL + grace` once every agent settles, so
 *      `agentClockMs - activityAt` exceeds the TTL and this flips false.
 */
export function isPaneAgentBusy(args: {
  /** `surfaceActivityAt[ptyId] ?? 0` — last agent-activity stamp (ms). */
  activityAt: number;
  /** The reactive decay clock (`state.agentClockMs`). */
  agentClockMs: number;
  /** `surfaceAgentStatus[ptyId]` — the pane's live attention status, if any. */
  status: AgentStatus | undefined;
  /**
   * `commandRunningByPtyId[ptyId]` — OSC 133 shell state. `true`/`false` is
   * authoritative and short-circuits; `undefined` (no shell integration) falls
   * through to the process-truth tier.
   */
  commandRunning?: boolean;
  /**
   * `agentAliveByPtyId[ptyId]` — process-truth agent liveness. `true`/`false`
   * short-circuits the heuristic; `undefined` (never attributed) falls through.
   */
  agentProcessAlive?: boolean;
  /**
   * `surfaceTurnOpenAt[ptyId] > 0` — the pane's hook reported a turn start and
   * nothing has reported its end. Sits inside tier 3 rather than above it: the
   * two authoritative tiers observe the PROCESS, and a process that is provably
   * gone outranks a claim its own hook left dangling.
   */
  turnOpen?: boolean;
}): boolean {
  const { activityAt, agentClockMs, status, commandRunning, agentProcessAlive, turnOpen } = args;
  // Tier 1 — authoritative OSC 133 signal. Ranked above process truth: when
  // the shell says it is back at a prompt, typing is safe even if some
  // background descendant lingers — and vice versa, a foreground non-agent
  // command (the agent died, the user ran `npm test`) must keep the chip away.
  if (commandRunning === true) return true;
  if (commandRunning === false) return false;
  // Tier 2 — process truth (the edge trigger).
  if (agentProcessAlive === true) return true;
  if (agentProcessAlive === false) return false;
  // Tier 3 — the hook's open-turn latch, then the activity heuristic.
  const hookRunning =
    turnOpen === true
    || (activityAt > 0 && agentClockMs - activityAt <= HOOK_RUNNING_TTL_MS);
  return (
    hookRunning ||
    status === 'running' ||
    status === 'waiting' ||
    status === 'awaiting_input' ||
    status === 'error'
  );
}

// Priority of each status for "which one wants the user most". Lower = more
// urgent. Drives both the per-leaf attention scan (a background tab can be
// awaiting_input while the active tab is idle) and the grid sort.
const STATUS_RANK: Record<AgentStatus, number> = {
  awaiting_input: 0,
  waiting: 1,
  error: 2,
  complete: 3,
  running: 4,
  idle: 5,
};

/**
 * One surface's attention status — the per-surface input to every fleet
 * roll-up, shared with the deck mirror so the two cannot disagree.
 *
 * Two kinds of attention, and #1509 is the difference between them:
 *   - UNREAD (`surfaceAgentStatus`): "something happened you have not looked
 *     at". Pane.tsx deletes it while the pane is focused, and that is right
 *     for a finished turn.
 *   - AWAITING A HUMAN: a dialog is open and the agent is blocked on it.
 *     Looking at it does not answer it, so it must outlive the focus clear.
 *     The pane's own lifecycle status (`surfaceAgent[pty].status`) carries
 *     it until THAT pane reports something else, whichever pane is focused.
 * Only `awaiting_input` is read from the lifecycle status; a viewed
 * complete / waiting / error stays cleared.
 */
export function surfaceAttentionStatus(
  state: Pick<FleetSelectorState, 'surfaceAgentStatus' | 'surfaceAgent' | 'surfacePendingQuestion' | 'surfaceShellPrompt' | 'usageLimitWaiting'>,
  ptyId: string,
): AgentStatus | undefined {
  // #1168 — a transcript-derived pending question outranks whatever the stop
  // payload settled this surface to, exactly as it does in
  // workspaceAgentRoster.
  if (state.surfacePendingQuestion?.[ptyId]?.trim()) return 'awaiting_input';
  // A command in a pane with no agent waits on stdin: a person has to answer it.
  if (state.surfaceShellPrompt?.[ptyId]) return 'awaiting_input';
  if (state.surfaceAgent?.[ptyId]?.status === 'awaiting_input') return 'awaiting_input';
  const status = state.surfaceAgentStatus[ptyId];
  return isQuietUsageLimitError(state.usageLimitWaiting, ptyId, status) ? undefined : status;
}

/**
 * A turn that died on a provider usage limit leaves `error`. While the hold
 * stands that is a pane waiting on a clock, not on the user: it is no
 * attention status at all. Owner decision 2026-10-03.
 */
export function isQuietUsageLimitError(
  waiting: Record<string, true> | undefined,
  ptyId: string | undefined,
  status: AgentStatus | undefined,
): boolean {
  return status === 'error' && !!ptyId && waiting?.[ptyId] === true;
}

/**
 * Status fidelity (S-C1 v1, confirmed scope):
 * `surfaceAgentStatus` only retains the ATTENTION statuses
 * (complete / waiting / awaiting_input / error) keyed per-ptyId — see paneSlice
 * ATTENTION_STATUSES. `running` / `idle` are *deleted* from that map,
 * so they are not available per background pane. Resolution order:
 *   1. surfaceAgentStatus[ptyId]  — accurate for attention states everywhere
 *   2. ws.metadata.agentStatus    — workspace-level, only valid for the ACTIVE pane
 *   3. 'idle'                      — default
 * `agentName` is likewise workspace-level (active-pane-derived), so it is
 * exposed only for the active pane to avoid mislabeling background panes.
 */
/**
 * The tab that represents a STASHED pane in single-row rollups (#977) — shared
 * by the sidebar roster and the fleet selector so the two can never disagree
 * about the same pane. The remembered active tab wins WHILE IT IS ALIVE; if
 * that session died with a sibling still running, deferring to it would report
 * the whole pane as exited with an agent working behind it. Order: the active
 * tab if live, then a live tab with a detected agent, then any live tab, then
 * the dead remnants. Visible panes keep the plain active-tab rule — on screen,
 * the dead active tab IS the thing the user is looking at.
 */
export function pickStashedRepresentativeSurface(
  leaf: PaneLeaf,
  surfaceAgent: Record<string, { name?: string } | undefined>,
): Surface | undefined {
  const terminals = leaf.surfaces.filter((s) => (s.surfaceType ?? 'terminal') === 'terminal');
  const live = terminals.filter((s) => !!s.ptyId);
  return (
    live.find((s) => s.id === leaf.activeSurfaceId)
    ?? live.find((s) => !!surfaceAgent[s.ptyId]?.name)
    ?? live[0]
    ?? terminals.find((s) => s.id === leaf.activeSurfaceId)
    ?? terminals[0]
    ?? leaf.surfaces[0]
  );
}

/**
 * The tab a pane's Fleet row is keyed on. Stashed panes use the shared #977
 * picker so the card and the sidebar roster can never disagree; visible panes
 * keep the plain active-tab rule, except that a work tab (browser, editor,
 * board…) draws beside the terminal column, which stays on screen, so the row
 * stays on that column's terminal. Every reader that asks which host a row
 * runs on (selectFleetPanes, selectDownHostAway) asks this.
 */
function fleetRowSurface(
  leaf: PaneLeaf,
  stashed: boolean,
  surfaceAgent: Record<string, { name?: string } | undefined>,
): Surface | undefined {
  if (stashed) return pickStashedRepresentativeSurface(leaf, surfaceAgent);
  const active = leaf.surfaces.find((s) => s.id === leaf.activeSurfaceId) ?? leaf.surfaces[0];
  return (isWorkSurfaceType(active?.surfaceType) && splitShownTerminal(leaf)) || active;
}

/**
 * ptyId → true for every pane the hook derivation currently calls 'running'.
 *
 * The clock-dependent half of `selectFleetPanes`, pulled out so a consumer can
 * subscribe to it SHALLOWLY and stop re-deriving the whole roster on a decay
 * tick that flips nothing. Cheap by construction: it walks the two per-pty
 * stamp maps, not the workspace tree.
 *
 * Uses `isHookRunning` — the same function the inline path calls — so a roster
 * fed this map and a roster fed the raw clock cannot disagree.
 */
export function selectHookRunningByPtyId(state: FleetSelectorState): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const turnOpen = state.surfaceTurnOpenAt ?? {};
  const activity = state.surfaceActivityAt ?? {};
  const teammates = state.surfaceTeammatesAt ?? {};
  for (const ptyId of new Set([...Object.keys(turnOpen), ...Object.keys(activity), ...Object.keys(teammates)])) {
    if (isHookRunning({
      activityAt: activity[ptyId],
      turnOpenAt: turnOpen[ptyId],
      agentClockMs: state.agentClockMs,
      turnEndAt: state.surfaceTurnEndAt?.[ptyId],
    }) || isTeammateRunning({
      teammatesAt: teammates[ptyId],
      turnEndAt: state.surfaceTurnEndAt?.[ptyId],
      agentClockMs: state.agentClockMs,
      lifecycle: state.surfaceAgent?.[ptyId]?.status,
    })) {
      // Only TRUE entries are kept: a shallow compare over a map that also
      // carried `false` would change identity for every pane that ever ran.
      out[ptyId] = true;
    }
  }
  return out;
}

/**
 * Whether a remote-terminal row can't be opened, so it doesn't show, agent or
 * anonymous: its host is down (the rail's rule), refused this computer, or
 * answered without the workspace holding the session. One unanswered round is
 * none of these: the row keeps its last snapshot until the rail calls it down.
 */
function remoteRowUnopenable(
  remoteWorkspaces: AttachedRemoteWorkspace[] | undefined,
  hostId: string,
  sessionId: string | undefined,
  down: ReadonlySet<string> | undefined,
): boolean {
  if (down?.has(hostId)) return true;
  if (!remoteWorkspaces) return false;
  const onHost = remoteWorkspaces.filter((r) => r.hostId === hostId);
  if (onHost.some((r) => r.stale && r.staleReason === 'refused')) return true;
  if (!sessionId) return false;
  const holding = onHost.filter((r) => r.panes.some((p) => p.sessionId === sessionId));
  return holding.length > 0 && holding.every((r) => r.stale && r.staleReason === 'gone');
}

/** Attachments the rail has outdated (see FleetSelectorState.outdatedRemoteKeys). */
export function fleetOutdatedRemoteKeys(
  state: Pick<FleetSelectorState, 'outdatedRemoteKeys' | 'remoteWorkspaces' | 'pcRailFeeds'>,
): ReadonlySet<string> | undefined {
  if (state.outdatedRemoteKeys) return state.outdatedRemoteKeys;
  const { remoteWorkspaces, pcRailFeeds } = state;
  return remoteWorkspaces && pcRailFeeds ? selectOutdatedRemoteKeys({ remoteWorkspaces, pcRailFeeds }) : undefined;
}

/** The PCs whose remote rows leave (see FleetSelectorState.downHostIds). */
export function fleetDownHostIds(
  state: Pick<FleetSelectorState, 'downHostIds' | 'pcRailHostStatus' | 'pcRailFeeds'>,
): ReadonlySet<string> | undefined {
  if (state.downHostIds) return state.downHostIds;
  const { pcRailHostStatus, pcRailFeeds } = state;
  return pcRailHostStatus && pcRailFeeds ? selectDownHostIds({ pcRailHostStatus, pcRailFeeds }) : undefined;
}

export function selectFleetPanes(state: FleetSelectorState): FleetPane[] {
  const result: FleetPane[] = [];
  const down = fleetDownHostIds(state);
  const outdated = fleetOutdatedRemoteKeys(state);
  for (const ws of state.workspaces) {
    const wsMeta = ws.metadata;
    // Workspace-wide (#977): a stashed agent is off-screen, not off-duty.
    const visibleIds = new Set(getLeafPanes(ws.rootPane).map((l) => l.id));
    for (const leaf of getWorkspaceLeafPanes(ws)) {
      const stashed = !visibleIds.has(leaf.id);
      const surf = fleetRowSurface(leaf, stashed, state.surfaceAgent ?? {});
      const ptyId = surf?.ptyId ?? '';
      // A remote row that can't be opened leaves, with or without an agent: a
      // plain remote shell there is no more reachable than an agent.
      if (
        surf?.surfaceType === 'remote-terminal' && surf.remoteHostId
        && remoteRowUnopenable(state.remoteWorkspaces, surf.remoteHostId, surf.remoteSessionId, down)
      ) continue;
      // #1343 — a remote-terminal surface has ptyId '' by contract and is
      // invisible to every local PTY-keyed map below, so without this it lands
      // as an anonymous idle card. Resolve it against the attached host mirror
      // instead, with the same rules the sidebar roster uses.
      //
      // IDENTITY is keyed on the leaf's ACTIVE surface, like every other field
      // on this row: this pass is one row per leaf, the roster is one row per
      // surface, so a background tab's agent NAME does not reach the card —
      // exactly as it does not for a background local agent. Its STATUS does,
      // through the rollup below.
      const remoteAgent =
        surf?.surfaceType === 'remote-terminal'
          ? resolveRemoteAgent(state.remoteWorkspaces, surf.remoteHostId, surf.remoteSessionId, down, outdated)
          : undefined;
      // The orchestrator's own brain pty is never a fleet member. It should
      // never reach a surface at all (pty.list filters it), so this is the
      // belt to that braces: every roster in the app — DeckFleet, FleetView,
      // the titlebar vitals chip, the mirror snapshot that feeds the deck
      // briefing — derives from this one selector, so excluding it here keeps
      // the brain from ever listing itself as an agent it can command.
      if (isBrainPtyId(ptyId)) continue;
      const isActivePane = ws.activePaneId === leaf.id;
      // Surface the most-urgent attention status across ANY of the leaf's
      // surfaces (a background TAB can be awaiting_input while the active tab
      // is idle), so a multi-tab pane that needs the user is never silently
      // shown as idle. The card otherwise stays keyed on the active surface.
      let attention: AgentStatus | undefined;
      // The local pty that set `attention` (undefined when a remote tab won).
      let attentionPty: string | undefined;
      // #1343 — the same rollup over the leaf's REMOTE tabs, tracked separately
      // so a remote row is never given a local agent's status (and vice versa)
      // while both still reach the workspace dot and the vitals chip.
      let remoteAttention: AgentStatus | undefined;
      for (const s of leaf.surfaces) {
        if (!s.ptyId) {
          // A remote tab has no ptyId, so the PTY-keyed scan below can never
          // see it. Without this a remote agent asking for the user from a
          // BACKGROUND tab is visible in the sidebar roster (which is per
          // surface) and nowhere else — the exact split this issue exists to
          // close, just one tab deeper.
          const rs = s.surfaceType === 'remote-terminal'
            ? resolveRemoteAgent(state.remoteWorkspaces, s.remoteHostId, s.remoteSessionId, down, outdated)?.status
            : undefined;
          if (rs && (remoteAttention === undefined || STATUS_RANK[rs] < STATUS_RANK[remoteAttention])) {
            remoteAttention = rs;
          }
          if (rs && (attention === undefined || STATUS_RANK[rs] < STATUS_RANK[attention])) {
            attention = rs;
            attentionPty = undefined;
          }
          continue;
        }
        // #1168 / #1509 — see surfaceAttentionStatus: a pending question or an
        // open dialog is attention whether or not the pane has been looked at.
        const st = surfaceAttentionStatus(state, s.ptyId);
        // On a tie the active surface wins: equal urgency gives no reason to
        // point the row (detail, Message, Jump) at a background tab.
        if (st && (
          attention === undefined
          || STATUS_RANK[st] < STATUS_RANK[attention]
          || (STATUS_RANK[st] === STATUS_RANK[attention] && s.ptyId === ptyId)
        )) {
          attention = st;
          attentionPty = s.ptyId;
        }
      }
      // Resolution order (most → least authoritative):
      //   1. a retained ATTENTION status on any surface (waiting/complete/…)
      //   2. the active pane's workspace-level status, when it's a live non-idle
      //      state (e.g. detector/byte 'running')
      //   3. hook-driven 'running' — a PostToolUse fired within the TTL, so the
      //      agent is working even if the terminal is quiet (fixes "thinking
      //      mid-turn read as idle"; also lights BACKGROUND running panes, which
      //      never reached workspace metadata). Uses the in-state clock so it
      //      decays on its own. Absent inputs → skipped (legacy behavior).
      //   4. idle.
      // #850: only inherit workspace-level agent metadata when the active
      // pane's PTY has been independently confirmed as an agent (surfaceAgent
      // identity exists). Without this guard a non-agent active pane (btop,
      // vim, a plain shell) inherits the name and status of the workspace's
      // real agent, producing a false "Claude Code · Needs you" card.
      const paneAgentName = ptyId ? state.surfaceAgent?.[ptyId]?.name : undefined;
      const paneIsAgent = !!paneAgentName;
      // Only inherit workspace-level status when this pane IS the agent that
      // set that status — prevents multi-agent workspaces from cross-polluting
      // (#837: one pane's 'running' bleeding into another agent's card).
      const metaMatchesPane = paneIsAgent && wsMeta?.agentName === paneAgentName;
      // #837's 'running' veto stays in force, and the name match above does NOT
      // replace it. `agentStatus` is ONE slot per workspace, so a name match
      // cannot prove the value came from THIS pane whenever two panes run the
      // same agent — an orchestrator and its worker are both "Claude Code",
      // which is the normal shape here, not an exotic one. The worker's
      // 'running' would land in the shared slot and get painted onto the active
      // pane, which is exactly the misattribution #837 fixed. Tier 3's per-pty
      // clock is what carries running, so vetoing it here costs no coverage.
      // `error` is still inherited here, but no longer as its ONLY carrier:
      // it is an ATTENTION status now, so the per-pty attention scan above
      // reaches it on background panes too.
      // #1509 — 'awaiting_input' is vetoed for the same reason as 'running':
      // the per-pty scan above carries it on the pane that raised it, so the
      // shared slot could only add it to a same-named sibling as well.
      // 'complete' is vetoed too: its per-pty carrier is cleared when the user
      // focuses the pane, but this slot keeps it until the next turn, so
      // inheriting it pinned a seen pane in Finished.
      const metaStatus =
        isActivePane && metaMatchesPane
          && wsMeta?.agentStatus !== 'running' && wsMeta?.agentStatus !== 'awaiting_input'
          && wsMeta?.agentStatus !== 'complete'
          && !isQuietUsageLimitError(state.usageLimitWaiting, ptyId, wsMeta?.agentStatus)
          ? wsMeta?.agentStatus
          : undefined;
      const activityAt = ptyId ? state.surfaceActivityAt?.[ptyId] : undefined;
      // The hook's TURN LATCH — set by a `UserPromptSubmit` broadcast, cleared
      // by whatever ends the turn. It does NOT ride the TTL, and that is the
      // whole point: on a hook-governed pane the byte heuristic no longer
      // broadcasts 'running' at all, so a quiet turn (a long bash, a web
      // search, silent reasoning) crossed the 120 s window and went idle
      // MID-TURN with nothing able to bring it back. A latch says "the agent
      // says it is working"; only a turn end takes that back.
      const turnOpenAt = ptyId ? state.surfaceTurnOpenAt?.[ptyId] : undefined;
      const turnOpen = turnOpenAt !== undefined && turnOpenAt > 0;
      const hookRunning = state.hookRunningByPtyId
        ? (!!ptyId && state.hookRunningByPtyId[ptyId] === true)
        : isHookRunning({
          activityAt,
          turnOpenAt,
          agentClockMs: state.agentClockMs,
          turnEndAt: ptyId ? state.surfaceTurnEndAt?.[ptyId] : undefined,
        }) || (!!ptyId && isTeammateRunning({
          teammatesAt: state.surfaceTeammatesAt?.[ptyId],
          turnEndAt: state.surfaceTurnEndAt?.[ptyId],
          agentClockMs: state.agentClockMs,
          lifecycle: state.surfaceAgent?.[ptyId]?.status,
        }));
      // #1168 — a stashed pane whose every terminal surface has lost its pty is
      // a session the daemon has confirmed gone. The roster reports that as
      // `error` / needs-you and offers recovery; this pass had no liveness
      // handling at all, so the workspace's only entry being a dead stash left
      // the dot neutral grey — "nothing here" for the one state that most wants
      // the user. It cannot contradict the attention scan above, which is why it
      // can sit in front of it: `stashedPaneLiveness` weighs only TERMINAL
      // surfaces, but the only other type a pane may hold and still be stashable
      // is `browser` (STASHABLE_SURFACE_TYPES), and a browser surface is created
      // with `ptyId: ''` and never assigned one — `updateSurfacePtyId` is
      // reached only from the terminal spawn callback and from reconcile. So
      // `exited` really does mean no surface in this leaf holds a ptyId, and
      // every attention source is keyed by one.
      const stashedExited = stashed && stashedPaneLiveness(leaf) === 'exited';
      const status: AgentStatus = stashedExited
        ? 'error'
        : quietProviderWaitStatus(state.providerWaiting, ptyId, attention
          ?? (metaStatus && metaStatus !== 'idle' ? metaStatus : undefined)
          ?? (hookRunning ? 'running' : undefined)
          ?? 'idle');
      // ── The 'running' claim's expiry date (display only) ──────────────────
      // Only an OPEN LATCH can get here, and that is the point: a latched
      // 'running' never decays, so a crashed or wedged agent would otherwise
      // keep a confident amber dot forever. Past UNVERIFIABLE_AFTER_MS the
      // renderer says what it actually knows — "no update for 30m+" — without
      // inventing a status. An UNGOVERNED running pane cannot reach this at
      // all: its status comes from the 120 s activity TTL, so it has already
      // gone idle long before 30 minutes of silence.
      // The clock runs from the LATER of the two stamps: a turn that opened
      // quietly and then ran a tool has been heard from at the tool, and a
      // turn opened after an older tool call has been heard from at the prompt.
      // `!== false` on both liveness maps: a shell back at its prompt or an
      // agent process observed dead is IDLE, and the status derivation above
      // owns that case; `undefined` (no shell integration / never attributed)
      // must not veto, or the ring would never appear where it matters most.
      const lastHeardAt = Math.max(activityAt ?? 0, turnOpenAt ?? 0);
      const staleForMs =
        status === 'running' && turnOpen && state.agentClockMs !== undefined
          ? state.agentClockMs - lastHeardAt
          : 0;
      const unverifiable =
        staleForMs > UNVERIFIABLE_AFTER_MS &&
        (ptyId ? state.commandRunningByPtyId?.[ptyId] : undefined) !== false &&
        (ptyId ? state.agentAliveByPtyId?.[ptyId] : undefined) !== false;
      result.push({
        workspaceId: ws.id,
        workspaceName: ws.name,
        paneId: leaf.id,
        surfaceId: surf?.id ?? '',
        // The synthetic remote key, so a remote row has a stable non-empty
        // identity for consumers that key on ptyId. It is never a local ptyId,
        // so the PTY-keyed reads below still all miss — which is correct: the
        // host snapshot has no hooks, no activity line, no supervision.
        ptyId: remoteAgent ? remoteAgentKey(surf?.remoteHostId ?? '', surf?.remoteSessionId ?? '') : ptyId,
        // The host poll IS the whole signal for a remote agent: no latch and no
        // workspace-metadata inheritance apply to it, only the rollup over this
        // leaf's own remote tabs.
        agentStatus: remoteAgent ? (remoteAttention ?? remoteAgent.status) : status,
        agentName: remoteAgent
          ? remoteAgent.agentName
          : isActivePane && metaMatchesPane ? wsMeta?.agentName : undefined,
        paneLabel: state.paneLabel?.[leaf.id],
        cwd: surf?.cwd,
        title: surf?.title ?? '',
        surfaceType: surf?.surfaceType ?? 'terminal',
        isActivePane,
        // Per-ptyId activity line for the active surface (keyed like the card
        // itself). Undefined when the agent emits no PostToolUse hook — the
        // card then shows the raw tail. Empty ptyId never has an entry.
        activity: ptyId ? state.surfaceActivity[ptyId] : undefined,
        // X8 supervision mirror for the active surface's PTY (same key as the
        // pane badge). Only supervised panes have an entry; unsupervised →
        // undefined. An unspawned surface (empty ptyId) never carries one.
        supervision: ptyId ? state.supervisionByPtyId?.[ptyId] : undefined,
        ...(ptyId && state.usageLimitWaiting?.[ptyId] ? { usageLimitWaiting: true as const } : {}),
        ...(ptyId && state.providerWaiting?.[ptyId] ? { providerWaiting: true as const } : {}),
        unverifiable,
        ...(unverifiable ? { staleForMs } : {}),
        ...(stashed ? { stashed: true } : {}),
        ...(remoteAgent
          ? { remote: { hostId: surf?.remoteHostId ?? '', hostLabel: remoteAgent.hostLabel } }
          : {}),
        ...(surf?.surfaceType === 'remote-terminal' && surf.remoteHostId ? { remoteHostId: surf.remoteHostId } : {}),
        ...(!remoteAgent && !stashedExited && attentionPty && attentionPty !== ptyId
          ? { attentionPtyId: attentionPty }
          : {}),
      });
    }
  }
  return result;
}

/** Situational sort mode for the cockpit grid (uiSlice.fleetSortMode). */
export type FleetSortMode = 'attention' | 'workspace';

// Sort order for the cockpit grid — two situational modes:
//   - 'attention' (default): the agents that want the user float to the top
//     (awaiting_input first — the unattended-loop money state, via STATUS_RANK
//     above), idle terminals sink. WITHIN a status tier, panes keep the
//     selector's emission order, which is `state.workspaces` (sidebar) order
//     then leaf order.
//   - 'workspace': mirror the sidebar exactly — pure workspace+leaf order,
//     status ignored. For users who navigate the fleet spatially.
//
// Both break ties by the original index (selector order == sidebar order), NOT
// by workspaceName/title: the old alphabetical localeCompare reordered the grid
// away from the sidebar, which read as "the fleet is in the wrong order". The
// index tie-break is explicit (no reliance on Array.sort stability).
export function sortFleetPanes(
  panes: FleetPane[],
  mode: FleetSortMode = 'attention',
): FleetPane[] {
  return panes
    .map((pane, index) => ({ pane, index }))
    .sort((a, b) => {
      if (mode === 'attention') {
        const r = STATUS_RANK[a.pane.agentStatus] - STATUS_RANK[b.pane.agentStatus];
        if (r !== 0) return r;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.pane);
}

// ─── NB3 trust surface — completion-evidence badge source ────────────────────
//
// The Fleet cockpit's promise is "trust an agent to run unattended". Completion
// evidence (§6.M) is the durable proof an agent left when it finished a
// delegated A2A task; surfacing it on the card is what makes that trust
// legible. First find the most recently updated task addressed to the pane,
// then show its evidence only if it completed. Filtering for success first
// would let an older success mask newer working, failed or canceled work.
// A completion without evidence is returned too, so it can say so explicitly.
//
// It returns the STORE's own Task reference (never a fresh object) so a
// card-local `useStore` subscription stays reference-stable across unrelated
// store writes: Object.is holds when the winning task is unchanged, so the
// memoized FleetCard does not re-render on every a2a mutation — only when THIS
// pane's latest evidence task actually changes. The card derives the display
// counts from the returned task (see FleetCardEvidenceBadge).
//
// Addressing mirrors the selector's active-pane fidelity rule for `agentName`:
// a pane-pinned task (to.paneId) matches only that exact pane; a workspace-only
// task matches the workspace's ACTIVE pane, so a ws-level completion is not
// duplicated across background sibling panes.
export function selectLatestCompletionEvidenceTask(
  a2aTasks: Record<string, Task>,
  workspaceId: string,
  paneId: string,
  isActivePane: boolean,
): Task | undefined {
  let best: Task | undefined;
  for (const task of Object.values(a2aTasks)) {
    const to = task.metadata.to;
    if (to.workspaceId !== workspaceId) continue;
    // Pane precision: a pinned receiver pane must BE this card; an unpinned
    // (ws-only) task lands on the active pane only.
    if (to.paneId ? to.paneId !== paneId : !isActivePane) continue;
    // Status timestamps are canonical ISO-8601 UTC strings. If updates share
    // a timestamp, an unfinished/failed task wins over a success: the order
    // is ambiguous, so it must not produce a reassuring badge.
    if (!best || task.status.timestamp > best.status.timestamp
      || (task.status.timestamp === best.status.timestamp && task.status.state !== 'completed')) best = task;
  }
  return best?.status.state === 'completed' ? best : undefined;
}

// Panes that need you, by the shared class (fleetAttentionClass): a dialog is
// open or the turn ended on a question (both read awaiting_input here), or
// supervision stopped. A turn that ended with no question is not one.
export function countNeedsAttention(panes: FleetPane[]): number {
  return panes.filter((p) => fleetAttentionClass(p) === 'needsYou').length;
}

// ─── Per-workspace status roll-up — the sidebar dot's source ─────────────────
//
// The sidebar workspace dot must reflect the WHOLE workspace, not just its
// active pane. Reading `ws.metadata.agentStatus` directly (the old path) only
// ever saw the active pane and never self-healed, so an agent awaiting input in
// a background split, or a completed turn the user hasn't visited, left the dot
// wrong. This rolls the same per-surface attention scan `selectFleetPanes`
// already does (used by the deck Fleet roster + titlebar vitals) down to a
// single most-urgent status per workspace, via the shared STATUS_RANK.
//
// Returns 'idle' for a workspace with no panes or all-idle panes, so the caller
// renders the neutral dot exactly as before for quiet workspaces.
export function selectWorkspaceAgentStatus(
  state: FleetSelectorState,
  workspaceId: string,
): AgentStatus {
  return workspaceRollups(state).status[workspaceId] ?? 'idle';
}

/**
 * All-workspaces variant — one `selectFleetPanes` pass rolled up to a
 * `{ workspaceId → most-urgent status }` map. For loop renderers (MiniSidebar)
 * that would otherwise call the single-workspace version O(N) times, each a
 * fresh full scan. Workspaces with no non-idle pane are omitted; the caller
 * defaults a missing entry to 'idle'.
 */
export function selectAllWorkspaceAgentStatus(
  state: FleetSelectorState,
): Record<string, AgentStatus> {
  return workspaceRollups(state).status;
}

// ─── Unverifiable roll-ups — the hollow-ring rendition's source ──────────────
//
// All of these report WHOLE MINUTES of silence, not milliseconds: the label is
// minute-granular and capped ("30m+"), and a ms value would change on every
// clock tick, defeating the shallow-compare subscriptions these feed and re-
// rendering the sidebar for a number nobody can see move. 0 = not unverifiable,
// so callers read the value as both the flag and the label.

/**
 * Minutes of silence for a workspace whose whole story is "running, but nobody
 * has heard anything". Returns 0 unless the workspace's roll-up status IS
 * 'running' (so any attention state — needs-you, error, a finished turn —
 * outranks the ring exactly as it outranks the running dot) AND every running
 * pane in it is unverifiable AND no other pane in it was heard from within
 * UNVERIFIABLE_AFTER_MS. One live pane working alongside a wedged one means the
 * workspace really is being worked on; claiming "no update for 30m+" over it
 * would be false. That holds between that pane's turns too: its turn end or
 * last activity counts as live, so the row does not swap between the running
 * dot and the ring at every turn end. The reported number is the FRESHEST stale pane's, the
 * only figure true of the workspace as a whole.
 */
export function selectWorkspaceUnverifiableMinutes(
  state: FleetSelectorState,
  workspaceId: string,
): number {
  return workspaceRollups(state).unverifiableByWorkspace[workspaceId] ?? 0;
}

/**
 * All-workspaces variant of the above — for loop renderers (MiniSidebar), which
 * would otherwise re-scan per row. Workspaces that are not unverifiable are
 * omitted; the caller defaults to 0.
 */
export function selectAllWorkspaceUnverifiableMinutes(
  state: FleetSelectorState,
): Record<string, number> {
  return workspaceRollups(state).unverifiableByWorkspace;
}

/**
 * Per-PTY variant for the surfaces that draw one dot PER PANE (the sidebar
 * agent roster, the deck Fleet roster) rather than one per workspace. Keyed by
 * ptyId because that is the id those rows carry. Verifiable panes are omitted.
 */
export function selectUnverifiablePaneMinutes(
  state: FleetSelectorState,
): Record<string, number> {
  return workspaceRollups(state).unverifiableByPty;
}

interface WorkspaceRollups {
  /** workspaceId → most-urgent pane status. Idle workspaces omitted. */
  status: Record<string, AgentStatus>;
  /** workspaceId → whole minutes of unreported silence. Verifiable ones omitted. */
  unverifiableByWorkspace: Record<string, number>;
  /** ptyId → whole minutes of unreported silence. Verifiable panes omitted. */
  unverifiableByPty: Record<string, number>;
}

/**
 * Every workspace-level roll-up in ONE `selectFleetPanes` pass, memoized on the
 * state object's identity.
 *
 * Each of the five exported roll-ups is a zustand subscription, and the sidebar
 * mounts two of them PER WORKSPACE ROW plus one per roster. Computed
 * independently that was a full fleet scan per row per store update — and the
 * decay clock makes a store update every 2 s. Zustand hands every subscriber
 * the same state object within one update, and immer replaces that object on
 * every `set`, so a WeakMap keyed on it collapses the whole fan-out to a single
 * pass and invalidates exactly when the store changes.
 */
const rollupCache = new WeakMap<FleetSelectorState, WorkspaceRollups>();

/** Whether the pane at `ptyId` ended a turn or reported activity within
 *  UNVERIFIABLE_AFTER_MS of the agent clock. */
function heardWithinUnverifiableWindow(state: FleetSelectorState, ptyId: string): boolean {
  if (!ptyId || state.agentClockMs === undefined) return false;
  const heardAt = Math.max(state.surfaceActivityAt?.[ptyId] ?? 0, state.surfaceTurnEndAt?.[ptyId] ?? 0);
  return heardAt > 0 && state.agentClockMs - heardAt <= UNVERIFIABLE_AFTER_MS;
}

function workspaceRollups(state: FleetSelectorState): WorkspaceRollups {
  const cached = rollupCache.get(state);
  if (cached) return cached;
  const status: Record<string, AgentStatus> = {};
  const unverifiableByWorkspace: Record<string, number> = {};
  const unverifiableByPty: Record<string, number> = {};
  const quietest: Record<string, number> = {};
  /** Workspaces with a pane that is running and heard from, or was heard from
   *  within UNVERIFIABLE_AFTER_MS (a turn end, an activity stamp). */
  const live = new Set<string>();
  for (const pane of selectFleetPanes(state)) {
    // A stopped turn without a question is idle in the sidebar. Normalize
    // before ranking so it cannot hide a sibling's running indicator.
    // Pending questions and open dialogs already resolve to awaiting_input.
    const paneStatus = pane.agentStatus === 'waiting' ? 'idle' : pane.agentStatus;
    const cur = status[pane.workspaceId] ?? 'idle';
    if (STATUS_RANK[paneStatus] < STATUS_RANK[cur]) status[pane.workspaceId] = paneStatus;
    if (pane.agentStatus !== 'running') {
      if (heardWithinUnverifiableWindow(state, pane.ptyId)) live.add(pane.workspaceId);
      continue;
    }
    if (!pane.unverifiable) { live.add(pane.workspaceId); continue; }
    const mins = Math.floor((pane.staleForMs ?? 0) / 60_000);
    if (pane.ptyId) unverifiableByPty[pane.ptyId] = mins;
    const prev = quietest[pane.workspaceId];
    if (prev === undefined || mins < prev) quietest[pane.workspaceId] = mins;
  }
  for (const workspaceId in quietest) {
    if (status[workspaceId] !== 'running' || live.has(workspaceId)) continue;
    unverifiableByWorkspace[workspaceId] = quietest[workspaceId];
  }
  const out = { status, unverifiableByWorkspace, unverifiableByPty };
  rollupCache.set(state, out);
  return out;
}

/** The agent's last reported message for a pty, trimmed; undefined when the
 *  pty has no message. */
export function selectSurfaceLastMessage(
  state: Pick<FleetSelectorState, 'surfaceLastMessage'>,
  ptyId: string,
): string | undefined {
  if (!ptyId) return undefined;
  return state.surfaceLastMessage?.[ptyId]?.trim() || undefined;
}

// ─── Fleet attention board — needs you / running / idle ──────────────────────
//
// The single source for which section a Fleet row lands in and which one-line
// detail it shows. Pure over the fleet rows plus a small context so a non-UI
// consumer (an MCP tool) can reuse the exact same triage.

export type FleetSection = 'needsYou' | 'finished' | 'running' | 'idle';

/** Fallback detail keys — the renderer translates them. */
export type FleetDetailKey =
  | 'fleet.needsYourInput'
  | 'fleet.detail.shellSecret'
  | 'fleet.detail.error'
  | 'fleet.detail.unconfirmed'
  | 'fleet.detail.supervisionStopped'
  | 'fleet.detail.complete'
  | 'fleet.detail.running'
  | 'fleet.detail.idle';

export interface FleetRow {
  pane: FleetPane;
  section: FleetSection;
  /** Reported text for the row (question, last message, tool activity). */
  detail?: string;
  /** Where `detail` came from; undefined when the row shows `detailKey`. */
  detailSource?: 'question' | 'lastMessage' | 'activity';
  /** Translation key shown when there is no reported text. */
  detailKey: FleetDetailKey;
  /** Milliseconds since the pane's last activity/output/turn stamp; undefined
   *  when none of them exists (no elapsed time shown, sorted last). */
  idleForMs?: number;
}

export interface FleetGroups {
  needsYou: FleetRow[];
  /** Turns that ended and have not been looked at — a look, not a decision. */
  finished: FleetRow[];
  running: FleetRow[];
  idle: FleetRow[];
}

export type FleetGroupContext = Pick<
  FleetSelectorState,
  'surfacePendingQuestion' | 'surfaceShellPrompt' | 'surfaceLastMessage' | 'surfaceActivityAt' | 'surfaceTurnOpenAt'
> & {
  /** Read-time clock for elapsed time. Absent → no elapsed time on any row. */
  now?: number;
  /** ptyId → last terminal output stamp (paneSlice.surfaceOutputAt). */
  surfaceOutputAt?: Record<string, number>;
  /** 'attention' ranks by status then recency; 'workspace' keeps input order. */
  sortMode?: FleetSortMode;
};

/** Elapsed ms since the newest of the pane's activity / output / turn stamps;
 *  undefined when none exists (never NaN). */
export function fleetIdleForMs(ptyId: string, ctx: FleetGroupContext): number | undefined {
  if (!ptyId || ctx.now === undefined) return undefined;
  let newest: number | undefined;
  for (const stamp of [ctx.surfaceActivityAt?.[ptyId], ctx.surfaceOutputAt?.[ptyId], ctx.surfaceTurnOpenAt?.[ptyId]]) {
    if (typeof stamp === 'number' && Number.isFinite(stamp) && (newest === undefined || stamp > newest)) newest = stamp;
  }
  return newest === undefined ? undefined : Math.max(0, ctx.now - newest);
}

/**
 * #1481 glance board — the one attention classification both surfaces use.
 * Fleet folds it into its sections (sectionOfAttentionClass); the sidebar
 * sorts workspaces by it. Order of urgency: needs you → error (a failed turn,
 * its own tier so an old error never sinks below a fresh finish) → finished
 * (a turn that ended and has not been looked at: `complete` is retained until
 * the pane is focused) → running → unconfirmed (running, but silent past the
 * hook window) → idle.
 */
export type FleetAttentionClass = 'needsYou' | 'error' | 'finished' | 'running' | 'unconfirmed' | 'idle';

export const ATTENTION_CLASS_RANK: Record<FleetAttentionClass, number> = {
  needsYou: 0,
  error: 1,
  finished: 2,
  running: 3,
  unconfirmed: 4,
  idle: 5,
};

export function fleetAttentionClass(
  pane: Pick<FleetPane, 'agentStatus' | 'unverifiable' | 'supervision'>,
  question?: string,
): FleetAttentionClass {
  if (pane.supervision?.status === 'stopped') return 'needsYou';
  if (pane.unverifiable) return 'unconfirmed';
  switch (pane.agentStatus) {
    case 'awaiting_input':
      return 'needsYou';
    case 'error':
      return 'error';
    case 'waiting':
      return question ? 'needsYou' : 'idle';
    case 'complete':
      return 'finished';
    case 'running':
      return 'running';
    default:
      return 'idle';
  }
}

/** Fleet's section for a class. Needs you holds what waits on a person
 *  (input, errors, stopped supervision, unconfirmed); a finished turn is a
 *  look, not a decision, so it has its own section. Errors are their own
 *  class for the sidebar's order and word, and still a Needs you row here. */
export function sectionOfAttentionClass(cls: FleetAttentionClass): FleetSection {
  if (cls === 'running') return 'running';
  if (cls === 'idle') return 'idle';
  if (cls === 'finished') return 'finished';
  return 'needsYou';
}

/** Newest activity / output / turn stamp for a pty, or 0. */
export function newestPaneStamp(
  ptyId: string,
  ctx: Pick<FleetGroupContext, 'surfaceActivityAt' | 'surfaceOutputAt' | 'surfaceTurnOpenAt'>,
): number {
  if (!ptyId) return 0;
  let newest = 0;
  for (const stamp of [ctx.surfaceActivityAt?.[ptyId], ctx.surfaceOutputAt?.[ptyId], ctx.surfaceTurnOpenAt?.[ptyId]]) {
    if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > newest) newest = stamp;
  }
  return newest;
}

/**
 * Agent rows only — the filter the titlebar vitals and Fleet apply, widened
 * for the glance board: a pane whose ACTIVE tab is a browser but whose
 * terminal tab behind it carries an attention status (attentionPtyId) is an
 * agent pane too, or a background agent waiting on you would drop out.
 */
export function isFleetAgentPane(p: Pick<FleetPane, 'remote' | 'ptyId' | 'surfaceType' | 'attentionPtyId'>): boolean {
  if (p.remote) return true;
  if (p.attentionPtyId) return true;
  return p.ptyId !== '' && p.surfaceType === 'terminal';
}

/**
 * #1481 glance board — workspace id → sort score for the Attention order:
 * the most urgent class among its agent panes, then (within the class) the
 * newest stamp of those panes, floored to the minute so the subscription does
 * not change on every byte. Lower score sorts first. Workspaces with no agent
 * pane score as idle with no stamp.
 */
const attentionCache = new WeakMap<object, { scores: Record<string, number>; classes: Record<string, FleetAttentionClass> }>();

export function selectWorkspaceAttentionScores(
  state: FleetSelectorState & { surfaceOutputAt?: Record<string, number> },
): Record<string, number> {
  return workspaceAttention(state).scores;
}

/** workspace id → its most urgent attention class (idle when it has no agent). */
export function selectWorkspaceAttentionClasses(
  state: FleetSelectorState & { surfaceOutputAt?: Record<string, number> },
): Record<string, FleetAttentionClass> {
  return workspaceAttention(state).classes;
}

// One pass per store state, shared by every row and the order (the sidebar
// reads it from many subscribers on the same write).
function workspaceAttention(
  state: FleetSelectorState & { surfaceOutputAt?: Record<string, number> },
): { scores: Record<string, number>; classes: Record<string, FleetAttentionClass> } {
  const cached = attentionCache.get(state);
  if (cached) return cached;
  const best: Record<string, { rank: number; at: number; cls: FleetAttentionClass }> = {};
  for (const pane of selectFleetPanes(state)) {
    if (!isFleetAgentPane(pane)) continue;
    const target = fleetTargetPtyId(pane);
    const question = target ? state.surfacePendingQuestion?.[target]?.trim() || undefined : undefined;
    const cls = fleetAttentionClass(pane, question);
    const rank = ATTENTION_CLASS_RANK[cls];
    const at = Math.floor(newestPaneStamp(target, state) / 60_000);
    const cur = best[pane.workspaceId];
    if (!cur || rank < cur.rank || (rank === cur.rank && at > cur.at)) best[pane.workspaceId] = { rank, at, cls };
  }
  const scores: Record<string, number> = {};
  const classes: Record<string, FleetAttentionClass> = {};
  for (const ws of state.workspaces) {
    scores[ws.id] = attentionScore(best[ws.id]?.rank ?? ATTENTION_CLASS_RANK.idle, best[ws.id]?.at ?? 0);
    classes[ws.id] = best[ws.id]?.cls ?? 'idle';
  }
  const out = { scores, classes };
  attentionCache.set(state, out);
  return out;
}

/** rank first, then newer minute first — one comparable number. */
export function attentionScore(rank: number, atMinute: number): number {
  return rank * 1e9 + (1e9 - 1 - Math.max(0, Math.min(atMinute, 1e9 - 1)));
}

/**
 * An attached remote workspace's Attention score, on the same scale as
 * selectWorkspaceAttentionScores: the most urgent class among its agent panes.
 * Only panes that name an agent count (resolveRemoteAgent's rule), and there
 * is no pending question from the host, so plain `waiting` is idle — as it is
 * for a local remote-terminal tab. A stale (or refused) mirror scores as idle:
 * its statuses are frozen at the last successful poll. The host sends no
 * stamps, so a remote row sorts after local rows of the same class.
 */
export function remoteWorkspaceAttentionClass(
  rw: Pick<AttachedRemoteWorkspace, 'panes' | 'stale' | 'authRejected' | 'insecureTransport'>,
): FleetAttentionClass {
  let best: FleetAttentionClass = 'idle';
  if (!rw.stale && !rw.authRejected && !rw.insecureTransport) {
    for (const p of rw.panes) {
      if (!p.agentName) continue;
      const c = fleetAttentionClass({ agentStatus: p.agentStatus ?? 'idle', unverifiable: false });
      if (ATTENTION_CLASS_RANK[c] < ATTENTION_CLASS_RANK[best]) best = c;
    }
  }
  return best;
}

/** The class above as a score, so the row sorts by what it shows. */
export function remoteWorkspaceAttentionScore(
  rw: Pick<AttachedRemoteWorkspace, 'panes' | 'stale' | 'authRejected' | 'insecureTransport'>,
): number {
  return attentionScore(ATTENTION_CLASS_RANK[remoteWorkspaceAttentionClass(rw)], 0);
}

/** One row's section and detail — `groupFleetPanes` without the grouping. */
export function fleetRow(pane: FleetPane, ctx: FleetGroupContext = {}): FleetRow {
  const target = fleetTargetPtyId(pane);
  const question = target ? ctx.surfacePendingQuestion?.[target]?.trim() || undefined : undefined;
  const lastMessage = selectSurfaceLastMessage(ctx, target);
  // Agent-authored; flattened at display time so bidi / zero-width characters
  // cannot reorder how a tool path reads.
  const activity = pane.surfaceType === 'terminal' ? flattenAgentText(pane.activity ?? '') || undefined : undefined;
  const idleForMs = fleetIdleForMs(target, ctx);
  const base = { pane, idleForMs };
  // #1481 glance board — the section comes from the shared class, so the
  // sidebar (which sorts by class) and Fleet (which groups by section) cannot
  // read one pane two ways.
  const section = sectionOfAttentionClass(fleetAttentionClass(pane, question));
  if (pane.supervision?.status === 'stopped') {
    return { ...base, section, detailKey: 'fleet.detail.supervisionStopped' };
  }
  if (pane.unverifiable) {
    return { ...base, section, detailKey: 'fleet.detail.unconfirmed' };
  }
  switch (pane.agentStatus) {
    case 'awaiting_input': {
      if (question) return { ...base, section, detail: question, detailSource: 'question', detailKey: 'fleet.needsYourInput' };
      // A shell's stdin prompt: its row, or for a password only that it needs
      // someone at the computer (the row itself never reaches the renderer).
      const shell = target ? ctx.surfaceShellPrompt?.[target] : undefined;
      if (shell?.shape === 'secret') return { ...base, section, detailKey: 'fleet.detail.shellSecret' };
      const shellQuestion = shell ? flattenAgentText(shell.question ?? '') || undefined : undefined;
      return shellQuestion
        ? { ...base, section, detail: shellQuestion, detailSource: 'question', detailKey: 'fleet.needsYourInput' }
        : { ...base, section, detailKey: 'fleet.needsYourInput' };
    }
    case 'waiting':
      return question
        ? { ...base, section, detail: question, detailSource: 'question', detailKey: 'fleet.needsYourInput' }
        : lastMessage
          ? { ...base, section, detail: lastMessage, detailSource: 'lastMessage', detailKey: 'fleet.detail.idle' }
          : { ...base, section, detailKey: 'fleet.detail.idle' };
    case 'error':
      return { ...base, section, detailKey: 'fleet.detail.error' };
    case 'complete':
      return lastMessage
        ? { ...base, section, detail: lastMessage, detailSource: 'lastMessage', detailKey: 'fleet.detail.complete' }
        : { ...base, section, detailKey: 'fleet.detail.complete' };
    case 'running':
      return activity
        ? { ...base, section, detail: activity, detailSource: 'activity', detailKey: 'fleet.detail.running' }
        : { ...base, section, detailKey: 'fleet.detail.running' };
    default:
      return lastMessage
        ? { ...base, section, detail: lastMessage, detailSource: 'lastMessage', detailKey: 'fleet.detail.idle' }
        : { ...base, section, detailKey: 'fleet.detail.idle' };
  }
}

/** Order inside Needs you: decisions first (a request for input), then an
 *  error, then a stopped supervisor, then an unconfirmed turn. */
function needsYouRank(row: FleetRow): number {
  if (row.pane.supervision?.status === 'stopped') return 2;
  if (row.pane.unverifiable) return 3;
  switch (row.pane.agentStatus) {
    case 'awaiting_input':
    case 'waiting':
      return 0;
    case 'error':
      return 1;
    default:
      return 4;
  }
}

/**
 * Group fleet rows into the four attention-board sections. Within a section
 * ('attention' mode): Needs you ranks by severity (needsYouRank), the other
 * sections by STATUS_RANK; then the most recent activity first, rows with no
 * timestamps last, then input order. 'workspace' mode keeps the input
 * (sidebar) order inside each section.
 */
export function groupFleetPanes(panes: FleetPane[], ctx: FleetGroupContext = {}): FleetGroups {
  const groups: FleetGroups = { needsYou: [], finished: [], running: [], idle: [] };
  const order = new Map<FleetRow, number>();
  panes.forEach((pane, index) => {
    const row = fleetRow(pane, ctx);
    order.set(row, index);
    groups[row.section].push(row);
  });
  if (ctx.sortMode !== 'workspace') {
    const compare = (a: FleetRow, b: FleetRow): number => {
      const r = a.section === 'needsYou'
        ? needsYouRank(a) - needsYouRank(b)
        : STATUS_RANK[a.pane.agentStatus] - STATUS_RANK[b.pane.agentStatus];
      if (r !== 0) return r;
      const ai = a.idleForMs;
      const bi = b.idleForMs;
      if (ai !== undefined && bi !== undefined && ai !== bi) return ai - bi;
      if (ai === undefined && bi !== undefined) return 1;
      if (ai !== undefined && bi === undefined) return -1;
      return (order.get(a) ?? 0) - (order.get(b) ?? 0);
    };
    groups.needsYou.sort(compare);
    groups.finished.sort(compare);
    groups.running.sort(compare);
    groups.idle.sort(compare);
  }
  return groups;
}

/** What a PC the rail cannot reach last had on the list. */
export interface FleetAwayCounts {
  panes: number;
  /** Of those, the ones in Needs you. */
  neededYou: number;
}

/** The host a row runs on, or undefined for this computer. A remote-terminal
 *  row whose agent did not resolve still runs on its host. */
function rowHostId(pane: FleetPane): string | undefined {
  return pane.remote?.hostId || pane.remoteHostId || undefined;
}

/**
 * The device a row runs on: LOCAL_PC_ID with label '' for this computer (the
 * UI names it), else the host's id and name. A host the rail knows carries the
 * rail's name, then the row's snapshot, then the attachment's, then its id.
 * The grouping and a Needs you row's device name both read this, so a row is
 * always named after the group it would sit in.
 */
export function fleetRowDevice(
  pane: FleetPane,
  opts: {
    hosts?: readonly Pick<FleetDeviceHost, 'id' | 'label'>[];
    remoteWorkspaces?: readonly Pick<AttachedRemoteWorkspace, 'hostId' | 'hostLabel'>[];
  } = {},
): { id: string; label: string } {
  const hostId = rowHostId(pane);
  if (!hostId) return { id: LOCAL_PC_ID, label: '' };
  const label = opts.hosts?.find((h) => h.id === hostId)?.label
    ?? pane.remote?.hostLabel
    ?? opts.remoteWorkspaces?.find((r) => r.hostId === hostId)?.hostLabel
    ?? hostId;
  return { id: hostId, label };
}

/**
 * What each PC the rail calls down last had here, for its device head's note:
 * every remote pane on it (agent or plain shell), and how many of them were
 * agents asking for you by their last snapshot. Those rows never reach the board (selectFleetPanes drops a down
 * host's rows), so this counts them from the same inputs, on the same tick
 * the drop notice fires (selectDownHostIds). Empty while no host is down.
 */
export function selectDownHostAway(
  state: Pick<FleetSelectorState, 'workspaces' | 'surfaceAgent' | 'remoteWorkspaces' | 'downHostIds' | 'outdatedRemoteKeys'
    | 'pcRailHostStatus' | 'pcRailFeeds'>,
): Record<string, FleetAwayCounts> {
  const away: Record<string, FleetAwayCounts> = {};
  const down = fleetDownHostIds(state);
  if (!down || down.size === 0) return away;
  // A snapshot the rail has outdated resolves no agent, as on the board.
  // `down` stays out: a down host's last snapshot is what this counts.
  const outdated = fleetOutdatedRemoteKeys(state);
  for (const ws of state.workspaces) {
    const visibleIds = new Set(getLeafPanes(ws.rootPane).map((l) => l.id));
    for (const leaf of getWorkspaceLeafPanes(ws)) {
      // The row's own tab decides its host, as in selectFleetPanes: a pane
      // whose row is a local tab stays on the board, so it is not counted here.
      const surf = fleetRowSurface(leaf, !visibleIds.has(leaf.id), state.surfaceAgent ?? {});
      if (surf?.surfaceType !== 'remote-terminal' || !surf.remoteHostId || !down.has(surf.remoteHostId)) continue;
      const hostId = surf.remoteHostId;
      let neededYou = false;
      for (const s of leaf.surfaces) {
        if (s.surfaceType !== 'remote-terminal' || s.remoteHostId !== hostId) continue;
        if (resolveRemoteAgent(state.remoteWorkspaces, s.remoteHostId, s.remoteSessionId, undefined, outdated)?.status === 'awaiting_input') {
          neededYou = true;
        }
      }
      const counts = (away[hostId] ??= { panes: 0, neededYou: 0 });
      counts.panes++;
      if (neededYou) counts.neededYou++;
    }
  }
  return away;
}

/** One device's part of the list grouped by device: everything but Needs you. */
export interface FleetDeviceGroup {
  /** LOCAL_PC_ID, or the remote host's id. */
  id: string;
  /** The host's label; '' for this computer (the UI names it). */
  label: string;
  /** The rail's word on the host. 'connected': the rail draws it online.
   *  'disconnected': the rail calls it down. It has no rows; `lastSeen` says
   *  what it had. 'needs-repair': the host refused this computer's
   *  credential; its rows go until it is paired again. 'insecure': paired over
   *  plain http, so this computer does not contact it. 'unknown': it has rows
   *  here but the rail has not said it reaches it (not on the rail, not
   *  answered yet, or one missed poll short of down), so the head claims
   *  nothing about reachability. */
  state: 'local' | 'connected' | 'unknown' | 'insecure' | 'disconnected' | 'needs-repair';
  /** Disconnected or needs-repair: when the host last answered, or null when not known. */
  lastSeenAt?: number | null;
  /** Disconnected only: the panes it last had here. */
  lastSeen?: FleetAwayCounts;
  running: FleetRow[];
  finished: FleetRow[];
  idle: FleetRow[];
}

export interface FleetDeviceGroups {
  /** Unchanged: one section across every device, so its count stays one count. */
  needsYou: FleetRow[];
  devices: FleetDeviceGroup[];
}

/** What the grouping reads of one paired PC from the rail, in the rail's order. */
export interface FleetDeviceHost {
  id: string;
  label: string;
  /** True once the rail calls it down (selectDownHostIds). */
  offline: boolean;
  /** It refused this computer's credential (the rail's needs-repair). */
  needsRepair: boolean;
  /** Paired over plain http, so the rail does not contact it (the rail's insecure). */
  insecure: boolean;
  /** The rail draws it online (isPcRailHostOnline). */
  online: boolean;
  /** When it last answered, or null when not known. */
  lastSeenAt: number | null;
}

/** A host's head state while it has rows here, from the rail alone. */
function railDeviceState(host: FleetDeviceHost | undefined): FleetDeviceGroup['state'] {
  if (!host) return 'unknown';
  if (host.offline) return 'disconnected';
  if (host.needsRepair) return 'needs-repair';
  if (host.insecure) return 'insecure';
  return host.online ? 'connected' : 'unknown';
}

/**
 * The list grouped by device, over the board's rows (a PC the rail calls down
 * has none there; `away` is selectDownHostAway). Needs you stays one section; every other row
 * goes under its device, in the order the status grouping gave it. This
 * computer comes first, then the hosts in the rail's order, then any other
 * host by label; a host the rail knows carries the rail's name. While
 * `includeDisconnected` is set, a PC the rail cannot reach keeps a row-less
 * head when it had rows (`away`) or every attachment from it is stale (on a
 * host the rail does not know, only when it went unanswered), and a
 * PC that needs pairing again keeps one while it has attachments here; a
 * device with no rows is otherwise not drawn.
 */
export function groupFleetByDevice(
  groups: FleetGroups,
  opts: {
    remoteWorkspaces?: readonly Pick<AttachedRemoteWorkspace, 'hostId' | 'hostLabel' | 'stale' | 'staleReason' | 'panes'>[];
    hosts?: readonly FleetDeviceHost[];
    away?: Readonly<Record<string, FleetAwayCounts>>;
    includeDisconnected?: boolean;
  } = {},
): FleetDeviceGroups {
  const railHost = new Map((opts.hosts ?? []).map((host) => [host.id, host]));
  const byId = new Map<string, FleetDeviceGroup>();
  const device = (id: string, label: string, state: FleetDeviceGroup['state']): FleetDeviceGroup => {
    let d = byId.get(id);
    if (!d) {
      d = { id, label, state, running: [], finished: [], idle: [] };
      byId.set(id, d);
    }
    return d;
  };
  const attachedLabel = new Map((opts.remoteWorkspaces ?? []).map((r) => [r.hostId, r.hostLabel]));
  for (const section of ['running', 'finished', 'idle'] as const) {
    for (const row of groups[section]) {
      const { id, label } = fleetRowDevice(row.pane, { hosts: opts.hosts, remoteWorkspaces: opts.remoteWorkspaces });
      let d = byId.get(id);
      if (!d) {
        d = device(id, label, id === LOCAL_PC_ID ? 'local' : railDeviceState(railHost.get(id)));
        if (d.state === 'needs-repair' || d.state === 'disconnected') d.lastSeenAt = railHost.get(id)?.lastSeenAt ?? null;
      }
      d[section].push(row);
    }
  }
  if (opts.includeDisconnected) {
    const disconnected = (hostId: string, label: string, lastSeen: FleetAwayCounts) => {
      const d = device(hostId, railHost.get(hostId)?.label ?? label, 'disconnected');
      d.lastSeenAt = railHost.get(hostId)?.lastSeenAt ?? null;
      d.lastSeen = lastSeen;
    };
    for (const [hostId, counts] of Object.entries(opts.away ?? {})) {
      if (!byId.has(hostId)) disconnected(hostId, attachedLabel.get(hostId) ?? hostId, counts);
    }
    // No rows here (the PC slept before this run saw its rows, or it has no
    // pane here): the last snapshot's panes are what it had.
    const live = new Set<string>();
    // Hosts with an attachment stale for want of an answer (or not answered
    // yet this run). 'gone' and 'refused' are answers: the PC is up.
    const unanswered = new Set<string>();
    const snapshot = new Map<string, FleetAwayCounts>();
    for (const r of opts.remoteWorkspaces ?? []) {
      if (!r.stale) live.add(r.hostId);
      else if (r.staleReason !== 'gone' && r.staleReason !== 'refused') unanswered.add(r.hostId);
      const counts = snapshot.get(r.hostId) ?? { panes: 0, neededYou: 0 };
      for (const p of r.panes) {
        counts.panes++;
        if (p.agentName && p.agentStatus === 'awaiting_input') counts.neededYou++;
      }
      snapshot.set(r.hostId, counts);
    }
    // Refused this computer: its rows are gone until it is paired again.
    for (const host of opts.hosts ?? []) {
      if (!host.needsRepair || byId.has(host.id)) continue;
      if (!(opts.remoteWorkspaces ?? []).some((r) => r.hostId === host.id)) continue;
      device(host.id, host.label, 'needs-repair').lastSeenAt = host.lastSeenAt;
    }
    for (const [hostId, counts] of snapshot) {
      // A PC the rail calls down keeps its head even before its attachments
      // are marked stale (the two are written apart). A stale attachment on a
      // host the rail still reaches is a workspace gone from it, not a
      // disconnected PC. A host the rail does not know is disconnected only
      // when every attachment is stale and one went unanswered.
      const host = railHost.get(hostId);
      if (byId.has(hostId) || (host ? !host.offline : live.has(hostId) || !unanswered.has(hostId))) continue;
      disconnected(hostId, attachedLabel.get(hostId) ?? hostId, counts);
    }
  }
  const order = new Map((opts.hosts ?? []).map((host, i) => [host.id, i]));
  const remotes = [...byId.values()].filter((d) => d.id !== LOCAL_PC_ID).sort((a, b) => {
    const ai = order.get(a.id) ?? Infinity;
    const bi = order.get(b.id) ?? Infinity;
    if (ai !== bi) return ai - bi;
    return a.label.localeCompare(b.label) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  const local = byId.get(LOCAL_PC_ID);
  return { needsYou: groups.needsYou, devices: local ? [local, ...remotes] : remotes };
}

/** A terminal title that names only the program (an agent CLI, a shell or a
 *  multiplexer), never a task. The shells are the ones ShellDetector offers,
 *  under its names ("Git Bash", "PowerShell 7", "Command Prompt", "WSL") and
 *  as bare commands, plus the other common POSIX shells and nu. */
export const GENERIC_TERMINAL_TITLE = /^(?:claude(?: code)?|codex(?: cli)?|gemini(?: cli)?|agy|antigravity(?: cli)?|terminal|shell|(?:git )?bash|zsh|fish|sh|dash|ksh|csh|tcsh|nu(?:shell)?|xonsh|elvish|pwsh|(?:windows )?powershell(?: \d+)?|command prompt|cmd|wsl|tmux|screen|zellij)(?:\.exe)?$/i;

/** A terminal's application name is context, not a task title. Never invent
 * a task from output; use the user's label, mission, or terminal title. */
export function fleetTitle(pane: FleetPane, mission?: WorkTask): string {
  if (pane.paneLabel?.trim()) return pane.paneLabel.trim();
  if (mission?.title.trim()) return mission.title.trim();
  // `✳` marks a finished Claude Code turn; `◐` / `◑` alternate while one runs.
  const title = pane.title.replace(/^[✳✻✽✶✢◐◑*]\s*/, '').trim();
  if (title && !GENERIC_TERMINAL_TITLE.test(title) && title.toLowerCase() !== pane.agentName?.toLowerCase()) return title;
  return pane.workspaceName;
}

/** Everything the Fleet board reads. The two precomputed maps are optional:
 *  FleetView subscribes to them shallowly (so the 2 s decay clock does not
 *  re-derive the board) and passes them in; a caller holding the live store
 *  omits them and they are derived from the same state here. */
export type FleetBoardState = FleetSelectorState & Pick<StoreState, 'surfaceOutputAt'> & {
  /** Produced by `selectUnverifiablePaneMinutes`; derived when absent. */
  unverifiablePaneMinutes?: Record<string, number>;
};

export interface FleetBoard {
  panes: FleetPane[];
  groups: FleetGroups;
}

/**
 * The Fleet attention board — the rows and sections the Fleet overlay shows.
 * The one place its inputs are assembled, so the overlay and the fleet.triage
 * RPC (an agent asking "who needs me?") cannot disagree.
 */
export function selectFleetBoard(
  state: FleetBoardState,
  opts: { now: number; sortMode: FleetSortMode },
): FleetBoard {
  const panes = fleetBoardPanes(
    state,
    state.hookRunningByPtyId ?? selectHookRunningByPtyId(state),
    state.unverifiablePaneMinutes ?? selectUnverifiablePaneMinutes(state),
  );
  const groups = groupFleetPanes(panes, {
    now: opts.now,
    surfaceActivityAt: state.surfaceActivityAt,
    surfaceOutputAt: state.surfaceOutputAt,
    surfaceTurnOpenAt: state.surfaceTurnOpenAt,
    surfacePendingQuestion: state.surfacePendingQuestion,
    surfaceShellPrompt: state.surfaceShellPrompt,
    surfaceLastMessage: state.surfaceLastMessage,
    sortMode: opts.sortMode,
  });
  return { panes, groups };
}

/** The board's rows before grouping — shared by the board and its counts so
 *  both read the same panes with the same liveness inputs. */
function fleetBoardPanes(
  state: FleetBoardState,
  hookRunningByPtyId: Record<string, boolean>,
  unverifiable: Record<string, number>,
): FleetPane[] {
  const surfaceAgent = state.surfaceAgent ?? {};
  // Use the same turn/liveness inputs as the sidebar and Deck roster. Missing
  // these optional inputs silently classified active hook-driven turns as idle.
  return selectFleetPanes({
    workspaces: state.workspaces,
    surfaceAgentStatus: state.surfaceAgentStatus,
    surfaceActivity: state.surfaceActivity,
    paneLabel: state.paneLabel,
    supervisionByPtyId: state.supervisionByPtyId,
    usageLimitWaiting: state.usageLimitWaiting,
    providerWaiting: state.providerWaiting,
    surfaceAgent: state.surfaceAgent,
    surfacePendingQuestion: state.surfacePendingQuestion,
    surfaceShellPrompt: state.surfaceShellPrompt,
    surfaceActivityAt: state.surfaceActivityAt,
    surfaceTurnOpenAt: state.surfaceTurnOpenAt,
    commandRunningByPtyId: state.commandRunningByPtyId,
    agentAliveByPtyId: state.agentAliveByPtyId,
    hookRunningByPtyId,
    remoteWorkspaces: state.remoteWorkspaces,
    downHostIds: fleetDownHostIds(state),
    outdatedRemoteKeys: fleetOutdatedRemoteKeys(state),
  }).map((pane) => ({
    ...pane,
    agentName: surfaceAgent[pane.ptyId]?.name || pane.agentName,
    unverifiable: !!unverifiable[pane.ptyId],
  }));
}

export interface FleetSectionCounts {
  needsYou: number;
  running: number;
}

function sameKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => Object.is(a[k], b[k]));
}

// One slot: the live store is the only caller that cares about the hit rate.
let sectionCountsMemo: { inputs: unknown[]; hook: Record<string, boolean>; unverifiable: Record<string, number>; out: FleetSectionCounts } | undefined;

/**
 * How many rows the Fleet board has in Needs you and Running — the sidebar's
 * Fleet shortcut shows these. Same panes as the board (fleetBoardPanes) and the
 * same per-row section rule as `fleetRow`, but counted only: no detail text,
 * no grouping, no sort. Finished turns are their own section, so they do not
 * count as needs you; unconfirmed rows do, as on the board.
 *
 * The sidebar is always mounted and the store changes on every output chunk,
 * so the pass is memoized on the inputs that can move a section — not on the
 * root state. Output stamps and last messages never move one; the decay clock
 * reaches a section only through the two derived maps, compared shallowly.
 */
export function selectFleetSectionCounts(state: FleetBoardState): FleetSectionCounts {
  const hook = state.hookRunningByPtyId ?? selectHookRunningByPtyId(state);
  const unverifiable = state.unverifiablePaneMinutes ?? selectUnverifiablePaneMinutes(state);
  const inputs = [
    state.workspaces, state.surfaceAgentStatus, state.surfaceActivity, state.paneLabel,
    state.supervisionByPtyId, state.surfaceAgent, state.surfacePendingQuestion, state.surfaceActivityAt,
    state.surfaceTurnOpenAt, state.commandRunningByPtyId, state.agentAliveByPtyId, state.remoteWorkspaces,
    state.usageLimitWaiting, state.providerWaiting, state.surfaceShellPrompt, fleetDownHostIds(state), fleetOutdatedRemoteKeys(state),
  ];
  const memo = sectionCountsMemo;
  if (memo && inputs.every((value, i) => Object.is(value, memo.inputs[i]))
      && sameKeys(hook, memo.hook) && sameKeys(unverifiable, memo.unverifiable)) {
    return memo.out;
  }
  const out = countFleetSections(state, hook, unverifiable);
  // Keep the previous object when nothing changed, so a shallow subscriber
  // never re-renders on an equal count.
  const kept = memo && memo.out.needsYou === out.needsYou && memo.out.running === out.running ? memo.out : out;
  sectionCountsMemo = { inputs, hook, unverifiable, out: kept };
  return kept;
}

/** The per-row section rule of `fleetRow`, counted only. */
function countFleetSections(
  state: FleetBoardState,
  hook: Record<string, boolean>,
  unverifiable: Record<string, number>,
): FleetSectionCounts {
  const out: FleetSectionCounts = { needsYou: 0, running: 0 };
  for (const pane of fleetBoardPanes(state, hook, unverifiable)) {
    const target = fleetTargetPtyId(pane);
    const question = target ? state.surfacePendingQuestion?.[target]?.trim() || undefined : undefined;
    const section = sectionOfAttentionClass(fleetAttentionClass(pane, question));
    if (section === 'needsYou') out.needsYou++;
    else if (section === 'running') out.running++;
  }
  return out;
}

// Its own slot: sharing selectFleetSectionCounts' would make the sidebar and
// this app-level subscriber evict each other on every store change.
let localWorkingMemo: {
  inputs: unknown[]; hook: Record<string, boolean>; unverifiable: Record<string, number>;
  running: boolean; quietPtyIds: string[];
} | undefined;

/** How recent a quiet turn's terminal output must be to keep it working.
 *  useTerminal stamps surfaceOutputAt at most every 30 s. */
export const QUIET_TURN_OUTPUT_MS = 120_000;

/**
 * Whether any agent on THIS computer is working: a row in Fleet's Running
 * section. Keeps the computer awake (main/power/sleepPrevention.ts). Same rows
 * and section rule as the board, with three differences that follow from the
 * question: another computer's agents do not count (shadow workspaces and
 * attached remote hosts are left out), bot workers do (Fleet's counts leave
 * them to their bot, but they are work this computer is doing), and so does
 * an agent that is alive and whose terminal still prints: a long quiet tool
 * call keeps repainting its spinner after its hooks went silent (main settles
 * that turn to idle at 30 min, and Fleet marks it unconfirmed until then),
 * while a wedged or idle agent prints nothing. The same covers a working tab
 * behind another tab of its pane that needs you, which Fleet ranks first.
 */
export function selectLocalAgentsWorking(state: FleetBoardState): boolean {
  const memo = localWorking(state);
  if (memo.running) return true;
  const clock = state.agentClockMs ?? Date.now();
  return memo.quietPtyIds.some((ptyId) => clock - (state.surfaceOutputAt?.[ptyId] ?? -Infinity) <= QUIET_TURN_OUTPUT_MS);
}

/**
 * Whether a row of THIS computer's agents is in Fleet's Running section: the
 * turn-based half of selectLocalAgentsWorking, without its quiet-output tail.
 * An idle agent that just printed (its prompt redrawn, a keystroke echoed) is
 * not running, so the Windows taskbar progress reads this one.
 */
export function selectLocalAgentsInTurn(state: FleetBoardState): boolean {
  return localWorking(state).running;
}

function localWorking(state: FleetBoardState): NonNullable<typeof localWorkingMemo> {
  // From `state`, not a local copy: the roll-up is cached on the state object.
  // Shadow and remote keys never match a local row, so they are harmless here.
  const hook = state.hookRunningByPtyId ?? selectHookRunningByPtyId(state);
  const unverifiable = state.unverifiablePaneMinutes ?? selectUnverifiablePaneMinutes(state);
  const inputs = [
    state.workspaces, state.surfaceAgentStatus, state.surfaceActivity, state.paneLabel,
    state.supervisionByPtyId, state.surfaceAgent, state.surfacePendingQuestion, state.surfaceActivityAt,
    state.surfaceTurnOpenAt, state.commandRunningByPtyId, state.agentAliveByPtyId, state.usageLimitWaiting,
    state.providerWaiting,
  ];
  const last = localWorkingMemo;
  let memo = last && inputs.every((value, i) => Object.is(value, last.inputs[i]))
    && sameKeys(hook, last.hook) && sameKeys(unverifiable, last.unverifiable) ? last : undefined;
  if (!memo) {
    const workspaces = state.workspaces.some((w) => isShadowWorkspaceId(w.id))
      ? state.workspaces.filter((w) => !isShadowWorkspaceId(w.id))
      : state.workspaces;
    const local: FleetBoardState = { ...state, workspaces, remoteWorkspaces: undefined };
    const alive = state.agentAliveByPtyId ?? {};
    const quietPtyIds = [...new Set([
      ...fleetBoardPanes(local, hook, unverifiable).filter((pane) => pane.unverifiable && pane.ptyId).map((pane) => pane.ptyId),
      ...workspaces.flatMap(getWorkspacePtyIds).filter((ptyId) => alive[ptyId] === true),
    ])];
    memo = { inputs, hook, unverifiable, running: countFleetSections(local, hook, unverifiable).running > 0, quietPtyIds };
    localWorkingMemo = memo;
  }
  return memo;
}

/**
 * #1481 — workspace id → newest activity/output stamp across ALL its terminal
 * surfaces (stashed included), floored to the minute, for the sidebar's
 * "Recent activity" order. Minute granularity so a shallow-compared
 * subscription does not re-sort the list on every byte of output.
 */
export function selectAllWorkspaceLastActivityMinute(state: FleetSelectorState & {
  surfaceOutputAt?: Record<string, number>;
}): Record<string, number> {
  const out: Record<string, number> = {};
  for (const ws of state.workspaces) {
    let last = 0;
    for (const leaf of getWorkspaceLeafPanes(ws)) {
      for (const surf of leaf.surfaces) {
        if (!surf.ptyId) continue;
        const at = Math.max(state.surfaceActivityAt?.[surf.ptyId] ?? 0, state.surfaceOutputAt?.[surf.ptyId] ?? 0);
        if (at > last) last = at;
      }
    }
    out[ws.id] = Math.floor(last / 60_000);
  }
  return out;
}
