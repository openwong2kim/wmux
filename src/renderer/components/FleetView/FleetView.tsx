import { Fragment, useEffect, useMemo, useState, useCallback, useRef, type ReactNode } from 'react';
import { renderSentence } from '../../i18n/renderSentence';
import { useStore } from '../../stores';
import { useShallow } from 'zustand/react/shallow';
import { useT } from '../../hooks/useT';
import { usageWindowsText } from '../StatusBar/UsageWidget';
import { MachineHealthLine, useMachineHealth } from './MachineHealthLine';
import {
  selectFleetBoard,
  groupFleetByDevice,
  fleetRowDevice,
  selectDownHostAway,
  selectHookRunningByPtyId,
  selectUnverifiablePaneMinutes,
  fleetTargetPtyId,
  type FleetDeviceGroup,
  type FleetDeviceHost,
  type FleetAwayCounts,
  type FleetPane,
  type FleetRow,
} from '../../stores/selectors/fleet';
import { selectDownHostIds, selectOutdatedRemoteKeys } from '../../stores/selectors/pcRail';
import { selectApprovalInbox } from '../../stores/selectors/approvalInbox';
import { selectReviewQueue, selectReviewQueueIds, type ReviewQueueEntry } from '../../stores/selectors/reviewQueue';
import { selectRemoteInbox } from '../../stores/selectors/remoteInbox';
import { LOCAL_PC_ID, isPcRailHostOnline } from '../../../shared/pcRail';
import { resolveInboxItem } from '../../utils/resolveInboxItem';
import {
  focusPaneByPtyId,
  activatePaneTarget,
  focusNotificationTarget,
} from '../../hooks/useNotificationListener';
import { fleetChangedSinceSeen, type FleetSeenEntry } from '../../stores/slices/uiSlice';
import { pollTail, tailForPtyOrDaemon } from '../../utils/terminalTail';
import { onTerminalRegistered } from '../../hooks/useTerminal';
import FleetCard from './FleetCard';
import { orderByCacheWarmth, promptCacheTtlMs, promptCacheWarmUntil } from './promptCacheWarmth';
import PresetPicker from '../Sidebar/PresetPicker';
import {
  BOARD_COLUMNS, boardGrid, buildBoardColumns, fleetAgentCount, moveInList, moveOnBoard, rowApprovalIndex, visibleChips, visibleFilterChips,
  type BoardChip, type BoardColumn, type BoardItem, type BoardMove, type ListMove,
} from './fleetBoardModel';
import SegmentedControl from '../ui/SegmentedControl';
import { selectScheduleNavSummary } from '../../stores/selectors/schedules';
import { formatNextShort } from '../Schedules/format';
import FleetReviewRow, { reviewBusyKind, reviewPrVerb, reviewRowKey, type ReviewEditorKind } from './FleetReviewRow';
import { pruneReviewSummaries } from './reviewSummary';
import { openTaskDiff } from '../../utils/openTaskDiff';
import { FleetRowMenu, FleetRowEditor, fleetRowVerbsFromState, toggleFleetStash, type FleetEditorKind } from './FleetRowActions';
import ApprovalInboxList from './ApprovalInboxList';
import RecentAutoRuns from './RecentAutoRuns';
import RemoteInboxList from './RemoteInboxList';
import TaskConversation from './TaskConversation';
import { findMission } from '../../stores/selectors/missions';
import { fleetTitle, matchesFleetFilter, type FleetFilter } from './fleetPresentation';
import { formatIdle, IDLE_SHOW_AFTER_MS, IDLE_TICK_MS } from '../../utils/idleTime';
import { IconCheck, IconChevron, IconPlus } from '../icons';
// Read-only: the readers of delegated work and pending decisions.
import { useHandOutItems, useMoaDecisions, useWorkLinks } from './useFleetSources';
import {
  HandOutAddForm, HandOutCard, HandOutLaneButton, HandOutMenu, HandOutRemoveConfirm, HandOutRing, handOutFolderChoices, handOutKey,
} from './HandOutList';
import HandOutPopover from './HandOutPopover';
import type { HandOutEntry } from '../../../shared/handOut';
import {
  buildFleetTickets, handOutTicketLine, loadSeenReports, openTicketFor, paneLiveIn, saveSeenReports, ticketAttention, type FleetTicket,
} from './fleetTickets';
import { TicketDetail, TicketRow, ticketKey } from './TicketList';
import FleetRequestPanel from './FleetRequestPanel';
import PlanApprovalList from './PlanApprovalList';
import AnsweredApprovals from './AnsweredApprovals';
import { usePlanApprovals } from '../../hooks/usePlanApprovals';
import { parseApprovalFocusKey } from './approvalFocusKey';
import { useAnsweredApprovals } from '../../hooks/useAnsweredApprovals';
import { flattenAgentText } from '../../../shared/assistantPreview';
import { fleetAskOf, lastErrorLine, lastErrorLineIndex, promptChoices } from './nowDoing';
import { isBotTask, selectBotTaskOwners, selectOwnerWorkspaces } from '../Sidebar/botTasks';

/** True when a key event comes from a text-entry control. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
}

/** A value safe inside a double-quoted attribute selector. */
function attr(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

type Rect = { top: number; left: number; right: number; bottom: number };

/** How long a sidebar "N to review" request waits for its row to appear. */
const FOCUS_REVIEW_WAIT_MS = 5_000;


/** A board column's head reads its filter chip's word, so the two match. */
const BOARD_HEAD_KEY: Record<BoardColumn, string> = {
  handOut: 'fleet.handOut.title',
  needsYou: 'fleet.section.needsYou',
  running: 'fleet.section.running',
  finished: 'fleet.filter.finished',
  idle: 'workspace.agentIdle',
};

/** Roving key of the collapsed "Idle N" row (pane ids never take this form). */
const IDLE_TOGGLE_KEY = 'fleet:idle-toggle';
/** Roving key of the collapsed "Finished N" row. */
const FINISHED_TOGGLE_KEY = 'fleet:finished-toggle';
/** Roving key of one device's collapsed "Finished N" or "Idle N" row. */
const deviceToggleKey = (kind: 'finished' | 'idle', deviceId: string) => `fleet:${kind}-toggle:${deviceId}`;
const deviceRepairKey = (deviceId: string) => `fleet:device-repair:${deviceId}`;
/** DOM id of a device head's name (no spaces: aria-labelledby splits on them). */
const deviceNameId = (deviceId: string) => `fleet-device-name-${encodeURIComponent(deviceId).replace(/%/g, '_')}`;
/** The store key of one device's Finished or Idle fold (fleetDeviceFolds). */
const deviceFoldKey = (kind: 'finished' | 'idle', deviceId: string) => `${kind}:${deviceId}`;
/** What no PC the rail calls down had: the note's input off the device list. */
const NO_AWAY: Readonly<Record<string, FleetAwayCounts>> = Object.freeze({});
/** Roving key of the collapsed "To hand out N" row. */
const HAND_OUT_TOGGLE_KEY = 'fleet:hand-out-toggle';
/** Roving key of the list's "Add a task…" row. */
const HAND_OUT_ADD_KEY = 'fleet:hand-out-add';

/** Fleet is a rail page beside the tools dock (the dock stays live next to
 * it). RailPage owns its positioning, so opening it never resizes terminal
 * panes; close restores the original focus target. Subscriptions and polling
 * run only while Fleet is open. */
export default function FleetView() {
  const t = useT();
  const setVisible = useStore((s) => s.setFleetViewVisible);
  // Bot workers are the Bots page's: Fleet never lists them (botTasks.ts).
  const workspaces = useStore(selectOwnerWorkspaces);
  const botOwners = useStore(selectBotTaskOwners);
  const surfaceAgentStatus = useStore((s) => s.surfaceAgentStatus);
  // Hook-driven per-pane activity line (fleet-activity-line-hook). Subscribed
  // here so the selector re-runs when an agent's PostToolUse activity changes.
  const surfaceActivity = useStore((s) => s.surfaceActivity);
  const paneLabel = useStore((s) => s.paneLabel);
  // #850: per-PTY agent identity — gates workspace metadata inheritance so a
  // non-agent active pane never borrows the real agent's name/status.
  const surfaceAgent = useStore((s) => s.surfaceAgent);
  const surfacePendingQuestion = useStore((s) => s.surfacePendingQuestion);
  const surfaceShellPrompt = useStore((s) => s.surfaceShellPrompt);
  const surfaceActivityAt = useStore((s) => s.surfaceActivityAt);
  const surfaceTurnOpenAt = useStore((s) => s.surfaceTurnOpenAt);
  const commandRunningByPtyId = useStore((s) => s.commandRunningByPtyId);
  const agentAliveByPtyId = useStore((s) => s.agentAliveByPtyId);
  const usageLimitWaiting = useStore((s) => s.usageLimitWaiting);
  const providerWaiting = useStore((s) => s.providerWaiting);
  const hookRunningByPtyId = useStore(useShallow(selectHookRunningByPtyId));
  const unverifiableMinutes = useStore(useShallow(selectUnverifiablePaneMinutes));
  const missions = useStore((s) => s.missionByPaneGroup);
  // Ready to review: finished fan-out tasks whose record is still open. The
  // id list is the shared selector the sidebar rollup counts with (#1508).
  const reviewIds = useStore(useShallow(selectReviewQueueIds));
  const surfaceTurnEndAt = useStore((s) => s.surfaceTurnEndAt);
  const taskPrChecks = useStore((s) => s.taskPrChecks);
  const surfaceStoppedBy = useStore((s) => s.surfaceStoppedBy);
  const setFleetFocusReview = useStore((s) => s.setFleetFocusReview);
  const fleetFocusReview = useStore((s) => s.fleetFocusReview);
  const surfaceLastMessage = useStore((s) => s.surfaceLastMessage);
  const fleetIdleExpanded = useStore((s) => s.fleetIdleExpanded);
  // Baseline from the previous close; only written on unmount, so it stays
  // fixed for the whole time the overlay is open.
  const fleetLastSeen = useStore((s) => s.fleetLastSeen);
  const setFleetIdleExpanded = useStore((s) => s.setFleetIdleExpanded);
  // X8 supervision mirror — subscribed here so the selector re-runs when a
  // supervised pane arms/stops or its restart count changes.
  const supervisionByPtyId = useStore((s) => s.supervisionByPtyId);
  // #1343 — attached remote-host mirrors, so remote agents get a card here
  // (the sidebar roster has shown them since #1163). Fleet View is a VIEW; the
  // deck's commandable roster deliberately does not pass this.
  const remoteWorkspaces = useStore((s) => s.remoteWorkspaces);
  const downHostIds = useStore(selectDownHostIds);
  const outdatedRemoteKeys = useStore(selectOutdatedRemoteKeys);

  // S-C2: tab lives in uiSlice (not FleetView-local) so the A2A / MCP approval
  // modals can suppress themselves while the inbox tab is open (AppLayout delta
  // 5). Reset to 'fleet' on unmount (mount-gated = close) so reopening the
  // cockpit always lands on the agent list.
  const tab = useStore((s) => s.fleetActiveTab);
  const setTab = useStore((s) => s.setFleetActiveTab);
  useEffect(() => () => setTab('fleet'), [setTab]);

  // S-C1 follow-up — situational sort: 'attention' (awaiting_input floats up,
  // then sidebar order) ↔ 'workspace' (pure sidebar order). Persists across
  // cockpit open/close within a session (not reset on unmount, unlike the tab).
  const fleetSortMode = useStore((s) => s.fleetSortMode);
  const setFleetSortMode = useStore((s) => s.setFleetSortMode);
  // List or board, saved with the session. The board draws the same rows in
  // four columns; filters, search, tickets and the detail area are shared.
  const fleetLayout = useStore((s) => s.fleetLayout);
  const setFleetLayout = useStore((s) => s.setFleetLayout);
  // The list below Needs you, by status (default) or by device; saved with
  // the session. The board always groups by status.
  const fleetGroupBy = useStore((s) => s.fleetGroupBy);
  const setFleetGroupBy = useStore((s) => s.setFleetGroupBy);
  // The paired PCs in the rail's order, flattened to primitives (id, name,
  // down, needs pairing, insecure, online, last answer while down or needs
  // pairing) so a poll tick that only moves a live host's fetch time does not
  // re-render Fleet. Down is the drop notice's rule (selectDownHostIds), so
  // the head turns Disconnected on its tick. A host with no status yet has
  // not answered: not online.
  const deviceHostCells = useStore(useShallow((s) => {
    const down = selectDownHostIds(s);
    return s.pcRailHosts.flatMap((h) => {
      const status = s.pcRailHostStatus[h.id];
      const offline = down.has(h.id);
      const needsRepair = !offline && status === 'needs-repair';
      const insecure = !offline && status === 'insecure';
      const online = !offline && status !== undefined && isPcRailHostOnline(status);
      return [h.id, h.label, offline, needsRepair, insecure, online,
        offline || needsRepair ? s.pcRailFeeds[h.id]?.fetchedAt ?? null : null];
    });
  }));
  const deviceHosts = useMemo(() => {
    const out: FleetDeviceHost[] = [];
    for (let i = 0; i < deviceHostCells.length; i += 7) {
      out.push({
        id: deviceHostCells[i] as string,
        label: deviceHostCells[i + 1] as string,
        offline: deviceHostCells[i + 2] as boolean,
        needsRepair: deviceHostCells[i + 3] as boolean,
        insecure: deviceHostCells[i + 4] as boolean,
        online: deviceHostCells[i + 5] as boolean,
        lastSeenAt: deviceHostCells[i + 6] as number | null,
      });
    }
    return out;
  }, [deviceHostCells]);

  const [focusedPaneId, setFocusedPaneId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FleetFilter>('all');
  // The detail area under the list (recent output, conversation, ticket).
  // Opened by a deliberate selection or Space, never by the mount focus.
  const [detailOpen, setDetailOpen] = useState(false);
  // The one inline row editor that is open (message / label / close confirm).
  const [editor, setEditor] = useState<{ paneId: string; kind: FleetEditorKind } | null>(null);
  // The inline confirm open under a review row (close task / create PR).
  const [reviewEditor, setReviewEditor] = useState<{ workspaceId: string; kind: ReviewEditorKind } | null>(null);
  const reviewEditorRef = useRef(reviewEditor);
  reviewEditorRef.current = reviewEditor;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), IDLE_TICK_MS);
    return () => window.clearInterval(id);
  }, []);
  const [inboxIdx, setInboxIdx] = useState(0);
  // A Plan card holds focus (the Inbox's jump, the `a` key, the detail's
  // link): the approvals row at inboxIdx keeps its tab stop but does not
  // look selected, so only one item reads as the one you are on.
  const [planCardFocused, setPlanCardFocused] = useState(false);
  const [remoteIdx, setRemoteIdx] = useState(0);
  // Selected terminal preview, populated only while its disclosure is open.
  const [tails, setTails] = useState<Record<string, string[]>>({});
  // TASK-6 — per-pane agent RAM. {ptyId: {rss bytes, image?}}. Filled by ONE
  // shared 4s poll below that only runs while this (mount-gated) cockpit is open.
  const [resources, setResources] = useState<Record<string, { rss: number; image?: string }>>({});
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // The board's inputs are assembled in selectFleetBoard, which the
  // fleet.triage RPC also calls, so what an agent is told matches this screen.
  // The output stamp moves on every chunk, so it is read on the minute tick
  // (`now`) rather than subscribed; elapsed time is minute-granular anyway.
  const { panes, groups: boardGroups } = useMemo(() => selectFleetBoard({
      workspaces, surfaceAgentStatus, surfaceActivity, paneLabel, supervisionByPtyId,
      surfaceAgent, surfacePendingQuestion, surfaceShellPrompt, surfaceActivityAt, surfaceTurnOpenAt,
      commandRunningByPtyId, agentAliveByPtyId, hookRunningByPtyId, remoteWorkspaces, downHostIds, outdatedRemoteKeys,
      surfaceLastMessage, surfaceOutputAt: useStore.getState().surfaceOutputAt,
      unverifiablePaneMinutes: unverifiableMinutes, usageLimitWaiting, providerWaiting,
    }, { now, sortMode: fleetSortMode }), [usageLimitWaiting, providerWaiting, workspaces, surfaceAgentStatus, surfaceActivity, paneLabel, supervisionByPtyId,
    surfaceAgent, surfacePendingQuestion, surfaceShellPrompt, surfaceActivityAt, surfaceTurnOpenAt,
    commandRunningByPtyId, agentAliveByPtyId, hookRunningByPtyId, remoteWorkspaces, downHostIds, outdatedRemoteKeys, unverifiableMinutes,
    surfaceLastMessage, now, fleetSortMode]);
  // Needs you by prompt-cache cool-down: a waiting agent whose cache goes cold
  // soonest comes first (promptCacheWarmth). Only this screen reorders; the
  // shared selector (fleet_triage, the sidebar) keeps its order, and so does
  // the workspace sort.
  const promptCacheTtl = useStore((s) => s.promptCacheTtlMinutes);
  const cacheWarmUntil = useMemo(() => {
    const until = new Map<FleetRow, number>();
    for (const row of boardGroups.needsYou) {
      const pty = fleetTargetPtyId(row.pane);
      const ttlMs = promptCacheTtlMs(surfaceAgent[pty]?.slug, promptCacheTtl);
      const at = promptCacheWarmUntil(row, { turnEndAt: surfaceTurnEndAt[pty], activityAt: surfaceActivityAt[pty] }, ttlMs);
      if (at !== undefined) until.set(row, at);
    }
    return until;
  }, [boardGroups, surfaceAgent, surfaceTurnEndAt, surfaceActivityAt, promptCacheTtl]);
  const groups = useMemo(() => (fleetSortMode === 'workspace' || cacheWarmUntil.size === 0 ? boardGroups : {
    ...boardGroups,
    needsYou: orderByCacheWarmth(boardGroups.needsYou, (row) => cacheWarmUntil.get(row), now),
  }), [boardGroups, cacheWarmUntil, fleetSortMode, now]);
  // What each PC the rail calls down last had, for its device head's note
  // (only the list grouped by device draws one). Its rows are already off the
  // board, as they are for fleet_triage.
  const away = useMemo(() => (fleetLayout === 'list' && fleetGroupBy === 'device'
    ? selectDownHostAway({ workspaces, surfaceAgent, remoteWorkspaces, downHostIds, outdatedRemoteKeys })
    : NO_AWAY), [fleetLayout, fleetGroupBy, workspaces, surfaceAgent, remoteWorkspaces, downHostIds, outdatedRemoteKeys]);
  // Every row, unfiltered: where the Hand out… popover reads a pane's state.
  const allRows = useMemo(() => [...groups.needsYou, ...groups.finished, ...groups.running, ...groups.idle], [groups]);
  // On close (unmount), remember what each pane's status was, so the next open
  // can mark needs-you rows that changed while Fleet was not being looked at.
  const panesRef = useRef(panes);
  panesRef.current = panes;
  useEffect(() => () => {
    const questions = useStore.getState().surfacePendingQuestion;
    const statuses: Record<string, FleetSeenEntry> = {};
    for (const pane of panesRef.current) {
      if (!pane.ptyId) continue;
      const question = questions[fleetTargetPtyId(pane)];
      statuses[pane.ptyId] = question ? { status: pane.agentStatus, question } : { status: pane.agentStatus };
    }
    useStore.getState().setFleetLastSeen(statuses);
  }, []);
  // Settled workspaces (finished work, decided in main) are hidden behind the
  // "Settled" chip until it is pressed; snoozed ones stay. The chip counts the
  // settled workspaces that have something on the board.
  const settleStates = useStore((s) => s.workspaceSettle.states);
  const [showSettled, setShowSettled] = useState(false);
  const settledIds = useMemo(
    () => new Set(Object.keys(settleStates).filter((id) => settleStates[id]?.settled)),
    [settleStates],
  );
  // Search and status filters narrow each section; the sections themselves
  // (and so the chip counts) come from the one groupFleetPanes pass.
  const visibleGroups = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    const keep = (row: FleetRow) => (showSettled || !settledIds.has(row.pane.workspaceId))
      && matchesFleetFilter(row, filter) && (!term || [
      fleetTitle(row.pane, missions[row.pane.workspaceId]), row.pane.workspaceName, row.pane.agentName,
      row.pane.title, row.pane.cwd, row.pane.activity, row.detail,
    ].some((value) => value?.toLocaleLowerCase().includes(term)));
    return {
      needsYou: groups.needsYou.filter(keep), finished: groups.finished.filter(keep),
      running: groups.running.filter(keep), idle: groups.idle.filter(keep),
    };
  }, [groups, filter, query, missions, showSettled, settledIds]);
  // Rows re-derive when a task's record, its workspace (name, metadata.pr —
  // both live on the workspaces array), its reported PR's checks or a
  // turn-end stamp changes. The
  // output stamp (fallback for panes finished before stamping existed) is read
  // on the minute tick, as for the board. Membership comes from reviewIds.
  const reviewQueue = useMemo(
    () => (reviewIds.length === 0 ? [] : selectReviewQueue(useStore.getState()).filter((entry) => !isBotTask(entry.workspaceId, botOwners))),
    [reviewIds, workspaces, botOwners, missions, surfaceTurnEndAt, taskPrChecks, now],
  );
  // Cached change counts for tasks that left the queue are dropped.
  useEffect(() => {
    pruneReviewSummaries(new Set(reviewQueue.map((entry) => entry.taskId)));
  }, [reviewQueue]);
  const visibleReview = useMemo(() => {
    if (filter !== 'all' && filter !== 'finished') return [];
    const term = query.trim().toLocaleLowerCase();
    const shown = showSettled ? reviewQueue : reviewQueue.filter((entry) => !settledIds.has(entry.workspaceId));
    if (!term) return shown;
    return shown.filter((entry) => [entry.title, entry.ownerName, entry.branch]
      .some((value) => value?.toLocaleLowerCase().includes(term)));
  }, [reviewQueue, filter, query, showSettled, settledIds]);
  const settledCount = useMemo(() => {
    if (settledIds.size === 0) return 0;
    const onBoard = new Set<string>();
    for (const row of [...groups.needsYou, ...groups.finished, ...groups.running, ...groups.idle]) {
      if (settledIds.has(row.pane.workspaceId)) onBoard.add(row.pane.workspaceId);
    }
    for (const entry of reviewQueue) if (settledIds.has(entry.workspaceId)) onBoard.add(entry.workspaceId);
    return onBoard.size;
  }, [groups, reviewQueue, settledIds]);
  // Idle stays collapsed to one summary row unless expanded, or unless the
  // user is searching / filtering to idle (a hidden match would read as none).
  const idleForced = filter === 'idle' || query.trim() !== '';
  const idleShown = fleetIdleExpanded || idleForced;
  // The collapsed "Idle N" row is itself a roving option (so an all-idle fleet
  // still has a focus target); it is replaced by a plain header while a
  // search or the idle filter forces the rows open.
  const idleToggleShown = visibleGroups.idle.length > 0 && !idleForced;
  // Finished turns fold the same way: one "Finished N" row that expands. They
  // want a look, not a decision, so they stay out of Needs you.
  const finishedExpanded = useStore((s) => s.fleetFinishedExpanded);
  const setFinishedExpanded = useStore((s) => s.setFleetFinishedExpanded);
  const finishedForced = filter === 'finished' || query.trim() !== '';
  const finishedShown = finishedExpanded || finishedForced;
  const finishedToggleShown = visibleGroups.finished.length > 0 && !finishedForced;
  // Grouped by device (the list only): Needs you stays one section on top,
  // the rest goes under each device's head. A disconnected PC keeps its
  // row-less head unless a search or a filter narrows the list.
  const byDevice = useMemo(() => (fleetLayout !== 'list' || fleetGroupBy !== 'device' || filter === 'tickets' ? null
    : groupFleetByDevice(visibleGroups, {
      remoteWorkspaces,
      hosts: deviceHosts,
      away,
      includeDisconnected: filter === 'all' && !query.trim(),
    })), [fleetLayout, fleetGroupBy, filter, query, visibleGroups, remoteWorkspaces, deviceHosts, away]);
  // Each device folds its Finished and Idle rows on its own; until toggled
  // there, a device follows the status list's fold.
  const deviceFolds = useStore((s) => s.fleetDeviceFolds);
  const setDeviceFold = useStore((s) => s.setFleetDeviceFold);
  const deviceFoldOpen = useCallback((kind: 'finished' | 'idle', deviceId: string) => (kind === 'finished'
    ? finishedForced || (deviceFolds[deviceFoldKey(kind, deviceId)] ?? finishedExpanded)
    : idleForced || (deviceFolds[deviceFoldKey(kind, deviceId)] ?? fleetIdleExpanded)),
  [deviceFolds, finishedForced, finishedExpanded, idleForced, fleetIdleExpanded]);
  const listRows = useMemo(
    () => (byDevice ? [
      ...byDevice.needsYou,
      ...byDevice.devices.flatMap((device) => [
        ...device.running,
        ...(deviceFoldOpen('finished', device.id) ? device.finished : []),
        ...(deviceFoldOpen('idle', device.id) ? device.idle : []),
      ]),
    ] : [
      ...visibleGroups.needsYou, ...(finishedShown ? visibleGroups.finished : []),
      ...visibleGroups.running, ...(idleShown ? visibleGroups.idle : []),
    ]),
    [byDevice, deviceFoldOpen, visibleGroups, idleShown, finishedShown],
  );

  // Tickets: Moa's delegated work (WorkLinks and hand-offs waiting for a
  // click), read through Moa's own readers while Fleet is open.
  const workLinks = useWorkLinks(true);
  const { decisions: moaDecisions } = useMoaDecisions(true);
  const a2aTasks = useStore((s) => s.a2aTasks);
  const tickets = useMemo(
    () => buildFleetTickets({ links: workLinks, decisions: moaDecisions, a2aTasks, now, paneLive: paneLiveIn(workspaces) }),
    [workLinks, moaDecisions, a2aTasks, now, workspaces],
  );
  const matchesTicket = useCallback((ticket: FleetTicket) => {
    const term = query.trim().toLocaleLowerCase();
    return !term || [ticket.title, ticket.request, ticket.agent].some((value) => value?.toLocaleLowerCase().includes(term));
  }, [query]);
  const visibleTickets = useMemo(
    () => (filter === 'tickets' ? tickets.filter(matchesTicket) : []),
    [tickets, filter, matchesTicket],
  );
  // A ticket asks for the operator only while a decision of its waits, and
  // once with its final report (until viewed). A decision joins Needs you; a
  // final report gets its own marked block (it is a read, not a decision);
  // queued and working tickets stay under the Tickets filter. A report just
  // viewed stays in place while it is selected, so the row does not vanish
  // under the reader.
  const [seenReports, setSeenReports] = useState<Record<string, number>>(loadSeenReports);
  const [stickyReport, setStickyReport] = useState<string | null>(null);
  // The ticket the operator chose (click, arrow key or Space) — only its
  // report counts as viewed, never one the selection fell onto.
  const [explicitTicket, setExplicitTicket] = useState<string | null>(null);
  // One split, read by the chip, the section heads, the roving order and
  // the match count alike, so the three can never disagree.
  const decisionTickets = useMemo(
    () => tickets.filter((ticket) => ticketAttention(ticket, seenReports) === 'decision'),
    [tickets, seenReports],
  );
  const reportTickets = useMemo(
    () => tickets.filter((ticket) => ticket.id === stickyReport || ticketAttention(ticket, seenReports) === 'report'),
    [tickets, seenReports, stickyReport],
  );
  const visibleDecisionTickets = useMemo(
    () => (filter !== 'all' && filter !== 'attention' ? [] : decisionTickets.filter(matchesTicket)),
    [decisionTickets, filter, matchesTicket],
  );
  // Under the Needs you filter a report is not listed, except the one being
  // read: pressing the chip must not pull the selected row out from under it.
  const visibleReportTickets = useMemo(
    () => (filter === 'all' ? reportTickets.filter(matchesTicket)
      : filter === 'attention' ? reportTickets.filter((ticket) => ticket.id === stickyReport || ticketKey(ticket.id) === focusedPaneId)
      : []),
    [reportTickets, filter, matchesTicket, stickyReport, focusedPaneId],
  );
  const attentionTickets = useMemo(
    () => [...visibleDecisionTickets, ...visibleReportTickets],
    [visibleDecisionTickets, visibleReportTickets],
  );
  // No agents: the page is a call to action (open To hand out items stay
  // under it: a pick can still start a worktree or go to a company).
  const empty = fleetAgentCount(groups, reviewQueue.length) === 0 && decisionTickets.length === 0
    && reportTickets.length === 0 && filter !== 'tickets';
  // To hand out: work nobody has been given yet. Quiet like a queued ticket
  // (its own filter and section, no badge, count or toast); on the board it is
  // the first column. The section folds like Idle, open while searching,
  // filtered to it or under the empty page's call to action; at zero it is
  // one row whose "Add a task…" is the list's way in.
  const handOutItems = useHandOutItems(true);
  const visibleHandOut = useMemo(() => {
    // The empty page shows no filters or search, so neither narrows it there.
    if (!empty && filter !== 'all' && filter !== 'handOut') return [];
    const term = empty ? '' : query.trim().toLocaleLowerCase();
    return !term ? handOutItems : handOutItems.filter((item) => [item.title, item.folder, item.agent, item.note]
      .some((value) => value?.toLocaleLowerCase().includes(term)));
  }, [handOutItems, filter, query, empty]);
  const [handOutExpanded, setHandOutExpanded] = useState(false);
  const handOutForced = filter === 'handOut' || query.trim() !== '' || empty;
  const handOutShown = handOutExpanded || handOutForced;
  const handOutToggleShown = visibleHandOut.length > 0 && !handOutForced;
  const handOutZeroShown = !empty && handOutItems.length === 0 && filter === 'all' && !query.trim();
  // The add form (the board column's +, the list's "Add a task…") and the
  // one Remove confirm that is open.
  const [handOutAdding, setHandOutAdding] = useState(false);
  const [handOutRemove, setHandOutRemove] = useState<string | null>(null);
  // The Hand out… popover, anchored to its item's card.
  const [handOutPick, setHandOutPick] = useState<{ id: string; anchor: Rect; bounds: Rect } | null>(null);
  const handOutPickItem = handOutPick ? handOutItems.find((item) => item.id === handOutPick.id) : undefined;
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const handOutFolders = useMemo(() => handOutFolderChoices(workspaces, activeWorkspaceId), [workspaces, activeWorkspaceId]);
  // The list's "Add a task…" ends the open section (or is the zero row's
  // action); the form takes its place.
  const handOutListOpen = (handOutShown && visibleHandOut.length > 0) || handOutZeroShown;
  const handOutAddRowShown = handOutListOpen && !handOutAdding;
  // The board layout: the same rows, tickets and review tasks in four columns,
  // nothing folded. The Tickets filter stays a list (tickets are not agents).
  const boardColumns = useMemo(() => (fleetLayout !== 'board' || filter === 'tickets' ? null : buildBoardColumns(
    visibleGroups,
    { decisions: visibleDecisionTickets, reports: visibleReportTickets, review: visibleReview, handOut: visibleHandOut },
    { review: reviewRowKey, ticket: ticketKey, handOut: handOutKey },
  )), [fleetLayout, filter, visibleGroups, visibleDecisionTickets, visibleReportTickets, visibleReview, visibleHandOut]);
  const grid = useMemo(() => (boardColumns ? boardGrid(boardColumns) : null), [boardColumns]);
  // The agent rows on screen, in either layout.
  const visibleRows = useMemo(() => (!boardColumns ? listRows
    : BOARD_COLUMNS.flatMap((c) => boardColumns[c]).flatMap((item) => (item.kind === 'pane' ? [item.row] : []))),
  [boardColumns, listRows]);

  // Roving order = DOM order: needs-you rows and decision tickets, final
  // reports, ready-to-review rows, the finished toggle and its rows, running
  // rows, the idle toggle and its rows, the To hand out toggle and its items
  // — or, on the Tickets filter, the tickets. Keys are pane ids, review keys,
  // ticket keys, hand-out keys and three sentinels. On the board it is column
  // by column.
  const rovingKeys = useMemo(() => (grid ? BOARD_COLUMNS.flatMap((c) => grid[c])
    : filter === 'tickets' ? visibleTickets.map((ticket) => ticketKey(ticket.id)) : [
    ...visibleGroups.needsYou.map((row) => row.pane.paneId),
    ...attentionTickets.map((ticket) => ticketKey(ticket.id)),
    ...visibleReview.map((entry) => reviewRowKey(entry.workspaceId)),
    // A device's fold buttons sit in its head, before its rows; a PC that
    // needs pairing has its note's Remote page link after them, under the head.
    ...(byDevice ? byDevice.devices.flatMap((device) => [
      ...(device.finished.length > 0 && !finishedForced ? [deviceToggleKey('finished', device.id)] : []),
      ...(device.idle.length > 0 && !idleForced ? [deviceToggleKey('idle', device.id)] : []),
      ...(device.state === 'needs-repair' ? [deviceRepairKey(device.id)] : []),
      ...device.running.map((row) => row.pane.paneId),
      ...(deviceFoldOpen('finished', device.id) ? device.finished.map((row) => row.pane.paneId) : []),
      ...(deviceFoldOpen('idle', device.id) ? device.idle.map((row) => row.pane.paneId) : []),
    ]) : [
      ...(finishedToggleShown ? [FINISHED_TOGGLE_KEY] : []),
      ...(finishedShown ? visibleGroups.finished.map((row) => row.pane.paneId) : []),
      ...visibleGroups.running.map((row) => row.pane.paneId),
      ...(idleToggleShown ? [IDLE_TOGGLE_KEY] : []),
      ...(idleShown ? visibleGroups.idle.map((row) => row.pane.paneId) : []),
    ]),
    ...(handOutToggleShown ? [HAND_OUT_TOGGLE_KEY] : []),
    ...(handOutShown ? visibleHandOut.map((item) => handOutKey(item.id)) : []),
    ...(handOutAddRowShown ? [HAND_OUT_ADD_KEY] : []),
  ]), [grid, filter, visibleTickets, attentionTickets, visibleGroups, visibleReview, idleToggleShown, idleShown,
    finishedToggleShown, finishedShown, byDevice, deviceFoldOpen, finishedForced, idleForced, handOutToggleShown, handOutShown, visibleHandOut, handOutAddRowShown]);
  const matchCount = filter === 'tickets' ? visibleTickets.length
    : visibleGroups.needsYou.length + attentionTickets.length + visibleReview.length + visibleGroups.finished.length
      + visibleGroups.running.length + visibleGroups.idle.length + visibleHandOut.length
      // The To hand out row at zero is a row too: the list's way in stays
      // drawn when nothing else matches (every agent workspace settled).
      + (handOutZeroShown ? 1 : 0);
  // Where the add form would be drawn, as the render decides it: the To hand
  // out column or list section, under the empty page's call to action too.
  const handOutFormHost = tab === 'fleet' && (empty
    ? visibleHandOut.length > 0
    : matchCount > 0 && filter !== 'tickets' && (boardColumns
      ? visibleHandOut.length > 0 || filter === 'all' || filter === 'handOut'
      : handOutListOpen));
  const idleOldestMs = (rows: FleetRow[]) => rows.reduce<number | undefined>(
    (max, row) => (row.idleForMs !== undefined && (max === undefined || row.idleForMs > max) ? row.idleForMs : max),
    undefined,
  );
  const finishedNewestMs = (rows: FleetRow[]) => rows.reduce<number | undefined>(
    (min, row) => (row.idleForMs !== undefined && (min === undefined || row.idleForMs < min) ? row.idleForMs : min),
    undefined,
  );
  // Preserve the selected row when live status updates reorder the list.
  const focusedIdx = Math.max(0, rovingKeys.indexOf(focusedPaneId ?? ''));
  const focusedKey = rovingKeys[focusedIdx];
  const selectedRow = visibleRows.find((row) => row.pane.paneId === focusedKey);
  const selectedPane = selectedRow?.pane;
  // What the selected Needs you row asks of the operator, if anything.
  const selectedAsk = fleetAskOf(selectedRow);
  // An error row reads further back, so its error line is in the preview.
  const previewTailLines = selectedAsk === 'check' ? 40 : 20;
  const focusedReview = visibleReview.find((entry) => reviewRowKey(entry.workspaceId) === focusedKey);
  const focusedTicket = [...visibleTickets, ...attentionTickets].find((ticket) => ticketKey(ticket.id) === focusedKey);
  // The tab that won the row (a background tab asking for input) is the one
  // whose output and prompt the detail shows.
  const previewPtyId = detailOpen && tab === 'fleet' && selectedPane?.surfaceType === 'terminal'
    ? fleetTargetPtyId(selectedPane) : '';
  // The selected fan-out task's conversation. A task an "Open conversation"
  // link asked for that has no row on the list (closed, workspace gone)
  // stays pinned until the selection moves.
  const missionsByWorkspace = useStore((s) => s.missionsByWorkspace);
  const [pinnedTask, setPinnedTask] = useState<{ taskId: string; atKey: string | null } | null>(null);
  const conversationTask = useMemo(() => {
    if (pinnedTask && pinnedTask.atKey === focusedPaneId) {
      const pinned = findMission(missionsByWorkspace, (task) => task.id === pinnedTask.taskId);
      if (pinned) return pinned;
    }
    const ws = focusedReview?.workspaceId ?? (selectedPane && !selectedPane.remote ? selectedPane.workspaceId : undefined);
    return ws ? missions[ws] : undefined;
  }, [pinnedTask, focusedPaneId, missionsByWorkspace, focusedReview, selectedPane, missions]);
  // Stable identity key of the terminal ptyIds to poll for RAM. `panes`
  // recomputes on every streaming activity tick (surfaceActivity/agentStatus
  // are memo deps), so keying the resource-poll effect on `panes` directly
  // would tear down + re-fire the poll (a fresh CIM spawn) each tick while
  // Fleet View is open and any agent streams. This string only changes when the
  // set of polled ptyIds changes, so the effect's interval stays stable.
  const resourcePtyIdsKey = useMemo(
    () => panes.filter((p) => p.surfaceType === 'terminal' && p.ptyId).map((p) => p.ptyId).sort().join(','),
    [panes],
  );

  // S-C2 approval inbox — pure derivation of the pending-approval sources
  // (A2A-first, then browser help requests, then MCP). Mirrors the fleet
  // selector's narrow subscription.
  const mcpPrompts = useStore((s) => s.mcpPrompts);
  const mcpPromptOrder = useStore((s) => s.mcpPromptOrder);
  const pendingExecuteApprovals = useStore((s) => s.pendingExecuteApprovals);
  const pendingExecuteApprovalOrder = useStore((s) => s.pendingExecuteApprovalOrder);
  const browserHelpRequests = useStore((s) => s.browserHelpRequests);
  const browserHelpOrder = useStore((s) => s.browserHelpOrder);
  const inbox = useMemo(
    () => selectApprovalInbox({
      mcpPrompts,
      mcpPromptOrder,
      pendingExecuteApprovals,
      pendingExecuteApprovalOrder,
      browserHelpRequests,
      browserHelpOrder,
    }),
    [mcpPrompts, mcpPromptOrder, pendingExecuteApprovals, pendingExecuteApprovalOrder, browserHelpRequests, browserHelpOrder],
  );
  // Claude's plan dialogs (Plan cards), held by the daemon's approval registry.
  const plans = usePlanApprovals();
  const answered = useAnsweredApprovals();
  // A focused Plan card that leaves (answered in its pane or on the phone)
  // takes its focus with it: the row selection shows again.
  useEffect(() => {
    if (tab !== 'approvals') setPlanCardFocused(false);
  }, [tab]);
  useEffect(() => {
    if (!planCardFocused) return;
    if (!(document.activeElement instanceof HTMLElement && document.activeElement.closest('[data-plan-card]'))) setPlanCardFocused(false);
  }, [plans, planCardFocused]);

  // LanLink PR-5 remote inbox — pure derivation of off-machine peer messages
  // (PR-2 built the slice + selector; this is the first consumer). dismissRemoteItem
  // is a view action (per-card X / Delete key); it never touches peer trust state.
  const remoteItems = useStore((s) => s.remoteItems);
  const remoteItemOrder = useStore((s) => s.remoteItemOrder);
  const dismissRemoteItem = useStore((s) => s.dismissRemoteItem);
  const remoteInbox = useMemo(
    () => selectRemoteInbox({ remoteItems, remoteItemOrder }),
    [remoteItems, remoteItemOrder],
  );

  // Raw terminal output is opt-in and only read for the selected pane. A closed
  // preview does no buffer polling; chrome/prompts never masquerade as progress.
  useEffect(() => {
    setTails({});
    if (!previewPtyId) return;
    // A background pane has no renderer buffer: its tail comes from the daemon.
    const poll = pollTail((onVia) => tailForPtyOrDaemon(previewPtyId, previewTailLines, onVia), (tail) => {
      setTails((prev) => {
        const before = prev[previewPtyId];
        return before?.length === tail.length && tail.every((line, i) => before[i] === line)
          ? prev : { [previewPtyId]: tail };
      });
    });
    const unsub = onTerminalRegistered(poll.refresh);
    return () => { poll.stop(); unsub(); };
  }, [previewPtyId, previewTailLines]);

  // Error rows say what failed: the last error line of each one's terminal,
  // read when the set of error rows changes and on the minute tick (error
  // rows are few; each read is bounded).
  const errorTargets = groups.needsYou
    .filter((row) => row.pane.agentStatus === 'error' && !row.pane.remote && row.pane.surfaceType === 'terminal')
    .map((row) => `${row.pane.paneId}\n${fleetTargetPtyId(row.pane)}`).join('\t');
  const [errorLines, setErrorLines] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    const targets = errorTargets ? errorTargets.split('\t').map((pair) => pair.split('\n')) : [];
    void Promise.all(targets.map(async ([paneId, ptyId]) => [paneId, lastErrorLine(await tailForPtyOrDaemon(ptyId, 40))] as const))
      .then((found) => {
        if (cancelled) return;
        const next: Record<string, string> = {};
        for (const [paneId, line] of found) if (line) next[paneId] = line;
        setErrorLines((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      });
    return () => { cancelled = true; };
  }, [errorTargets, now]);

  // TASK-6 — per-pane agent resource attribution. The whole component is
  // mount-gated on `fleetViewVisible`, so this interval exists ONLY while the
  // cockpit is open: a closed Fleet View issues ZERO Win32_Process snapshots
  // (the plan's polling-gate acceptance criterion). Each 4s tick sends the
  // currently-shown terminal ptyIds to main, which takes ONE CIM snapshot, walks
  // each pane shell's descendant tree, and returns summed RAM + heaviest child
  // image. Non-Windows / local mode / snapshot failure → empty map → no chips.
  useEffect(() => {
    if (typeof window.electronAPI?.pty?.resources !== 'function') return;
    let cancelled = false;
    const ptyIds = resourcePtyIdsKey ? resourcePtyIdsKey.split(',') : [];
    if (ptyIds.length === 0) {
      setResources((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    // In-flight guard: a CIM snapshot can take up to ~8s (slow machines), longer
    // than the 4s tick — without this the interval would stack concurrent
    // whole-machine powershell spawns. Skip a tick while one is still running.
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await window.electronAPI.pty.resources(ptyIds);
        if (!cancelled) setResources(next ?? {});
      } catch {
        // Fail-soft: keep the last-known values, drop no chips mid-glance.
      } finally {
        inFlight = false;
      }
    };
    void poll(); // paint immediately; don't wait 4s for the first sample.
    const id = window.setInterval(poll, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [resourcePtyIdsKey]);

  // Fleet is a rail page: a jump lands on a pane, so it always returns to
  // Workspaces, where the focus-key effect hands input to that pane.
  const finishJump = useCallback(() => {
    // Navigation supersedes the opener.
    restoreFocusRef.current = null;
    setVisible(false);
  }, [setVisible]);

  // Jump to a pane and go back to Workspaces.
  // Terminal panes resolve by their active-surface ptyId via the full
  // notification jump — which also marks that surface's notifications read and
  // clears its attention ring. That side effect is intentional here: jumping to
  // a pane from the cockpit acknowledges it, exactly like the toast-click and
  // pane-click paths. It does NOT touch the agentStatus, so the card keeps
  // showing awaiting_input until the agent actually resumes. Browser/editor/
  // unspawned surfaces have no ptyId (and no ring), so they activate the
  // workspace+pane+surface directly via the shared activation core.
  const jump = useCallback((card: FleetPane) => {
    const getState = () => useStore.getState();
    // #1343 — `!card.remote` is load-bearing: a remote row's ptyId is the
    // SYNTHETIC `remote:{host}:{session}` key, which no local surface carries,
    // so focusPaneByPtyId would fail its lookup and the click would silently do
    // nothing. Remote rows take the pane/surface path below, as they did when
    // they still had an empty ptyId.
    if (card.ptyId && !card.remote) {
      // focusPaneByPtyId unstashes on the way (#977). A background tab that
      // won the row's attention is the one the jump lands on.
      focusPaneByPtyId(getState, fleetTargetPtyId(card));
    } else if (card.surfaceId) {
      // No ptyId — an unspawned surface, or a stashed pane whose session died.
      // activatePaneTarget only works on the visible tree, so put the pane back
      // first; the dead-pane recovery offer then renders in its own slot, which
      // is where the user can see what is being recovered.
      if (card.stashed) useStore.getState().unstashPane(card.paneId, card.workspaceId);
      activatePaneTarget(getState, {
        workspaceId: card.workspaceId,
        paneId: card.paneId,
        surfaceId: card.surfaceId,
      });
    } else {
      focusNotificationTarget(getState, { workspaceId: card.workspaceId });
    }
    finishJump();
  }, [finishJump]);

  // Same clamp for the inbox: a row resolving (or the A2A 30s auto-deny)
  // shrinks the list, so the focused index must never dangle past the end.
  useEffect(() => {
    setInboxIdx((i) => Math.min(i, Math.max(inbox.length - 1, 0)));
  }, [inbox.length]);

  // Same clamp for the remote inbox: dismissing a card shrinks the list.
  useEffect(() => {
    setRemoteIdx((i) => Math.min(i, Math.max(remoteInbox.length - 1, 0)));
  }, [remoteInbox.length]);

  // 현재 탭·포커스 인덱스에 해당하는 카드/행에 실제 DOM 포커스를 건다. 성공 시 true.
  // 패널 컨테이너(panelRef)가 아니라 항목 요소에 직접 걸어야 (1) 보조기술이 최초
  // 선택을 announce하고 (2) 탭에 카드가 하나뿐이어도 로빙 인덱스 클램프에 갇히지
  // 않는다. 마운트 효과와 로빙 효과가 공유하는 단일 포커스 경로.
  // The Inbox's pending jump to one approval (consumed below, where it is
  // explained). Read here: until it lands, no approvals row takes focus.
  const fleetFocusApprovalKey = useStore((s) => s.fleetFocusApprovalKey);
  const setFleetFocusApprovalKey = useStore((s) => s.setFleetFocusApprovalKey);
  const focusActiveItem = useCallback(() => {
    if (tab === 'fleet' && rovingKeys.length > 0) {
      const review = visibleReview.find((entry) => reviewRowKey(entry.workspaceId) === focusedKey);
      const el = !focusedKey ? null : review
        ? listRef.current?.querySelector<HTMLElement>(`[data-fleet-review-row][data-workspace-id="${attr(review.workspaceId)}"]`)
        : listRef.current?.querySelector<HTMLElement>(`[data-fleet-key="${attr(focusedKey)}"]`);
      if (el) { el.focus(); return true; }
    } else if (tab === 'approvals' && inbox.length > 0 && !fleetFocusApprovalKey) {
      const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[role=option]');
      const el = rows && rows[inboxIdx];
      if (el) { el.focus(); return true; }
    } else if (tab === 'remote' && remoteInbox.length > 0) {
      const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[role=option]');
      const el = rows && rows[remoteIdx];
      if (el) { el.focus(); return true; }
    }
    return false;
  }, [tab, focusedKey, visibleReview, inboxIdx, remoteIdx, rovingKeys.length, inbox.length, remoteInbox.length, fleetFocusApprovalKey]);

  // 마운트 효과([] deps)가 매 포커스 변경마다 재실행되지 않으면서도 최신 상태를
  // 읽도록, 최신 focusActiveItem 클로저를 ref에 보관한다.
  const focusActiveItemRef = useRef(focusActiveItem);
  focusActiveItemRef.current = focusActiveItem;

  // Close the inline editor and hand focus back to the roving row (the row
  // may be gone after a close; then the next row takes the slot).
  const closeEditor = useCallback(() => {
    setEditor(null);
    setReviewEditor(null);
    setHandOutRemove(null);
    requestAnimationFrame(() => { focusActiveItemRef.current(); });
  }, []);
  // The add form closes on Add (the new item takes the selection once main's
  // change push lists it) or on Cancel; focus goes back to the list.
  const closeHandOutForm = useCallback((added?: string) => {
    setHandOutAdding(false);
    if (added) {
      setHandOutExpanded(true);
      setFocusedPaneId(handOutKey(added));
    }
    requestAnimationFrame(() => { focusActiveItemRef.current(); });
  }, []);
  // Hand out… from the card (Enter), its right lane or its ⋮ menu. The card
  // takes focus first, so the popover hands focus back to it.
  const openHandOutPick = useCallback((item: HandOutEntry) => {
    const card = listRef.current?.querySelector<HTMLElement>(`[data-fleet-hand-out="${attr(item.id)}"]`);
    if (!card) return;
    card.focus();
    setFocusedPaneId(handOutKey(item.id));
    setHandOutRemove(null);
    const r = card.getBoundingClientRect();
    // The popover stays inside the sheet (and the window), never over the rail.
    const sheet = panelRef.current?.getBoundingClientRect();
    const bounds = {
      top: Math.max(0, sheet?.top ?? 0),
      left: Math.max(0, sheet?.left ?? 0),
      right: Math.min(window.innerWidth, sheet?.right ?? window.innerWidth),
      bottom: Math.min(window.innerHeight, sheet?.bottom ?? window.innerHeight),
    };
    setHandOutPick({ id: item.id, anchor: { top: r.top, left: r.left, right: r.right, bottom: r.bottom }, bounds });
  }, []);
  const closeHandOutPick = useCallback(() => {
    setHandOutPick(null);
    // A menu or the lane may have held focus; the list takes it back.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body || (panelRef.current?.contains(active) && active.getAttribute('role') !== 'option')) {
        focusActiveItemRef.current();
      }
    });
  }, []);
  const openHandOutRemove = useCallback((item: HandOutEntry) => {
    setFocusedPaneId(handOutKey(item.id));
    setEditor(null);
    setReviewEditor(null);
    setHandOutRemove(item.id);
  }, []);
  // An editor whose pane left the visible rows (closed elsewhere, filtered
  // out, collapsed into Idle) has nothing to act on: drop it.
  useEffect(() => {
    if (editor && !visibleRows.some((row) => row.pane.paneId === editor.paneId)) setEditor(null);
  }, [editor, visibleRows]);
  // Same for a review row that left the queue (an agent resumed, the task
  // closed) — except while its own action is running, which closes it.
  useEffect(() => {
    if (reviewEditor && !visibleReview.some((entry) => entry.workspaceId === reviewEditor.workspaceId)) setReviewEditor(null);
  }, [reviewEditor, visibleReview]);
  // Same for a To hand out item that left the list (handed out, removed).
  useEffect(() => {
    if (handOutRemove && !visibleHandOut.some((item) => item.id === handOutRemove)) setHandOutRemove(null);
  }, [handOutRemove, visibleHandOut]);
  useEffect(() => {
    if (handOutPick && !handOutPickItem) setHandOutPick(null);
  }, [handOutPick, handOutPickItem]);
  // A form whose place is no longer drawn (the section folded, a status
  // filter, the other layout) is closed, so Escape never goes to it.
  useEffect(() => {
    if (handOutAdding && !handOutFormHost) setHandOutAdding(false);
  }, [handOutAdding, handOutFormHost]);

  // A row closes only its own confirm: another row's may be open by now.
  // Focus goes back to the list only when this confirm was the one open.
  const finishReviewEditor = useCallback((workspaceId: string) => {
    if (reviewEditorRef.current?.workspaceId !== workspaceId) return;
    setReviewEditor(null);
    requestAnimationFrame(() => { focusActiveItemRef.current(); });
  }, []);

  const openReviewDiff = useCallback((entry: ReviewQueueEntry) => {
    restoreFocusRef.current = null;
    // worktree:false task: nothing to diff — its result is the folder.
    if (entry.outputDir && !entry.branch) {
      void window.electronAPI.shell.openPath(entry.outputDir).then((result) => {
        if (result?.error === 'NOT_FOUND') useStore.getState().pushToast({ level: 'warn', message: t('terminal.openPathNotFound') });
      });
      setVisible(false);
      return;
    }
    openTaskDiff(entry.taskId, entry.workspaceId, entry.title, entry.ownerWorkspaceId);
    setVisible(false);
  }, [setVisible, t]);
  const jumpToReviewTask = useCallback((entry: ReviewQueueEntry) => {
    focusNotificationTarget(() => useStore.getState(), { workspaceId: entry.workspaceId });
    finishJump();
  }, [finishJump]);
  const openReviewEditor = useCallback((entry: ReviewQueueEntry, kind: ReviewEditorKind) => {
    // One close or PR at a time per task.
    if (reviewBusyKind(entry.workspaceId)) return;
    setFocusedPaneId(reviewRowKey(entry.workspaceId));
    setEditor(null);
    setReviewEditor({ workspaceId: entry.workspaceId, kind });
  }, []);

  // The sidebar's `N to review` link opens Fleet on this section: clear
  // anything that could hide it and select its first row, once.
  // Consumed only once the queue has a row to land on: right after launch
  // the task records and statuses may still be hydrating. A request that
  // never finds a row lapses after a few seconds.
  useEffect(() => {
    if (!fleetFocusReview) return;
    const first = reviewQueue[0];
    if (!first) {
      const timer = window.setTimeout(() => setFleetFocusReview(false), FOCUS_REVIEW_WAIT_MS);
      return () => window.clearTimeout(timer);
    }
    setFleetFocusReview(false);
    setQuery('');
    setFilter('all');
    setFocusedPaneId(reviewRowKey(first.workspaceId));
    requestAnimationFrame(() => {
      listRef.current?.querySelector('[data-fleet-section="review"]')?.scrollIntoView?.({ block: 'nearest' });
      focusActiveItemRef.current();
    });
  }, [fleetFocusReview, reviewQueue, setFleetFocusReview]);

  // The Inbox's jump to one approval: once the approvals tab lists it, select
  // its row (a browser help request) or focus its Plan card. A key that never
  // finds its item lapses after a few seconds without selecting anything; until
  // then no approvals row takes focus (focusActiveItem), so Enter can never
  // approve an unrelated row.
  const planFocusFrameRef = useRef(0);
  const dropApprovalRowFocus = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.hasAttribute('data-inbox-row') && panelRef.current?.contains(active)) panelRef.current.focus();
  }, []);
  useEffect(() => {
    if (!fleetFocusApprovalKey) return undefined;
    const timer = window.setTimeout(() => {
      if (useStore.getState().fleetFocusApprovalKey === fleetFocusApprovalKey) setFleetFocusApprovalKey(null);
    }, FOCUS_REVIEW_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [fleetFocusApprovalKey, setFleetFocusApprovalKey]);
  useEffect(() => {
    if (!fleetFocusApprovalKey || tab !== 'approvals') return;
    const target = parseApprovalFocusKey(fleetFocusApprovalKey);
    if (!target) {
      setFleetFocusApprovalKey(null);
      return;
    }
    if (target.kind === 'help') {
      const idx = inbox.findIndex((item) => item.source === 'browserHelp' && item.requestId === target.id);
      if (idx < 0) {
        // Not listed yet: an approvals row that already holds focus gives it
        // to the panel, so nothing answers it in the meantime.
        dropApprovalRowFocus();
        return;
      }
      setFleetFocusApprovalKey(null);
      setInboxIdx(idx);
      requestAnimationFrame(() => { focusActiveItemRef.current(); });
      return;
    }
    if (!plans.some((p) => p.id === target.id)) {
      dropApprovalRowFocus();
      return;
    }
    setFleetFocusApprovalKey(null);
    cancelAnimationFrame(planFocusFrameRef.current);
    planFocusFrameRef.current = requestAnimationFrame(() => {
      // A newer jump owns focus now.
      if (useStore.getState().fleetFocusApprovalKey !== null) return;
      panelRef.current?.querySelector<HTMLElement>(`[data-plan-id="${attr(target.id)}"]`)?.focus();
    });
  }, [fleetFocusApprovalKey, tab, inbox, plans, setFleetFocusApprovalKey, dropApprovalRowFocus]);
  useEffect(() => () => cancelAnimationFrame(planFocusFrameRef.current), []);


  // An "Open conversation" link: select the task's row (its review row once
  // it is finished, else its pane's row) with nothing hiding it, and open the
  // detail area that shows the conversation. Waits a few seconds for the
  // task records to load.
  const fleetFocusTask = useStore((s) => s.fleetFocusTask);
  const setFleetFocusTask = useStore((s) => s.setFleetFocusTask);
  useEffect(() => {
    if (!fleetFocusTask) return undefined;
    const timer = window.setTimeout(() => {
      if (useStore.getState().fleetFocusTask === fleetFocusTask) setFleetFocusTask(null);
    }, FOCUS_REVIEW_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [fleetFocusTask, setFleetFocusTask]);
  useEffect(() => {
    if (!fleetFocusTask) return;
    const task = findMission(missionsByWorkspace, (item) => item.id === fleetFocusTask);
    if (!task) return;
    setFleetFocusTask(null);
    setTab('fleet');
    setQuery('');
    setFilter('all');
    setDetailOpen(true);
    const ws = task.paneGroupId;
    if (ws && settledIds.has(ws)) setShowSettled(true);
    // Resolve against the full list once the filters are clear.
    const review = ws ? reviewQueue.find((entry) => entry.workspaceId === ws) : undefined;
    const localRow = (row: FleetRow) => !row.pane.remote && row.pane.workspaceId === ws;
    const paneRow = ws ? [...groups.needsYou, ...groups.running].find(localRow) : undefined;
    const finishedRow = ws && !review && !paneRow ? groups.finished.find(localRow) : undefined;
    const idleRow = ws && !review && !paneRow && !finishedRow ? groups.idle.find(localRow) : undefined;
    const key = review ? reviewRowKey(review.workspaceId) : (paneRow ?? finishedRow ?? idleRow)?.pane.paneId ?? null;
    if (key) {
      // The row is this computer's: open its device fold. Grouped by device,
      // only that one: the status list's fold is what every other device
      // follows until toggled, so opening it would open theirs as well.
      const grouped = fleetLayout === 'list' && fleetGroupBy === 'device';
      if (finishedRow) {
        if (!grouped) setFinishedExpanded(true);
        setDeviceFold(deviceFoldKey('finished', LOCAL_PC_ID), true);
      }
      if (idleRow) {
        if (!grouped) setFleetIdleExpanded(true);
        setDeviceFold(deviceFoldKey('idle', LOCAL_PC_ID), true);
      }
      setPinnedTask(null);
      setFocusedPaneId(key);
    } else {
      // Nothing on the list: keep today's selection and show the task.
      const at = focusedKey ?? null;
      setFocusedPaneId(at);
      setPinnedTask({ taskId: task.id, atKey: at });
    }
    requestAnimationFrame(() => {
      if (key) listRef.current?.querySelector(`[data-fleet-key="${attr(key)}"], [data-fleet-review-row][data-workspace-id="${attr(ws ?? '')}"]`)
        ?.scrollIntoView?.({ block: 'nearest' });
      focusActiveItemRef.current();
    });
  }, [fleetFocusTask, missionsByWorkspace, groups, reviewQueue, settledIds, focusedKey, setFleetFocusTask, setTab, setFleetIdleExpanded,
    setFinishedExpanded, setDeviceFold, fleetLayout, fleetGroupBy]);


  // The ⋮ menu that is open, if any (its close function), so Escape closes the
  // menu rather than the overlay.
  const closeRowMenuRef = useRef<(() => void) | null>(null);
  const onRowMenuOpenChange = useCallback((close: (() => void) | null) => {
    closeRowMenuRef.current = close;
  }, []);
  // Verb availability needs live signals the row itself does not carry.
  // The listed maps are dependencies so verbs re-derive when they change.
  const verbsFor = useCallback(
    (pane: FleetPane) => fleetRowVerbsFromState(pane, useStore.getState()),
    [workspaces, surfacePendingQuestion, hookRunningByPtyId, commandRunningByPtyId, surfaceAgent],
  );
  const openEditor = useCallback((pane: FleetPane, kind: FleetEditorKind) => {
    setFocusedPaneId(pane.paneId);
    setEditor({ paneId: pane.paneId, kind });
  }, []);

  // 닫힐 때 포커스를 되돌릴 대상(열기 트리거 시점의 activeElement)을 담아두는 ref.
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // 상시 크롬 전환: 열림(마운트) 시 딱 한 번 현재 항목으로 포커스를 당긴다. 예전엔
  // 여기서 panelRef에만 포커스를 줬는데, 아래 로빙 효과의 "포커스가 이미 패널 안"
  // 가드가 rAF 콜백보다 먼저 동기 실행돼 거짓이라 즉시 return → 어떤 카드에도 실제
  // DOM 포커스가 안 걸리고, 카드가 하나뿐이면 화살표 클램프로 인덱스가 안 바뀌어
  // 로빙이 영영 안 살아나는 레이스가 있었다. 이제 실제 카드/행에 직접 포커스하고,
  // 항목이 하나도 없을 때만 패널 컨테이너로 폴백한다. 모달과 달리 그 뒤로는 절대
  // 포커스를 강탈하지 않는다(아래 로빙 효과가 "이미 패널 안"일 때만 이동).
  //
  // 닫힘(Esc/닫기 버튼/Ctrl+Shift+A) 시엔 포커스가 있던 요소가 사라지며 브라우저가
  // 포커스를 body로 되돌린다. 이를 막기 위해 마운트 시점(아직 아래 rAF가 포커스를
  // 뺏기 전 = 열기 트리거 직후의 activeElement)을 저장해뒀다가 언마운트에서 복원한다.
  useEffect(() => {
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => {
      if (!focusActiveItemRef.current()) panelRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      // 열기 시점 요소가 아직 문서에 살아있으면 포커스를 되돌린다(예: 타이핑 중이던
      // 페인의 xterm textarea). 그새 사라졌으면 억지로 옮기지 않고 브라우저 기본
      // (body)에 맡긴다.
      const el = restoreFocusRef.current;
      if (el && el.isConnected) el.focus();
    };
  }, []);


  // 로빙 포커스: 화살표 이동에 맞춰 DOM 포커스가 카드/행을 따라가고 보조기술이
  // 선택을 읽어주도록 한다. 단 상시 크롬이므로 포커스가 "이미 패널 안"일 때만
  // 이동한다 — 사용자가 다른 페인에서 타이핑 중일 때 리렌더가 포커스를 뺏으면
  // 안 된다(모달 트랩과의 결정적 차이). 포커스가 밖이면 아무것도 하지 않는다.
  useEffect(() => {
    const panel = panelRef.current;
    const active = document.activeElement;
    if (!panel || !panel.contains(active)) return;
    // Search, filters and tabs retain focus while the results change.
    if (active !== panel && (!(active instanceof HTMLElement) || active.getAttribute('role') !== 'option')) return;
    const raf = requestAnimationFrame(() => {
      // A kept-open jump, or an inline confirm taking focus, may have moved
      // it since this frame was queued: only a row or the panel gives it up.
      const now = document.activeElement;
      if (panel.contains(now) && (now === panel || (now instanceof HTMLElement && now.getAttribute('role') === 'option'))) focusActiveItem();
    });
    return () => cancelAnimationFrame(raf);
  }, [focusActiveItem]);

  // A row that changes section is a new element: when the one holding focus
  // moves, focus follows it instead of falling to the page.
  const focusInsideRef = useRef(false);
  useEffect(() => {
    if (!focusInsideRef.current) return undefined;
    // A frame later, so a deliberate move queued this render (the sidebar's
    // review request) lands first; only a focus that is still lost is taken.
    const raf = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!focusInsideRef.current || (active && active !== document.body)) return;
      focusActiveItemRef.current();
    });
    return () => cancelAnimationFrame(raf);
  }, [rovingKeys]);

  // Move the list selection; a deliberate move opens the detail area.
  const selectKey = useCallback((key: string | null) => {
    setFocusedPaneId(key);
    setExplicitTicket(key?.startsWith('ticket:') ? key.slice('ticket:'.length) : null);
    if (key) setDetailOpen(true);
  }, []);

  // Keyboard (상시 크롬 재설계): 모달 시절의 전역 window 캡처 리스너 + Tab 트랩을
  // 걷어냈다. 대신 이 핸들러는 패널 DOM에 onKeyDownCapture로 붙어 "포커스가 패널
  // 안에 있을 때만" 발동한다 — 다른 페인의 xterm에 포커스가 있으면 아무 키도
  // 가로채지 않으므로 화면 전체를 가두지 않는다. Tab은 더 이상 붙잡지 않는다:
  // 네이티브 Tab이 role=listbox 관례(로빙 tabindex, 화살표=내부 이동, Tab=위젯
  // 진입/이탈)대로 포커스를 패널 밖 다른 페인으로 내보낼 수 있다. Esc는 포커스가
  // 패널 안일 때 크롬을 닫는다. Ctrl+Shift+A 토글은 useKeyboard 전역 핸들러 담당.
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        // Innermost first: an open ⋮ menu, a row editor, the detail area,
        // another tab, then Fleet itself.
        if (closeRowMenuRef.current) closeRowMenuRef.current();
        else if (handOutPick) closeHandOutPick();
        else if (editor || reviewEditor || handOutRemove) closeEditor();
        else if (handOutAdding) closeHandOutForm();
        else if (detailOpen && tab === 'fleet') setDetailOpen(false);
        else if (tab !== 'fleet') setTab('fleet');
        else setVisible(false);
        return;
      }
      // Keys typed in the Hand out… popover are its own.
      if (handOutPick) return;
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target);
      // `/` finds — never while typing.
      if (plain && e.key === '/') {
        e.preventDefault();
        if (tab !== 'fleet') setTab('fleet');
        requestAnimationFrame(() => panelRef.current?.querySelector<HTMLInputElement>('input[type=search]')?.focus());
        return;
      }
      // Approvals tab: Enter approves the focused row (guard #5 — non-critical
      // only), Backspace/Delete denies it (always safe). Both swallowed so the
      // keystroke never leaks to the background xterm. A critical MCP row's
      // Enter is a deliberate no-op: granting a critical capability requires an
      // explicit click / Tab-to-Approve, never a blind keyboard grant.
      //
      // The roving shortcuts fire ONLY when the inbox ROW itself (role=option)
      // holds focus. If the user has Tab-focused a dialog <button> (a row's
      // Deny / Approve, or a tab button), we must NOT intercept: native button
      // activation owns Enter/Space there. Otherwise the capture-phase Enter
      // would approve the focused ROW even when the user pressed Enter on the
      // Deny button (opposite of intent — codex P1), and a critical row's
      // explicit keyboard Approve (the sanctioned path per guard #5) would be
      // unreachable because the critical-row no-op swallows Enter first.
      const active = document.activeElement;
      // 행 단축키(Enter=승인, Backspace/Delete=거부/dismiss)는 role=option 행 자체에
      // 포커스가 있을 때만 발동한다. 예전엔 <button>만 예외 처리했는데, Tab 트랩을
      // 걷어내며 A2A 행의 auto-approve 체크박스(input)도 키보드 포커스를 받게 됐다.
      // 체크박스에 포커스가 있을 때 Enter/Backspace/Delete가 행 승인/거부로 오발화하면
      // 신뢰경계 위반이다 — 그래서 버튼·체크박스 등 어떤 인터랙티브 컨트롤이든 행
      // 자신이 아니면 가로채지 않고 네이티브 활성화(체크박스 토글, 버튼 클릭)에 맡긴다.
      const onOptionRow =
        active instanceof HTMLElement && active.getAttribute('role') === 'option' &&
        !!panelRef.current?.contains(active);
      // Space shows or hides the detail area. Rows are buttons, so Space would
      // otherwise click — and jump away. A Finished or Idle fold has no
      // details: Space there clicks it, which toggles the fold.
      const onFold = active instanceof HTMLElement && active.matches('[data-fleet-finished-toggle], [data-fleet-idle-toggle]');
      if (tab === 'fleet' && onOptionRow && !onFold && e.key === ' ' && plain) {
        e.preventDefault();
        e.stopPropagation();
        if (focusedTicket) setExplicitTicket(focusedTicket.id);
        setDetailOpen((open) => !open);
        return;
      }
      // While the Inbox's jump to one approval is pending, the selected row
      // is not the one named: its keys answer nothing until the jump lands.
      if (tab === 'approvals' && inbox.length > 0 && onOptionRow && fleetFocusApprovalKey && (e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Delete')) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (tab === 'approvals' && inbox.length > 0 && onOptionRow) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          const it = inbox[inboxIdx];
          if (it && !(it.source === 'mcp' && it.isCritical)) {
            resolveInboxItem(it, true);
          }
          return;
        }
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          e.stopPropagation();
          const it = inbox[inboxIdx];
          if (it) resolveInboxItem(it, false);
          return;
        }
      }
      // Remote tab: read-only, so no Enter action — Backspace/Delete dismisses the
      // focused card (mirrors approvals' deny-key path; same onOptionRow guard so a
      // Tab-focused dismiss <button> / checkbox keeps native activation).
      if (tab === 'remote' && remoteInbox.length > 0 && onOptionRow) {
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          e.stopPropagation();
          const it = remoteInbox[remoteIdx];
          if (it) dismissRemoteItem(it.recordId);
          return;
        }
      }

      // Shift+F10 / the Menu key open the focused row's ⋮ menu (its trigger
      // is pointer-only, out of the listbox's tree).
      if (tab === 'fleet' && onOptionRow && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))
        && !e.ctrlKey && !e.metaKey && !e.altKey && active instanceof HTMLElement) {
        const trigger = active.closest('.wmux-fleet-row')?.querySelector<HTMLButtonElement>('[data-fleet-row-trigger]');
        if (trigger) {
          e.preventDefault();
          e.stopPropagation();
          trigger.click();
          return;
        }
      }

      // Review row verbs: d diff, p PR (open or create), j jump, Backspace
      // close. Enter/Space stay native (the row's click opens the diff).
      // Only on the row itself — never while its confirm or a ⋮ menu is open.
      const onReviewRow = !!focusedReview && active instanceof HTMLElement
        && active.hasAttribute('data-fleet-review-row') && active.dataset.workspaceId === focusedReview.workspaceId;
      if (tab === 'fleet' && onReviewRow && focusedReview && !reviewEditor && !closeRowMenuRef.current
        && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target)) {
        const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        if (key === 'd' || key === 'p' || key === 'j' || key === 'Backspace') {
          e.preventDefault();
          e.stopPropagation();
          if (key === 'd') openReviewDiff(focusedReview);
          else if (key === 'p') reviewPrVerb(focusedReview, openReviewEditor);
          else if (key === 'j') jumpToReviewTask(focusedReview);
          else openReviewEditor(focusedReview, 'close');
          return;
        }
      }

      // Fleet row verbs on the focused row: m message, s stash, l label, r role,
      // Backspace close. Only when the row itself holds focus — never while
      // typing in an input, textarea or contenteditable.
      if (tab === 'fleet' && onOptionRow && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target)) {
        const row = visibleRows.find((r) => r.pane.paneId === focusedKey);
        const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
        // a — open the Approvals tab on the request waiting on this agent's
        // workspace (else on the list as it is). It never approves: the row
        // does not show the request text and several may be waiting, so the
        // user reads the row and approves it there (rowApprovalIndex).
        if (row && key === 'a') {
          e.preventDefault();
          e.stopPropagation();
          const idx = rowApprovalIndex(inbox, row.pane.workspaceId);
          if (idx >= 0) setInboxIdx(idx);
          setTab('approvals');
          const ptyId = fleetTargetPtyId(row.pane);
          // The focused row unmounts with the tab switch; put focus on the row,
          // or on the agent's Plan card — never an unrelated row Enter approves.
          requestAnimationFrame(() => {
            if (idx < 0 && plans.some((p) => p.sessionId === ptyId)) {
              panelRef.current?.querySelector<HTMLElement>(`[data-plan-session="${CSS.escape(ptyId)}"]`)?.focus();
              return;
            }
            focusActiveItemRef.current();
          });
          return;
        }
        if (row && !row.pane.remote && (key === 'm' || key === 's' || key === 'l' || key === 'r' || key === 'Backspace')) {
          e.preventDefault();
          e.stopPropagation();
          if (key === 's') toggleFleetStash(row.pane);
          else if (key === 'l') setEditor({ paneId: row.pane.paneId, kind: 'label' });
          else if (key === 'r') setEditor({ paneId: row.pane.paneId, kind: 'role' });
          else if (key === 'Backspace') {
            if (verbsFor(row.pane).closeEnabled) setEditor({ paneId: row.pane.paneId, kind: 'close' });
          } else if (verbsFor(row.pane).messageEnabled) setEditor({ paneId: row.pane.paneId, kind: 'message' });
          return;
        }
      }

      const isArrow =
        e.key === 'ArrowDown' || e.key === 'ArrowUp' ||
        e.key === 'ArrowLeft' || e.key === 'ArrowRight';
      const isBoundary = e.key === 'Home' || e.key === 'End';
      if ((!isArrow && !isBoundary) || !onOptionRow || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (tab === 'fleet' && grid && rovingKeys.length > 0) {
        // The board: ↑↓ and Home/End in a column, ←→ to the neighbouring one.
        const move: BoardMove = e.key === 'Home' ? 'home' : e.key === 'End' ? 'end'
          : e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : e.key === 'ArrowLeft' ? 'left' : 'right';
        selectKey(moveOnBoard(grid, focusedKey ?? null, move));
        return;
      }
      if (tab === 'fleet' && rovingKeys.length > 0) {
        // One list: ↑↓ (and ←→) step through it, Home/End go to its ends.
        const move: ListMove = e.key === 'Home' ? 'home' : e.key === 'End' ? 'end'
          : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? 'up' : 'down';
        selectKey(moveInList(rovingKeys, focusedKey ?? null, move));
        return;
      }
      if (tab === 'approvals' && inbox.length > 0) {
        if (isBoundary) {
          setInboxIdx(e.key === 'Home' ? 0 : inbox.length - 1);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
          setInboxIdx((i) => Math.min(i + 1, inbox.length - 1));
        } else {
          setInboxIdx((i) => Math.max(i - 1, 0));
        }
        return;
      }
      if (tab === 'remote' && remoteInbox.length > 0) {
        if (isBoundary) {
          setRemoteIdx(e.key === 'Home' ? 0 : remoteInbox.length - 1);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
          setRemoteIdx((i) => Math.min(i + 1, remoteInbox.length - 1));
        } else {
          setRemoteIdx((i) => Math.max(i - 1, 0));
        }
      }
    }, [tab, setTab, rovingKeys, grid, inbox, inboxIdx, remoteInbox, remoteIdx, dismissRemoteItem, setVisible,
      editor, reviewEditor, closeEditor, detailOpen, visibleRows, focusedKey, focusedTicket, verbsFor, selectKey,
      focusedReview, openReviewDiff, openReviewEditor, jumpToReviewTask, plans, handOutRemove, handOutAdding, closeHandOutForm,
      handOutPick, closeHandOutPick, fleetFocusApprovalKey]);

  // Summary strip: account usage, the next scheduled run, phones watching.
  // Under the strip: memory pressure, only while it is warning or worse.
  const machineHealth = useMachineHealth();
  // A pane tree's Go to pane: its session is the pane's ptyId.
  const goToTreePane = useCallback((ptyId: string) => {
    if (focusPaneByPtyId(() => useStore.getState(), ptyId)) finishJump();
  }, [finishJump]);
  const usage = useStore((s) => (s.anthropicUsageEnabled ? s.anthropicUsage.snapshot : null));
  const scheduleNav = useStore(useShallow(selectScheduleNavSummary));
  const [phones, setPhones] = useState(0);
  useEffect(() => {
    const status = window.electronAPI?.web?.status;
    if (typeof status !== 'function') return undefined;
    let cancelled = false;
    const poll = () => { status().then((info) => { if (!cancelled) setPhones(info.running ? info.clients ?? 0 : 0); }, () => undefined); };
    poll();
    const id = window.setInterval(poll, 10_000);
    return () => { cancelled = true; window.clearInterval(id); };
  }, []);
  // No agents (`empty`): a call to action, plus the newest finished A2A tasks.
  const recentDone = useMemo(() => (!empty ? [] : Object.values(a2aTasks)
    .filter((task) => task.status.state === 'completed')
    .sort((a, b) => Date.parse(b.status.timestamp ?? '') - Date.parse(a.status.timestamp ?? ''))
    .slice(0, 3)), [a2aTasks, empty]);
  // "+ New agent" opens the same picker as the titlebar +.
  const [pickerAnchor, setPickerAnchor] = useState<{ left: number; top: number } | null>(null);
  const openPicker = (e: React.MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    setPickerAnchor({ left: Math.max(8, Math.min(r.left, window.innerWidth - 216)), top: r.bottom + 4 });
  };

  // Filter chips: each counts its rows and is hidden at zero (unless it is
  // the one pressed). Pressing the pressed chip shows everything again.
  // The Needs you count, announced politely once it moves after Fleet opened.
  const needsYouCount = groups.needsYou.length + decisionTickets.length;
  const [liveNeedsYou, setLiveNeedsYou] = useState<number | null>(null);
  const firstNeedsYou = useRef(needsYouCount);
  useEffect(() => {
    if (liveNeedsYou === null && needsYouCount === firstNeedsYou.current) return;
    setLiveNeedsYou(needsYouCount);
  }, [needsYouCount, liveNeedsYou]);
  // Needs you counts the same two arrays its section head draws.
  const filters: { id: Exclude<FleetFilter, 'all'>; label: string; count: number }[] = [
    { id: 'attention', label: t('fleet.section.needsYou'), count: needsYouCount },
    { id: 'running', label: t('fleet.section.running'), count: groups.running.length },
    { id: 'finished', label: t('fleet.filter.finished'), count: groups.finished.length },
    { id: 'idle', label: t('workspace.agentIdle'), count: groups.idle.length },
    { id: 'handOut', label: t('fleet.handOut.title'), count: handOutItems.length },
    { id: 'tickets', label: t('fleet.filter.tickets'), count: tickets.length },
  ];
  const nextRun = scheduleNav.nextRunAt !== null && scheduleNav.nextRunAt > now ? scheduleNav.nextRunAt : null;
  const chips = visibleChips([
    { id: 'approvals', count: inbox.length + plans.length },
    // Nothing waits, but dialogs were answered: the way to their history.
    { id: 'answered', count: inbox.length + plans.length === 0 ? answered.length : 0 },
    { id: 'lan', count: remoteInbox.length },
    { id: 'usage', text: usage ? t('fleetBoard.usage', { windows: usageWindowsText(usage) }) : '' },
    { id: 'next', text: nextRun !== null ? t('fleetBoard.nextSchedule', { time: formatNextShort(nextRun, now) }) : '' },
    { id: 'phones', count: phones },
  ]);
  // With no agents the page is a call to action, but waiting approvals and
  // LAN messages still need their way in.
  const stripChips = empty ? chips.filter((c) => c.id === 'approvals' || c.id === 'answered' || c.id === 'lan') : chips;
  const chipLabel = (chip: BoardChip): string => {
    if (chip.text) return chip.text;
    if (chip.id === 'approvals') return t('fleetBoard.approvals', { count: chip.count ?? 0 });
    if (chip.id === 'answered') return t('fleetBoard.answered', { count: chip.count ?? 0 });
    if (chip.id === 'lan') return t('fleetBoard.lan', { count: chip.count ?? 0 });
    return t('fleetBoard.phones', { count: chip.count ?? 0 });
  };

  const finishedSummaryOf = (rows: FleetRow[]) => {
    const newest = finishedNewestMs(rows);
    return newest !== undefined && newest >= IDLE_SHOW_AFTER_MS
      ? t('fleet.section.finishedNewest', { count: rows.length, age: formatIdle(newest) })
      : t('fleet.section.finished', { count: rows.length });
  };
  const idleSummaryOf = (rows: FleetRow[]) => {
    const oldest = idleOldestMs(rows);
    return oldest !== undefined && oldest >= IDLE_SHOW_AFTER_MS
      ? t('fleet.section.idleOldest', { count: rows.length, age: formatIdle(oldest) })
      : t('fleet.section.idle', { count: rows.length });
  };

  // Tickets: who holds one, and where a ticket's jump lands.
  const workspaceName = useCallback((id: string) => workspaces.find((w) => w.id === id)?.name ?? '', [workspaces]);
  const assigneeOf = (ticket: FleetTicket) => [workspaceName(ticket.workspaceId) || ticket.workspaceName || t('fleet.ticket.unknownWorkspace'), ticket.agent]
    .filter(Boolean).join(' · ');
  const agentPanesByWorkspace = useMemo(() => {
    const out = new Map<string, number>();
    for (const p of panes) if (!p.remote && p.agentName) out.set(p.workspaceId, (out.get(p.workspaceId) ?? 0) + 1);
    return out;
  }, [panes]);
  const paneOfTicket = (ticket: { workspaceId: string; paneId?: string }) => panes.find((p) => !p.remote && p.workspaceId === ticket.workspaceId
    && (!ticket.paneId || p.paneId === ticket.paneId));
  const selectTicket = useCallback((ticket: FleetTicket) => {
    const key = ticketKey(ticket.id);
    setDetailOpen((open) => (focusedKey === key ? !open : true));
    setFocusedPaneId(key);
    setExplicitTicket(ticket.id);
  }, [focusedKey]);
  const jumpToTicket = (ticket: FleetTicket) => {
    const at = ticket.sentFrom ?? ticket;
    const pane = paneOfTicket(at);
    if (pane) { jump(pane); return; }
    focusNotificationTarget(() => useStore.getState(), { workspaceId: at.workspaceId });
    finishJump();
  };
  // A ticket's decision card waits in its workspace's decision slot.
  const openTicketDecision = (ticket: FleetTicket) => {
    focusNotificationTarget(() => useStore.getState(), { workspaceId: (ticket.sentFrom ?? ticket).workspaceId });
    finishJump();
  };

  // Check opens the row's detail where the error is, in place.
  const inspect = useCallback((card: FleetPane) => {
    setFocusedPaneId(card.paneId);
    setExplicitTicket(null);
    setDetailOpen(true);
  }, []);
  const openApprovalFor = (pane: FleetPane) => {
    const idx = rowApprovalIndex(inbox, pane.workspaceId);
    if (idx >= 0) setInboxIdx(idx);
    setTab('approvals');
    const ptyId = fleetTargetPtyId(pane);
    requestAnimationFrame(() => {
      // Waiting on a plan, not on an inbox row: focus its card, never an
      // unrelated row that Enter would approve.
      if (idx < 0 && plans.some((p) => p.sessionId === ptyId)) {
        panelRef.current?.querySelector<HTMLElement>(`[data-plan-session="${CSS.escape(ptyId)}"]`)?.focus();
        return;
      }
      focusActiveItemRef.current();
    });
  };

  const renderRow = (row: FleetRow) => renderRowAt(row, {});
  // Grouped by device: a Needs you row names its device in words (so not
  // again as the "@host" glyph); a row under its own device's head does not
  // repeat it at all.
  const renderNamedRow = (row: FleetRow) => {
    const device = fleetRowDevice(row.pane, { hosts: deviceHosts, remoteWorkspaces });
    return renderRowAt(row, { device: device.id === LOCAL_PC_ID ? t('pcRail.thisComputer') : device.label, hideHost: true });
  };
  const renderDeviceRow = (row: FleetRow) => renderRowAt(row, { hideHost: true });
  const renderRowAt = (row: FleetRow, place: { device?: string; hideHost?: boolean }) => {
    const card = row.pane;
    const ticket = card.remote ? undefined : openTicketFor(tickets, card.workspaceId, card.paneId, agentPanesByWorkspace.get(card.workspaceId) ?? 0);
    const focused = card.paneId === focusedKey;
    return (
      <div key={`${card.workspaceId}:${card.paneId}:${card.surfaceId}`} role="presentation" className="wmux-fleet-row">
        <FleetCard
          card={card}
          row={row}
          ticketTitle={ticket?.title || undefined}
          ticketLine={ticket ? handOutTicketLine(ticket, t) : undefined}
          changed={(row.section === 'needsYou' || row.section === 'finished') && fleetChangedSinceSeen(fleetLastSeen, card.ptyId, card.agentStatus, surfacePendingQuestion[fleetTargetPtyId(card)])}
          focused={focused}
          onJump={jump}
          onInspect={inspect}
          errorLine={errorLines[card.paneId]}
          onFocus={() => setFocusedPaneId(card.paneId)}
          resource={card.ptyId ? resources[card.ptyId] : undefined}
          device={place.device}
          hideHost={place.hideHost}
          cacheWarmUntil={cacheWarmUntil.get(row)}
          now={cacheWarmUntil.has(row) ? now : undefined}
          stoppedBy={surfaceStoppedBy[fleetTargetPtyId(card)]}
        />
        {/* Pointer twin of Space: out of the listbox's tree. */}
        <button type="button" className="wmux-fleet-row-detail" tabIndex={-1} aria-hidden="true" data-fleet-detail-toggle
          aria-expanded={focused && detailOpen} aria-controls="fleet-detail"
          title={t('fleet.inspect.toggle')} aria-label={t('fleet.inspect.toggle')}
          onClick={() => { setDetailOpen((open) => (focused ? !open : true)); setFocusedPaneId(card.paneId); }}>
          <IconChevron size={12} />
        </button>
        <FleetRowMenu pane={card} verbs={verbsFor(card)} onJump={jump}
          onEdit={openEditor} onMenuOpenChange={onRowMenuOpenChange} />
        {editor?.paneId === card.paneId && <FleetRowEditor pane={card} kind={editor.kind} onDone={closeEditor} />}
      </div>
    );
  };
  const renderTicket = (ticket: FleetTicket) => (
    <div key={`ticket:${ticket.id}`} role="presentation" className="wmux-fleet-row">
      <TicketRow
        ticket={ticket}
        assignee={assigneeOf(ticket)}
        focused={ticketKey(ticket.id) === focusedKey}
        now={now}
        onFocus={() => setFocusedPaneId(ticketKey(ticket.id))}
        onSelect={selectTicket}
        onJump={jumpToTicket}
        t={t}
      />
    </div>
  );
  const renderReview = (entry: ReviewQueueEntry) => (
    <FleetReviewRow
      key={reviewRowKey(entry.workspaceId)}
      entry={entry}
      now={now}
      focused={reviewRowKey(entry.workspaceId) === focusedKey}
      onFocus={() => setFocusedPaneId(reviewRowKey(entry.workspaceId))}
      onOpenDiff={openReviewDiff}
      onJump={jumpToReviewTask}
      onEdit={openReviewEditor}
      onMenuOpenChange={onRowMenuOpenChange}
      editor={reviewEditor?.workspaceId === entry.workspaceId ? reviewEditor.kind : undefined}
      onEditorDone={finishReviewEditor}
    />
  );
  const renderHandOut = (item: HandOutEntry, layout: 'list' | 'board') => (
    <div key={handOutKey(item.id)} role="presentation" className="wmux-fleet-row group">
      <HandOutCard
        item={item}
        layout={layout}
        focused={handOutKey(item.id) === focusedKey}
        now={now}
        workspaceName={workspaceName}
        onFocus={() => setFocusedPaneId(handOutKey(item.id))}
        onHandOut={openHandOutPick}
        onRemove={openHandOutRemove}
        t={t}
      />
      <HandOutLaneButton item={item} layout={layout} shown={handOutKey(item.id) === focusedKey || handOutPick?.id === item.id}
        onHandOut={openHandOutPick} t={t} />
      <HandOutMenu item={item} onHandOut={openHandOutPick} onRemove={openHandOutRemove} onMenuOpenChange={onRowMenuOpenChange} t={t} />
      {handOutRemove === item.id && <HandOutRemoveConfirm item={item} onDone={closeEditor} t={t} />}
    </div>
  );
  const handOutForm = <HandOutAddForm key="hand-out-form" folders={handOutFolders} onDone={closeHandOutForm} t={t} />;
  // The list's "Add a task…": a row ending the open section, or the quiet
  // action on the zero row (the board column's +).
  const handOutAdd = (inline: boolean) => (
    <button
      key="hand-out:add"
      type="button"
      role="option"
      aria-selected={focusedKey === HAND_OUT_ADD_KEY}
      tabIndex={focusedKey === HAND_OUT_ADD_KEY ? 0 : -1}
      className={`flex items-center gap-1.5 text-left text-[12px] font-normal text-[var(--text-sub)] outline-none hover:bg-[var(--hover-fill)] hover:text-[var(--text-main)] aria-selected:bg-[var(--hover-fill)] focus-visible:![outline:2px_solid_var(--accent)] focus-visible:![outline-offset:-2px] ${inline ? 'min-h-[24px] px-1.5 rounded-[6px]' : 'w-full min-h-[32px] px-2 rounded-[8px]'}`}
      data-fleet-hand-out-add-row
      data-fleet-key={HAND_OUT_ADD_KEY}
      onFocus={() => setFocusedPaneId(HAND_OUT_ADD_KEY)}
      onClick={() => setHandOutAdding(true)}
    >
      {!inline && <IconPlus size={12} />}
      <span>{t('fleet.handOut.addRow')}</span>
    </button>
  );
  // The list's To hand out section, after Idle: folded like Idle, and drawn
  // at zero too (one row with "Add a task…"), the default layout's way in.
  const handOutSection = [
    ...(visibleHandOut.length > 0 ? [handOutToggleShown ? (
      <button
        key="section:handOut"
        type="button"
        role="option"
        aria-selected={focusedKey === HAND_OUT_TOGGLE_KEY}
        aria-expanded={handOutShown}
        tabIndex={focusedKey === HAND_OUT_TOGGLE_KEY ? 0 : -1}
        className="wmux-fleet-idle-toggle"
        data-fleet-section="handOut"
        data-fleet-hand-out-toggle
        data-fleet-key={HAND_OUT_TOGGLE_KEY}
        onFocus={() => setFocusedPaneId(HAND_OUT_TOGGLE_KEY)}
        onClick={() => setHandOutExpanded(!handOutExpanded)}
      >
        <span className="wmux-fleet-idle-chevron" aria-hidden="true"><IconChevron size={12} /></span>
        <span>{t('fleet.handOut.section', { count: visibleHandOut.length })}</span>
      </button>
    ) : (
      <div key="section:handOut" role="presentation" className="wmux-fleet-section-header" data-fleet-section="handOut">
        {t('fleet.handOut.section', { count: visibleHandOut.length })}
      </div>
    )] : handOutZeroShown ? [(
      <div key="section:handOut" role="presentation" className="wmux-fleet-section-header" data-fleet-section="handOut" data-fleet-hand-out-zero>
        <span>{t('fleet.handOut.title')}</span>
        {!handOutAdding && handOutAdd(true)}
      </div>
    )] : []),
    ...(handOutShown ? visibleHandOut.map((item) => renderHandOut(item, 'list')) : []),
    ...(handOutListOpen && handOutAdding ? [handOutForm] : []),
    ...(handOutAddRowShown && !handOutZeroShown ? [handOutAdd(false)] : []),
  ];
  const renderBoardItem = (item: BoardItem) => (item.kind === 'pane' ? renderRow(item.row)
    : item.kind === 'ticket' ? renderTicket(item.ticket)
    : item.kind === 'handOut' ? renderHandOut(item.item, 'board') : renderReview(item.entry));
  // One board column: a head (its chip's word, a dot and the count) over its
  // cards. No dead gauges: an empty column is not drawn — except To hand out,
  // whose head is the way to add to it (while no status filter hides it).
  const renderColumn = (column: BoardColumn) => {
    const items = boardColumns?.[column] ?? [];
    const keepEmpty = column === 'handOut' && (filter === 'all' || filter === 'handOut');
    if (items.length === 0 && !keepEmpty) return null;
    const label = t(BOARD_HEAD_KEY[column]);
    return (
      <section key={column} role="group" aria-label={label} className="wmux-fleet-board-col" data-board-column={column}>
        <div role="presentation" className="wmux-fleet-board-head" data-fleet-section={column}>
          {column === 'handOut' ? <HandOutRing />
            : column !== 'idle' && <span className={`wmux-board-col-dot is-${column === 'finished' ? 'review' : column}`} aria-hidden="true" />}
          <span>{label}</span>
          <span className="wmux-board-col-count">{items.length}</span>
          {column === 'handOut' && (
            <button type="button" className="ml-auto grid place-items-center w-[26px] h-[26px] rounded-[6px] text-[var(--text-sub)] hover:bg-[var(--hover-fill)] hover:text-[var(--text-main)]"
              title={t('fleet.handOut.add')} aria-label={t('fleet.handOut.add')} aria-expanded={handOutAdding}
              onClick={() => setHandOutAdding(true)} data-fleet-hand-out-add>
              <IconPlus size={14} />
            </button>
          )}
        </div>
        <div role="presentation" className="wmux-fleet-board-cards">
          {column === 'handOut' && handOutAdding && handOutForm}
          {items.map(renderBoardItem)}
        </div>
      </section>
    );
  };
  const sectionHead = (id: 'needsYou' | 'reports' | 'review' | 'running', count: number) => (
    <div key={`section:${id}`} role="presentation" className="wmux-fleet-section-header" data-fleet-section={id}>
      <span className={`wmux-board-col-dot is-${id}`} aria-hidden="true" />
      <span>{t(`fleet.section.${id}`)}</span>
      <span className="wmux-board-col-count">{count}</span>
    </div>
  );

  // A folded "Finished N" / "Idle N" row that expands, or a plain head while
  // a search or a filter forces its rows open.
  const foldRow = (kind: 'finished' | 'idle', key: string, rows: FleetRow[], open: boolean, forced: boolean,
    onToggle: () => void) => {
    const summary = kind === 'finished' ? finishedSummaryOf(rows) : idleSummaryOf(rows);
    const reactKey = `section:${kind}`;
    return forced ? (
      <div key={reactKey} role="presentation" className="wmux-fleet-section-header" data-fleet-section={kind}>{summary}</div>
    ) : (
      <button
        key={reactKey}
        type="button"
        role="option"
        aria-selected={focusedKey === key}
        aria-expanded={open}
        tabIndex={focusedKey === key ? 0 : -1}
        className="wmux-fleet-idle-toggle"
        data-fleet-section={kind}
        data-fleet-finished-toggle={kind === 'finished' || undefined}
        data-fleet-idle-toggle={kind === 'idle' || undefined}
        data-fleet-key={key}
        onFocus={() => setFocusedPaneId(key)}
        onClick={onToggle}
      >
        <span className="wmux-fleet-idle-chevron" aria-hidden="true"><IconChevron size={12} /></span>
        <span>{summary}</span>
      </button>
    );
  };
  // A device's head: a status dot (grey, or a hollow ring once the PC is
  // out of reach), its name, its state and its running count, then on the
  // right its Finished and Idle folds as buttons ("Idle 2 folded"). Needs you
  // rows are not counted here: Needs you is their one count. A disconnected
  // PC lists no rows; a note says what it last had.
  const deviceFoldButton = (kind: 'finished' | 'idle', device: FleetDeviceGroup) => {
    const rows = device[kind];
    if (rows.length === 0) return null;
    const summary = t(kind === 'finished' ? 'fleet.section.finished' : 'fleet.section.idle', { count: rows.length });
    if (kind === 'finished' ? finishedForced : idleForced) return <span className="wmux-fleet-device-fold is-static">{summary}</span>;
    const key = deviceToggleKey(kind, device.id);
    const open = deviceFoldOpen(kind, device.id);
    // Named with its device ("office Idle 1 folded"), so two PCs' folds differ.
    const foldId = `${deviceNameId(device.id)}-${kind}`;
    return (
      <button
        type="button"
        role="option"
        id={foldId}
        aria-labelledby={`${deviceNameId(device.id)} ${foldId}`}
        aria-selected={focusedKey === key}
        aria-expanded={open}
        tabIndex={focusedKey === key ? 0 : -1}
        className="wmux-fleet-device-fold"
        data-fleet-section={kind}
        data-fleet-finished-toggle={kind === 'finished' || undefined}
        data-fleet-idle-toggle={kind === 'idle' || undefined}
        data-fleet-key={key}
        onFocus={() => setFocusedPaneId(key)}
        onClick={() => toggleDeviceFold(kind, device.id)}
      >
        <span>{open ? summary : t('fleet.device.folded', { summary })}</span>
        <span className="wmux-fleet-idle-chevron" aria-hidden="true"><IconChevron size={12} /></span>
      </button>
    );
  };
  const deviceHead = (device: FleetDeviceGroup) => {
    const name = device.id === LOCAL_PC_ID ? t('pcRail.thisComputer') : device.label;
    const ago = device.lastSeenAt != null ? Math.max(0, now - device.lastSeenAt) : undefined;
    const aged = ago !== undefined && ago >= IDLE_SHOW_AFTER_MS;
    // 'unknown' and this computer print no state: the rail has not said.
    const state = device.state === 'connected' ? t('pcRail.online')
      : device.state === 'insecure' ? t('pcRail.insecure')
      : device.state === 'disconnected'
        ? (aged ? t('fleet.device.disconnectedAgo', { age: formatIdle(ago) }) : t('fleet.device.disconnected'))
        : device.state === 'needs-repair'
          ? (aged ? t('fleet.device.needsRepairAgo', { age: formatIdle(ago) }) : t('fleet.device.needsRepair'))
          : '';
    const meta = [state, device.running.length > 0 ? t('fleet.device.running', { count: device.running.length }) : '']
      .filter(Boolean).join(' · ');
    const seen = device.lastSeen;
    const repairKey = deviceRepairKey(device.id);
    const note: ReactNode = device.state === 'needs-repair'
      ? renderSentence(t('fleet.device.needsRepairNote'), {
        link: (
          <button
            type="button"
            role="option"
            aria-selected={focusedKey === repairKey}
            tabIndex={focusedKey === repairKey ? 0 : -1}
            className="wmux-fleet-device-link"
            data-fleet-key={repairKey}
            onFocus={() => setFocusedPaneId(repairKey)}
            onClick={() => useStore.getState().setAppRoute('remote')}
          >
            {t('fleet.device.remotePage')}
          </button>
        ),
      })
      : !seen || seen.panes === 0 ? ''
      : seen.neededYou > 0
        ? t(seen.panes === 1 ? 'fleet.device.awayOneNeeded' : 'fleet.device.awayNeeded', { count: seen.panes, needed: seen.neededYou })
        : t(seen.panes === 1 ? 'fleet.device.awayOne' : 'fleet.device.away', { count: seen.panes });
    return [
      <div key={`device:${device.id}`} role="presentation" className="wmux-fleet-section-header wmux-fleet-device-head"
        data-fleet-device-head={device.id} data-device-state={device.state}>
        <span className="wmux-fleet-device-dot" aria-hidden="true" />
        <span className="wmux-fleet-device-name" id={deviceNameId(device.id)}>{name}</span>
        {meta && <span className="wmux-fleet-device-meta">{meta}</span>}
        <span className="wmux-fleet-device-folds">
          {deviceFoldButton('finished', device)}
          {deviceFoldButton('idle', device)}
        </span>
      </div>,
      ...(note ? [<p key={`device-note:${device.id}`} role="presentation" className="wmux-fleet-device-note" data-fleet-device-note={device.id}>{note}</p>] : []),
    ];
  };
  const toggleDeviceFold = (kind: 'finished' | 'idle', deviceId: string) =>
    setDeviceFold(deviceFoldKey(kind, deviceId), !deviceFoldOpen(kind, deviceId));

  const kbd = (keys: string, label: string) => (
    <span className="wmux-board-key"><kbd>{keys}</kbd>{label}</span>
  );

  // What the detail area shows for the selection: a ticket, or the selected
  // agent's recent output and its task's conversation.
  const detailPane = selectedPane?.surfaceType === 'terminal' ? selectedPane : undefined;
  // A full-screen TUI pads its tail with blank lines; start at the first text.
  const previewText = (tails[previewPtyId]?.join('\n') ?? '').replace(/^(?:[ \t]*\n)+/, '');
  const previewLines = useMemo(() => (previewText ? previewText.split('\n') : []), [previewText]);
  const errorIdx = selectedAsk === 'check' && selectedPane?.agentStatus === 'error' ? lastErrorLineIndex(previewLines) : -1;
  // Check lands on the error: the preview scrolls to the marked line.
  const previewRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const pre = previewRef.current;
    const mark = pre?.querySelector<HTMLElement>('[data-fleet-error-line]');
    if (!pre || !mark) return;
    pre.scrollTop = Math.max(0, mark.offsetTop - pre.clientHeight / 2);
  }, [errorIdx, focusedKey, detailOpen]);
  const showDetail = tab === 'fleet' && detailOpen && !empty
    && (focusedTicket !== undefined || detailPane !== undefined || conversationTask !== undefined);
  // A final report counts as viewed once its result was on screen for a
  // ticket the operator chose; it then stays put while selected.
  const onResultShown = useCallback((ticket: FleetTicket) => {
    if (ticket.id !== explicitTicket || focusedPaneId !== ticketKey(ticket.id)) return;
    if (ticketAttention(ticket, seenReports) !== 'report') return;
    setStickyReport(ticket.id);
    setSeenReports((prev) => saveSeenReports({ ...prev, [ticket.id]: ticket.updatedAt }, new Set(tickets.map((tk) => tk.id))));
  }, [explicitTicket, focusedPaneId, seenReports, tickets]);
  useEffect(() => {
    if (stickyReport && focusedPaneId !== ticketKey(stickyReport)) setStickyReport(null);
  }, [stickyReport, focusedPaneId]);

  return (
    // The Fleet rail page: one attention list, the detail area under it.
    <div
      ref={panelRef}
      tabIndex={-1}
      role="region"
      aria-label={t('fleet.title')}
      data-fleet-view
      data-layout={empty ? 'empty' : boardColumns ? 'board' : 'list'}
      onKeyDownCapture={handleKeyDown}
      onFocusCapture={() => { focusInsideRef.current = true; }}
      onBlurCapture={(e) => {
        // Focus leaving for somewhere else (not just a removed row) ends it.
        if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) focusInsideRef.current = false;
      }}
      className="wmux-fleet-panel wmux-board flex flex-col h-full overflow-hidden outline-none"
    >
      {/* Says the Needs you count when it changes (not when Fleet opens). */}
      <span className="sr-only" role="status" aria-live="polite" data-fleet-live>
        {liveNeedsYou === null ? '' : t('fleet.liveNeedsYou', { count: liveNeedsYou })}
      </span>
      <div className="wmux-board-head">
        <h2 className="wmux-board-title">{t('fleet.title')}</h2>
        <span className="flex-1" />
        {tab === 'fleet' && !empty && (
          <>
            <input type="search" className="wmux-board-search" value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder={t('fleet.search')} aria-label={t('fleet.search')}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' && rovingKeys.length > 0) {
                  event.preventDefault();
                  focusActiveItem();
                }
              }} />
            <button type="button" className="wmux-board-btn"
              onClick={() => setFleetSortMode(fleetSortMode === 'attention' ? 'workspace' : 'attention')}
              title={t('fleet.sort.tooltip')} aria-label={t('fleet.sort.tooltip')}>
              {t(fleetSortMode === 'attention' ? 'fleet.sort.attention' : 'fleet.sort.workspace')}
            </button>
          </>
        )}
        {/* The layout is a setting, so it can be chosen before any agent runs. */}
        {tab === 'fleet' && (
          <SegmentedControl
            value={fleetLayout}
            onValueChange={setFleetLayout}
            ariaLabel={t('fleet.layout.label')}
            data-testid="fleet-layout"
            options={[
              { value: 'list', label: t('fleet.layout.list') },
              { value: 'board', label: t('fleet.layout.board') },
            ]}
          />
        )}
        {/* The list only (the board's columns are the statuses), and not
            on the Tickets filter, which lists tickets, not agents. */}
        {tab === 'fleet' && fleetLayout === 'list' && filter !== 'tickets' && (
          <>
          <span className="wmux-fleet-group-label" aria-hidden="true">{t('fleet.groupBy.label')}</span>
          <SegmentedControl
            value={fleetGroupBy}
            onValueChange={setFleetGroupBy}
            ariaLabel={t('fleet.groupBy.label')}
            data-testid="fleet-group-by"
            options={[
              { value: 'status', label: t('fleet.groupBy.status') },
              { value: 'device', label: t('fleet.groupBy.device') },
            ]}
          />
          </>
        )}
        {!empty && (
          <button type="button" className="wmux-board-btn" onClick={openPicker} data-fleet-new-agent>
            <IconPlus size={12} />{t('fleetBoard.newAgent')}
          </button>
        )}
      </div>

      <div className="wmux-board-strip" data-fleet-summary>
        {tab === 'fleet' && !empty && (
          <div className="wmux-fleet-filters" role="group" aria-label={t('fleet.filter.label')}>
            {visibleFilterChips(filters, filter).map((item) => (
              <button key={item.id} type="button" aria-pressed={filter === item.id} data-filter={item.id}
                onClick={() => setFilter(filter === item.id ? 'all' : item.id)}>
                {item.id !== 'idle' && item.id !== 'tickets' && item.id !== 'finished' && item.id !== 'handOut'
                  && <span className={`wmux-board-col-dot is-${item.id === 'attention' ? 'needsYou' : item.id}`} aria-hidden="true" />}
                {item.label}<span>{item.count}</span>
              </button>
            ))}
          </div>
        )}
        {stripChips.map((chip) => {
          const opens = chip.id === 'approvals' || chip.id === 'answered' ? 'approvals' : chip.id === 'lan' ? 'remote' : null;
          const body = <span>{chipLabel(chip)}</span>;
          return opens ? (
            <button key={chip.id} type="button" className="wmux-board-stat is-action" data-fleet-stat={chip.id}
              aria-pressed={tab === opens} onClick={() => setTab(tab === opens ? 'fleet' : opens)}>{body}</button>
          ) : (
            <span key={chip.id} className="wmux-board-stat" data-fleet-stat={chip.id}>{body}</span>
          );
        })}
        {settledCount > 0 && (
          <button type="button" className="wmux-board-stat is-action" data-fleet-stat="settled"
            aria-pressed={showSettled} onClick={() => setShowSettled((v) => !v)}>
            <span>{t('workspaceSettle.fleetChip', { count: settledCount })}</span>
          </button>
        )}
      </div>
      <MachineHealthLine snapshot={machineHealth} onGoToPane={goToTreePane} />

      <div ref={bodyRef} className="wmux-board-body">
        {tab === 'approvals' || tab === 'remote' ? (
          <div
            className="wmux-board-panel"
            data-fleet-panel={tab}
            onFocus={(e) => setPlanCardFocused(tab === 'approvals' && !!(e.target as HTMLElement).closest('[data-plan-card]'))}
            // Focus leaving the panel (the summary chip, another page) ends it
            // too; a move between a card's own controls does not.
            onBlur={(e) => {
              if (!(e.relatedTarget instanceof HTMLElement && e.relatedTarget.closest('[data-plan-card]'))) setPlanCardFocused(false);
            }}
          >
            <button type="button" className="wmux-board-back" onClick={() => setTab('fleet')} data-fleet-back>
              ← {t('fleetBoard.back')}
            </button>
            {tab === 'approvals' ? (
              <>
                <PlanApprovalList plans={plans} />
                {inbox.length > 0 ? (
                  <ApprovalInboxList items={inbox} focusedIdx={inboxIdx} showSelection={!planCardFocused} onResolve={resolveInboxItem} onNavigate={() => { restoreFocusRef.current = null; }} />
                ) : plans.length === 0 ? (
                  <p className="wmux-board-quiet">{t('fleet.approvals.empty')}</p>
                ) : null}
                <AnsweredApprovals rows={answered} />
                <RecentAutoRuns />
              </>
            ) : remoteInbox.length > 0 ? (
              <RemoteInboxList items={remoteInbox} focusedIdx={remoteIdx} onDismiss={dismissRemoteItem} />
            ) : (
              <p className="wmux-board-quiet">{t('fleet.remote.empty')}</p>
            )}
          </div>
        ) : empty ? (
          <>
            <div className={`wmux-board-empty${visibleHandOut.length > 0 ? ' !pt-12 !pb-6' : ''}`} data-fleet-empty>
              <h3>{t('fleetBoard.empty.title')}</h3>
              <p>{t('fleetBoard.empty.body')}</p>
              <button type="button" className="wmux-board-cta" onClick={openPicker} data-fleet-new-agent>
                <IconPlus size={12} />{t('fleetBoard.newAgent')}
              </button>
              {tickets.length > 0 && (
                <button type="button" className="wmux-board-back" onClick={() => setFilter('tickets')} data-filter="tickets">
                  {t('fleet.filter.tickets')} {tickets.length}
                </button>
              )}
              {recentDone.length > 0 && (
                <ul className="wmux-board-recent" aria-label={t('fleetBoard.recent')}>
                  {recentDone.map((task) => (
                    <li key={task.id}>
                      <span className="truncate"><IconCheck size={12} /> {task.metadata.title}</span>
                      <span>{task.status.timestamp ? formatIdle(Math.max(0, now - Date.parse(task.status.timestamp))) : ''}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {/* Open items stay in reach: a pick can still start a worktree or go to a company. */}
            {visibleHandOut.length > 0 && (boardColumns ? (
              <div ref={listRef} role="listbox" aria-label={t('fleet.handOut.title')}
                className="wmux-fleet-board grid-cols-[minmax(0,380px)]" data-fleet-board>
                {renderColumn('handOut')}
              </div>
            ) : (
              <div ref={listRef} role="listbox" aria-label={t('fleet.handOut.title')} className="wmux-fleet-list">
                {handOutSection}
              </div>
            ))}
          </>
        ) : matchCount === 0 ? (
          <div className="wmux-fleet-empty">
            <p>{filter === 'tickets' && !query.trim() ? t('fleet.ticket.empty') : t('fleet.noMatches')}</p>
            <button type="button" onClick={() => { setQuery(''); setFilter('all'); setShowSettled(true); }}>{t('fleet.resetFilters')}</button>
          </div>
        ) : (
          <>
            {filter !== 'tickets' && filter !== 'handOut' && visibleGroups.needsYou.length === 0 && attentionTickets.length === 0 && visibleReview.length === 0
              && visibleGroups.finished.length === 0 && visibleGroups.running.length === 0 && (
              <p className="wmux-fleet-quiet" aria-hidden="true" data-fleet-all-quiet>{t('fleet.allQuiet')}</p>
            )}
            {boardColumns ? (
              <div ref={listRef} role="listbox" aria-label={t('fleet.title')} className="wmux-fleet-board" data-fleet-board>
                {BOARD_COLUMNS.map(renderColumn)}
              </div>
            ) : (
            <div ref={listRef} role="listbox" aria-label={t('fleet.title')} className="wmux-fleet-list">
              {/* One flat keyed sibling array (headers interleaved), so a row
                  that changes section keeps its DOM node — and its focus. */}
              {filter === 'tickets' ? visibleTickets.map(renderTicket) : [
                ...(visibleGroups.needsYou.length + visibleDecisionTickets.length === 0 ? [] : [
                  sectionHead('needsYou', visibleGroups.needsYou.length + visibleDecisionTickets.length),
                  ...visibleGroups.needsYou.map(byDevice ? renderNamedRow : renderRow),
                  ...visibleDecisionTickets.map(renderTicket),
                ]),
                // Moa's final reports: one marked block, never mixed with pane rows.
                ...(visibleReportTickets.length === 0 ? [] : [
                  sectionHead('reports', visibleReportTickets.length),
                  ...visibleReportTickets.map(renderTicket),
                ]),
                // Ready to review: task-level rows, drawn only when non-empty.
                ...(visibleReview.length === 0 ? [] : [
                  sectionHead('review', visibleReview.length),
                  ...visibleReview.map(renderReview),
                ]),
                // Grouped by device: each device's head (its folds on the
                // right), its running rows, then its open folds' rows.
                // Keyboard order is this order.
                ...(byDevice ? byDevice.devices.flatMap((device) => [
                  ...deviceHead(device),
                  ...device.running.map(renderDeviceRow),
                  ...(deviceFoldOpen('finished', device.id) ? device.finished.map(renderDeviceRow) : []),
                  ...(deviceFoldOpen('idle', device.id) ? device.idle.map(renderDeviceRow) : []),
                ]) : [
                  ...(visibleGroups.finished.length === 0 ? [] : [foldRow('finished', FINISHED_TOGGLE_KEY, visibleGroups.finished,
                    finishedShown, !finishedToggleShown, () => setFinishedExpanded(!finishedExpanded))]),
                  ...(finishedShown ? visibleGroups.finished.map(renderRow) : []),
                  ...(visibleGroups.running.length === 0 ? [] : [
                    sectionHead('running', visibleGroups.running.length),
                    ...visibleGroups.running.map(renderRow),
                  ]),
                  ...(visibleGroups.idle.length === 0 ? [] : [foldRow('idle', IDLE_TOGGLE_KEY, visibleGroups.idle,
                    idleShown, !idleToggleShown, () => setFleetIdleExpanded(!fleetIdleExpanded))]),
                  ...(idleShown ? visibleGroups.idle.map(renderRow) : []),
                ]),
                ...handOutSection,
              ]}
            </div>
            )}
          </>
        )}
      </div>

      {showDetail && (
        <div id="fleet-detail" className="wmux-board-foot" data-fleet-foot data-fleet-detail>
          {focusedTicket ? (
            <TicketDetail
              ticket={focusedTicket}
              assignee={assigneeOf(focusedTicket)}
              decisions={moaDecisions}
              onJump={jumpToTicket}
              onOpenDecision={openTicketDecision}
              onResultShown={onResultShown}
              t={t}
            />
          ) : (
            <>
              {detailPane && (
                <div className="wmux-board-foot-stack">
                  {selectedAsk && selectedRow && (
                    <FleetRequestPanel
                      kind={selectedAsk}
                      text={selectedAsk === 'input'
                        // The agent's own question, else the row's (a shell's
                        // stdin prompt also reads as a question).
                        ? surfacePendingQuestion[fleetTargetPtyId(detailPane)]?.trim()
                          || (selectedRow.detailSource === 'question' ? selectedRow.detail?.trim() : undefined)
                          || undefined
                        : (errorIdx >= 0 ? flattenAgentText(previewLines[errorIdx].trim()) || undefined : errorLines[detailPane.paneId])}
                      fallback={t(selectedRow.detailKey)}
                      choices={selectedAsk === 'input' ? promptChoices(previewLines) : []}
                      onOpenApproval={rowApprovalIndex(inbox, detailPane.workspaceId) >= 0
                        || plans.some((p) => p.sessionId === fleetTargetPtyId(detailPane)) ? () => openApprovalFor(detailPane) : undefined}
                      onReply={selectedAsk === 'input' && verbsFor(detailPane).messageEnabled ? () => openEditor(detailPane, 'message') : undefined}
                      onJump={() => jump(detailPane)}
                      t={t}
                    />
                  )}
                  <div className="wmux-board-preview" data-fleet-preview>
                    <span className="wmux-board-preview-head">{t('fleet.inspect.output', { name: fleetTitle(detailPane, missions[detailPane.workspaceId]) })}</span>
                    <pre id="fleet-output-preview" ref={previewRef} tabIndex={0}>
                      {previewLines.length === 0 ? t('fleet.previewEmpty') : previewLines.map((line, i) => (
                        <Fragment key={i}>
                          {i === errorIdx ? <mark className="wmux-fleet-error-line" data-fleet-error-line>{line}</mark> : line}
                          {i < previewLines.length - 1 ? '\n' : ''}
                        </Fragment>
                      ))}
                    </pre>
                  </div>
                </div>
              )}
              {conversationTask && <TaskConversation key={conversationTask.id} task={conversationTask} now={now} t={t} />}
            </>
          )}
        </div>
      )}

      {tab === 'fleet' && !empty && (
        <div className="wmux-board-keys" aria-hidden="true">
          {grid && kbd('←→', t('fleet.key.columns'))}
          {kbd('↑↓', t('fleet.key.move'))}
          {kbd('↵', t('fleet.jumpHint'))}
          {kbd('Space', t('fleet.key.details'))}
          {kbd('/', t('fleetBoard.key.search'))}
        </div>
      )}
      {pickerAnchor && <PresetPicker onClose={() => setPickerAnchor(null)} anchorStyle={pickerAnchor} />}
      {handOutPick && handOutPickItem && (
        <HandOutPopover item={handOutPickItem} anchor={handOutPick.anchor} bounds={handOutPick.bounds} rows={allRows} workspaces={workspaces}
          onClose={closeHandOutPick} t={t} />
      )}
    </div>
  );
}
