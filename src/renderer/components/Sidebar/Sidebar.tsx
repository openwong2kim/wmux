// Adapted from MonoCode (hardbeat920/monocode@6bd432ca, src/app/shell/Sidebar.tsx), MIT License, Copyright (c) 2026 Nick
import { Fragment, useState, useCallback, useMemo, useRef, useEffect, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { selectWorkspaceGroupIds, selectWorkspaceIdName } from '../../stores/selectors/workspaceProjections';
import { useGlanceBoardOrder } from './useGlanceBoardOrder';
import { buildSidebarTree, descendantTaskIds, ORPHAN_GROUP_KEY, type SidebarTreeNode } from './sidebarTree';
import { TaskChildrenContext } from './taskChildrenContext';
import { selectBotTaskOwners, withoutBotTasks } from './botTasks';
import { partitionWorkspaceSettle, workspaceSettleGroupOf } from './workspaceSettleGroups';
import WorkspaceSettleGroup from './WorkspaceSettleGroup';
import WorkspaceGroupSection from './WorkspaceGroupSection';
import { partitionWorkspaceGroups } from './workspaceGroupRows';
import { WorkspaceUngroupedArea } from './workspaceFilingDrop';
import SidebarTaskGroup, { ClosedPaneTaskGroup } from './SidebarTaskGroup';
import SidebarResizeHandle from './SidebarResizeHandle';
import { resolveTaskLink } from '../../utils/fanoutProvenance';
import { multiviewGroupNumbers } from '../../utils/multiviewGroups';
import WorkspaceItem from './WorkspaceItem';
import HostWorkspaceList from './HostWorkspaceList';
import { PcSwitcherTitle } from './PcSwitcher';
import OrphanSessions from './OrphanSessions';
import ExternalSessionsGroup from './ExternalSessionsGroup';
import AgentNotReadyRow from './AgentNotReadyRow';
import StarPromptRow from './StarPromptRow';
import ArchivedWorkspaces from './ArchivedWorkspaces';
import MissionsSection from './MissionsSection';
import WorkspacePrepCards from './WorkspacePrepCards';
import type { Workspace } from '../../../shared/types';
import { getWorkspaceLeafPanes, getWorkspacePtyIds } from '../../../shared/paneUtils';
import { destroyWorkspaceRemoteSessions } from '../../utils/remoteSessionTeardown';
import { LOCAL_PC_ID, isShadowWorkspaceId } from '../../../shared/pcRail';
import { useT } from '../../hooks/useT';
import { useShortcutLabel, withShortcut } from '../../utils/shortcutLabel';
import { useRemoteWorkspaceCreate } from './useRemoteWorkspaceCreate';
import { buildWorkspaceMarkdown } from '../../utils/sessionInfoMarkdown';
import { tokenAttrs } from '../../themes';
import { collapseDirection } from './sidebarGlyphs';
import { nextRowIndex } from './sidebarRowKeys';
import SidebarSortMenu from './SidebarSortMenu';
import { IconPlus, IconChevronDir, IconGear } from '../icons';
import { FOCUS_RING } from '../focusRing';
import { HIT_TARGET_24 } from '../hitArea';
import PluginPanels from '../../plugins/PluginPanels';
import SidebarNavigation from './SidebarNavigation';
import WorkspaceFilterPopover, { filterChipKey } from './WorkspaceFilterPopover';
import {
  EMPTY_FILTER, filterChips, isFilterActive, narrowWorkspaces, selectWorkspaceFactKeys, toggleFacet,
} from './workspaceFilter';

import PresetPicker from './PresetPicker';
import { workspaceShortcutNumber } from '../../../shared/keymap';
import { listedWorkspaces, refuseWorkspaceClose } from '../Moa/moaHqGuard';
import { anyEditorDirty, confirmScratchDrop } from '../Editor/dirtyEditors';



// 워크스페이스가 소유한 모든 PTY를 dispose
// (traversal is the shared canonical walk; the dispose policy stays local)
//
// Workspace-wide (#977): closing a workspace kills everything it owns, and a
// stashed pane's session is very much owned. Missing it would leave an orphan
// daemon session burning tokens with no window left to show it.
function disposeAllPtys(ws: Workspace) {
  for (const ptyId of getWorkspacePtyIds(ws)) window.electronAPI.pty.dispose(ptyId);
  // #1129 — a remote-terminal surface owns a session on another machine and
  // carries no ptyId, so the walk above is blind to it. Same orphan argument
  // as the stash: nothing else on the host will ever reap it.
  destroyWorkspaceRemoteSessions(ws);
}

/** No facts are read while no facet is on. */
const NO_FACTS: Record<string, string> = {};

/**
 * `chrome="sheet"` (desktop): the sidebar inside the floating sheet. Its
 * global shortcuts and footer (Settings, collapse) live on the icon rail
 * (MiniSidebar `rail`), so the Workspaces header, search and list take the
 * full height. The default keeps them (the web mirror).
 */
export default function Sidebar({ chrome = 'full' }: { chrome?: 'full' | 'sheet' } = {}) {
  const t = useT();
  const sidebarKey = useShortcutLabel('toggleSidebar');
  const sidebarPosition = useStore((s) => s.sidebarPosition);
  // A1: 통트리 구독 해체. Sidebar는 목록 구조(id·name·순서)만 구독하고, 각
  // WorkspaceItem이 자기 ws를 self-subscribe한다. 배경 ws의 metadata/surface
  // churn은 이 컴포넌트를 리렌더하지 않는다(이름/추가/삭제/재정렬 시에만).
  const workspaces = useStore(useShallow(selectWorkspaceIdName));
  // PC rail: shadow workspaces (another computer's, opened from the PC
  // switcher) are never this computer's rows, count or Ctrl+N numbers.
  // Bot workers are listed on the Bots page instead (botTasks.ts), the
  // active one too.
  const botOwners = useStore(selectBotTaskOwners);
  const listed = useMemo(
    () => withoutBotTasks(listedWorkspaces(workspaces), botOwners),
    [workspaces, botOwners],
  );
  // PC rail: with a paired computer selected, the page lists that computer's
  // workspaces instead (HostWorkspaceList). Unknown ids read as this computer.
  const scopedHostId = useStore((s) => {
    const id = s.pcRail.activePcId;
    return id !== LOCAL_PC_ID && s.pcRailHosts.some((h) => h.id === id) ? id : null;
  });
  const scopedRowCount = useStore((s) => (scopedHostId ? s.pcRailFeeds[scopedHostId]?.workspaces.length ?? 0 : 0));
  const scopedHostLabel = useStore((s) => (scopedHostId ? s.pcRailHosts.find((h) => h.id === scopedHostId)?.label ?? '' : ''));
  const remoteCreate = useRemoteWorkspaceCreate(useStore((s) => s.readOnly) ? null : scopedHostId);
  const wsSearch = useStore((s) => s.sidebarSearch);
  const setWsSearch = useStore((s) => s.setSidebarSearch);
  const wsSearchRef = useRef<HTMLInputElement>(null);
  // The header's filter button (or Ctrl/Cmd+F) opens the filter popover: the
  // text search on top, facet checks below. Facets live in the store for the
  // session; the list only changes what it shows.
  const [wsSearchOpen, setWsSearchOpen] = useState(false);
  const openWsSearch = useCallback(() => {
    setWsSearchOpen(true);
    requestAnimationFrame(() => wsSearchRef.current?.focus());
  }, []);
  const closeWsSearch = useCallback(() => {
    setWsSearchOpen(false);
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-sidebar-search-toggle]')?.focus());
  }, []);
  const wsFilter = useStore((s) => s.sidebarFilter);
  const filterOn = isFilterActive(wsFilter);
  // Facts are read only while a facet is on, so an unfiltered sidebar does
  // not re-render for status or git changes.
  const factKeys = useStore(useShallow((s) => (filterOn ? selectWorkspaceFactKeys(s) : NO_FACTS)));
  const filteredWorkspaces = useMemo(
    () => narrowWorkspaces(listed, wsSearch, wsFilter, factKeys),
    [listed, wsSearch, wsFilter, factKeys],
  );

  // #1481 — fan-out nesting. Both maps change only when a fan-out lands, a
  // task closes or detaches, or the audit log is re-read — not on output.
  const missionByPaneGroup = useStore((s) => s.missionByPaneGroup);
  const fanoutLineage = useStore((s) => s.fanoutLineage);
  const fanoutSpawnOwner = useStore((s) => s.fanoutSpawnOwner);
  const fanoutSettled = useStore((s) => s.fanoutRefreshSettled);
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  // One-time notice when this load moved a Manual list to Attention: sessions
  // saved before the choice was recorded cannot prove Manual was chosen, so
  // they are told once and can take it back.
  const sortMigrated = useStore((s) => s.sidebarSortMigrated);
  useEffect(() => {
    if (!sortMigrated) return;
    const st = useStore.getState();
    st.clearSidebarSortMigrated();
    st.pushToast({
      level: 'info',
      message: t('sidebar.sortMigrated'),
      durationMs: 15_000,
      action: { label: t('sidebar.sortMigratedUndo'), onClick: () => useStore.getState().setSidebarSortMode('manual') },
    });
  }, [sortMigrated, t]);
  // Glance board (2026-09-25): Attention by default, applied only after a
  // settle, or when the pointer / focus leaves the list (useSettledOrder).
  // Nested fan-out tasks lift their owner: the owner scores as its most urgent
  // task (see useGlanceBoardOrder).
  const nestedOwnerOf = useCallback((id: string) => {
    const liveIds = new Set(workspaces.map((w) => w.id));
    const linkOf = (at: string) => resolveTaskLink(missionByPaneGroup[at], fanoutLineage[at], fanoutSpawnOwner[at]);
    const first = linkOf(id);
    if (!first || first.detached) return undefined;
    // Walk up to the row the whole tree hangs under (#3021): a task a task
    // started goes where its top-level workspace goes. A task whose owner is
    // gone renders in the "From closed workspace" group, so it takes no
    // top-level slot either (it lifts no owner), and neither do its tasks.
    const seen = new Set<string>([id]);
    let at = id;
    for (;;) {
      const link = linkOf(at);
      if (!link || link.detached) return at;
      if (!link.ownerId || link.ownerId === at || !liveIds.has(link.ownerId)) return ORPHAN_GROUP_KEY;
      if (seen.has(link.ownerId)) return at;
      seen.add(link.ownerId);
      at = link.ownerId;
    }
  }, [workspaces, missionByPaneGroup, fanoutLineage, fanoutSpawnOwner]);
  // Snoozed and settled rows leave the main list for the two groups at its
  // foot BEFORE the glance-board order, so they take no slot there. Pinned
  // wins; a nested task goes where its owner goes (workspaceSettleGroups).
  const settleStates = useStore((s) => s.workspaceSettle.states);
  const pinnedIds = useStore((s) => s.sidebarPinnedIds);
  const settleSplit = useMemo(() => {
    const now = Date.now();
    return partitionWorkspaceSettle(filteredWorkspaces, {
      groupOf: (id) => workspaceSettleGroupOf(settleStates[id], now),
      pinned: new Set(pinnedIds),
      nestedOwnerOf,
    });
  }, [filteredWorkspaces, settleStates, pinnedIds, nestedOwnerOf]);
  const {
    ordered: orderedWorkspaces,
    onPointerEnter: onListPointerEnter,
    onPointerLeave: onListPointerLeave,
    onFocusCapture: onListFocus,
    onBlurCapture: onListBlur,
  } = useGlanceBoardOrder(settleSplit.main, nestedOwnerOf);
  // #3069 — the user's groups split the main list after its order is set, so
  // the sort applies inside a group too. Pinned rows lead, then the groups,
  // then the rows in no group. Display-only: the stored order is untouched.
  const workspaceGroups = useStore((s) => s.workspaceGroups);
  const groupIdOf = useStore(useShallow(selectWorkspaceGroupIds));
  // A group being named keeps its header even while a filter hides empty ones,
  // so its name field is never unmounted mid-edit.
  const renamingGroupId = useStore((s) => s.workspaceGroupRenamingId);
  const trees = useMemo(() => {
    const byId = new Map(workspaces.map((w) => [w.id, w]));
    const liveIds = new Set(workspaces.map((w) => w.id));
    const linkOf = (id: string) => (byId.has(id)
      ? resolveTaskLink(missionByPaneGroup[id], fanoutLineage[id], fanoutSpawnOwner[id])
      : null);
    const split = partitionWorkspaceGroups(orderedWorkspaces, {
      groups: workspaceGroups,
      groupOf: (id) => groupIdOf[id],
      pinned: new Set(pinnedIds),
      nestedOwnerOf,
    });
    return {
      pinned: buildSidebarTree(split.pinned, linkOf, liveIds),
      groups: split.groups.map(({ group, rows }) => ({ group, tree: buildSidebarTree(rows, linkOf, liveIds) })),
      rest: buildSidebarTree(split.rest, linkOf, liveIds),
    };
  }, [orderedWorkspaces, workspaces, workspaceGroups, groupIdOf, pinnedIds, nestedOwnerOf, missionByPaneGroup, fanoutLineage, fanoutSpawnOwner]);
  // Tasks whose owner is gone, from every part (they collect in one group).
  const orphanTaskIds = useMemo(
    () => [...trees.pinned.orphanTaskIds, ...trees.groups.flatMap((g) => g.tree.orphanTaskIds), ...trees.rest.orphanTaskIds],
    [trees],
  );
  // The groups keep the stored order and nest the same way, so a grouped
  // owner keeps its task group.
  const settleTrees = useMemo(() => {
    const liveIds = new Set(workspaces.map((w) => w.id));
    const linkOf = (id: string) => resolveTaskLink(missionByPaneGroup[id], fanoutLineage[id], fanoutSpawnOwner[id]);
    return {
      snoozed: buildSidebarTree(settleSplit.snoozed, linkOf, liveIds),
      settled: buildSidebarTree(settleSplit.settled, linkOf, liveIds),
    };
  }, [settleSplit, workspaces, missionByPaneGroup, fanoutLineage, fanoutSpawnOwner]);
  const activeRemoteKey = useStore((s) => s.activeRemoteKey);
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  // While a mirror is on screen the local selection is only remembered, not
  // shown. Task-group folding still follows the real selection.
  const shownActiveId = activeRemoteKey ? null : activeWorkspaceId;
  const removeWorkspace = useStore((s) => s.removeWorkspace);
  const archiveWorkspace = useStore((s) => s.archiveWorkspace);
  const setActiveWorkspace = useStore((s) => s.setActiveWorkspace);
  const renameWorkspace = useStore((s) => s.renameWorkspace);
  const duplicateWorkspace = useStore((s) => s.duplicateWorkspace);
  const reorderWorkspace = useStore((s) => s.reorderWorkspace);
  const toggleMultiviewWorkspace = useStore((s) => s.toggleMultiviewWorkspace);
  const multiviewIds = useStore((s) => s.multiviewIds);
  const multiviewSavedGroups = useStore((s) => s.multiviewSavedGroups);
  // The grid is on screen only while the active workspace is one of its tiles.
  const shownGridIds = useMemo(
    () => (shownActiveId && multiviewIds.includes(shownActiveId) ? multiviewIds : []),
    [shownActiveId, multiviewIds],
  );
  const multiviewGroupById = useMemo(
    () => multiviewGroupNumbers(workspaces.map((w) => w.id), multiviewIds, multiviewSavedGroups),
    [workspaces, multiviewIds, multiviewSavedGroups],
  );
  const settingsPanelVisible = useStore((s) => s.settingsPanelVisible);
  const pushToast = useStore((s) => s.pushToast);

  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
  const [pickerAnchor, setPickerAnchor] = useState({ left: 8, top: 180 });
  const togglePicker = useCallback(() => {
    const rect = pickerButtonRef.current?.getBoundingClientRect();
    if (rect) setPickerAnchor({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 216)),
      top: rect.bottom + 4,
    });
    setPickerOpen((v) => !v);
  }, []);
  const closePicker = useCallback(() => setPickerOpen(false), []);
  // Browser mirror (wmux web /app): creation, restore, kill and the
  // desktop-only destinations are not offered.
  const readOnly = useStore((s) => s.readOnly);

  // Ctrl+F → focus workspace search, but only while focus is already inside
  // the sidebar. A document-level listener would collide with the global
  // Ctrl+F terminal-search shortcut (useKeyboard), so this is scoped to the
  // sidebar root via onKeyDown and stops propagation so the global handler
  // does not also fire.
  const listedCount = listed.length;
  const handleSidebarKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'f' && (e.ctrlKey || e.metaKey) && listedCount >= 3) {
      e.preventDefault();
      e.stopPropagation();
      openWsSearch();
    }
  }, [listedCount, openWsSearch]);

  // The search input hides below 3 workspaces; clear any leftover query so
  // the list can't stay filtered with no visible way to reset it.
  useEffect(() => {
    if (listedCount < 3) {
      setWsSearch('');
      setWsSearchOpen(false);
      if (isFilterActive(useStore.getState().sidebarFilter)) useStore.getState().setSidebarFilter(EMPTY_FILTER);
    }
  }, [listedCount]);

  // A1: 콜백을 useCallback으로 안정화해 memo(WorkspaceItem)가 실효하게 한다.
  // 요약만 구독하므로 개별 ws는 getState()로 명령형 조회한다(구독 다이어트).
  const handleCtrlSelect = useCallback((wsId: string) => {
    toggleMultiviewWorkspace(wsId);
  }, [toggleMultiviewWorkspace]);

  const handleCopySessionInfo = useCallback(async (wsId: string) => {
    const state = useStore.getState();
    const ws = state.workspaces.find((w) => w.id === wsId);
    if (!ws) return;

    await window.clipboardAPI.writeText(buildWorkspaceMarkdown(ws, state.surfaceAgent, state, state.paneLabel));

    // 정본 토스트(toastSlice)로 피드백 — 기존 수동 DOM 토스트는 store 우회였다.
    pushToast({ level: 'info', message: t('workspace.copied') });
  }, [t, pushToast]);

  const handleClose = useCallback((wsId: string) => {
    // Refused before any session is torn down: the store keeps the HQ and the
    // operator's last workspace, and would refuse only after the dispose.
    if (refuseWorkspaceClose(wsId)) return;
    // 삭제 전 해당 워크스페이스의 모든 PTY 정리
    const ws = useStore.getState().workspaces.find((w) => w.id === wsId);
    // Unsaved editor scratch text is lost with the workspace: ask first.
    confirmScratchDrop(!!ws && anyEditorDirty(getWorkspaceLeafPanes(ws)), () => {
      if (ws) disposeAllPtys(ws);
      removeWorkspace(wsId);
    });
  }, [removeWorkspace]);

  // #1011 — archive: the same teardown as Close (sessions die — quieting the
  // sidebar is the point), but the configuration snapshot survives and lists
  // in the Archived section for one-click restore.
  const handleArchive = useCallback((wsId: string) => {
    // archiveWorkspace refuses the HQ and the last workspace; disposing first
    // would kill its sessions and then leave the workspace in place, emptied.
    if (refuseWorkspaceClose(wsId)) return;
    const ws = useStore.getState().workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    disposeAllPtys(ws);
    archiveWorkspace(wsId);
  }, [archiveWorkspace]);

  const workspaceById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  // The Ctrl+N digits number the rows shown (selectShortcutWorkspaces).
  const numbered = filteredWorkspaces;
  // Filtering only changes what the list shows; the header counts what is left.
  const narrowed = filterOn || wsSearch.trim() !== '';
  const shownCount = filteredWorkspaces.length;
  // Bookmarked only, with nothing bookmarked: the empty list says how to
  // bookmark instead of "No workspaces match".
  const noBookmarks = useStore((s) => wsFilter.bookmarked
    && !listed.some((w) => s.sidebarBookmarkedIds.includes(w.id)));
  const activeHidden = !activeRemoteKey && !isShadowWorkspaceId(activeWorkspaceId)
    && !filteredWorkspaces.some((w) => w.id === activeWorkspaceId);
  const clearFilters = useCallback(() => {
    setWsSearch('');
    useStore.getState().setSidebarFilter(EMPTY_FILTER);
  }, []);
  // Keyboard (roving tabindex, the rail's arrow-key pattern): the list is one
  // Tab stop — the row the keyboard was last on while inside, else the
  // selected row, else the first — and ↑ ↓ Home End move between rows in
  // screen order, nested task and remote rows included. Each row handles its
  // own Enter, → / ← and Shift+F10 (WorkspaceItem.tsx).
  const [keyRowId, setKeyRowId] = useState<string | null>(null);
  const activeRowId = activeRemoteKey ? null : activeWorkspaceId;
  const firstRowId = trees.pinned.top[0]?.id
    ?? trees.groups.find((g) => !g.group.collapsed && g.tree.top.length > 0)?.tree.top[0]?.id
    ?? trees.rest.top[0]?.id
    ?? null;
  const tabStopId = keyRowId
    ?? (activeRowId && filteredWorkspaces.some((w) => w.id === activeRowId) ? activeRowId : firstRowId);
  const onTreeKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (!target.hasAttribute('data-sidebar-row')) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-sidebar-row]')]
      .filter((el) => el.getClientRects().length > 0);
    const next = nextRowIndex(e.key, rows.indexOf(target), rows.length);
    if (next === null) return;
    e.preventDefault();
    rows[next].focus();
    rows[next].scrollIntoView?.({ block: 'nearest' });
  }, []);
  const onTreeFocus = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    const id = (e.target as HTMLElement).getAttribute('data-sidebar-row');
    if (id) setKeyRowId(id);
  }, []);
  const onTreeBlur = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    // Leaving the list hands the stop back to the selected row.
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setKeyRowId(null);
  }, []);
  // The stop must always sit on a row that is on screen. A row can leave
  // without a blur — closed, filtered, snoozed, or folded away with its group
  // while focus was elsewhere — and rows mount and unmount inside their own
  // components without re-rendering this one, so the tree is watched: when no
  // visible row holds the stop, it moves to the selected row, else the first.
  const [treeEl, setTreeEl] = useState<HTMLDivElement | null>(null);
  const activeRowIdRef = useRef(activeRowId);
  activeRowIdRef.current = activeRowId;
  useEffect(() => {
    const el = treeEl;
    if (!el) return;
    const ensureStop = () => {
      const rows = [...el.querySelectorAll<HTMLElement>('[data-sidebar-row]')].filter((r) => r.getClientRects().length > 0);
      if (rows.length === 0 || rows.some((r) => r.tabIndex === 0)) return;
      const next = rows.find((r) => r.getAttribute('data-sidebar-row') === activeRowIdRef.current) ?? rows[0];
      setKeyRowId(next.getAttribute('data-sidebar-row'));
    };
    ensureStop();
    const observer = new MutationObserver(ensureStop);
    observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['tabindex'] });
    return () => observer.disconnect();
  }, [treeEl]);

  // Every task row that holds tasks of its own (#3021), across every part
  // of the list. Empty at depth 1, where each task row renders as before.
  const taskChildren = useMemo(() => {
    const all = new Map<string, readonly string[]>();
    for (const tree of [trees.pinned, ...trees.groups.map((g) => g.tree), trees.rest, settleTrees.snoozed, settleTrees.settled]) {
      for (const [id, kids] of tree.taskChildren) all.set(id, kids);
    }
    return all;
  }, [trees, settleTrees]);

  // A task row, and under it the tasks it started (#3021), each one level
  // further in, filed by the pane that asked as the first level is.
  const renderTaskAt = useMemo(() => {
    const byLevel = new Map<number, (id: string) => ReactNode>();
    const at = (level: number): ((id: string) => ReactNode) => {
      const cached = byLevel.get(level);
      if (cached) return cached;
      const render = (id: string): ReactNode => {
        const kids = taskChildren.get(id);
        const row = (
          <WorkspaceItem
            workspaceId={id}
            isActive={id === shownActiveId}
            isMultiview={shownGridIds.includes(id)}
            multiviewGroup={multiviewGroupById.get(id)}
            index={workspaces.findIndex((w) => w.id === id)}
            shortcutNumber={workspaceShortcutNumber(numbered.findIndex((w) => w.id === id), numbered.length)}
            onSelect={setActiveWorkspace}
            onCtrlSelect={handleCtrlSelect}
            onRename={renameWorkspace}
            onClose={handleClose}
            onArchive={handleArchive}
            onCopyInfo={handleCopySessionInfo}
            onDuplicate={duplicateWorkspace}
            onReorder={reorderWorkspace}
            taskRow
            taskLevel={level}
            tabStop={id === tabStopId}
            nestedTaskIds={kids}
            renderTask={kids ? at(level + 1) : undefined}
            onCloseTask={kids ? handleClose : undefined}
          />
        );
        if (!kids) return row;
        return (
          <>
            {row}
            <ClosedPaneTaskGroup
              ownerId={id}
              ownerName={workspaceById.get(id)?.name ?? ''}
              taskIds={kids}
              ownerActive={id === activeWorkspaceId}
              renderTask={at(level + 1)}
              onCloseWorkspace={handleClose}
            />
          </>
        );
      };
      byLevel.set(level, render);
      return render;
    };
    return at;
  }, [taskChildren, workspaceById, activeWorkspaceId, tabStopId, shownActiveId, shownGridIds, multiviewGroupById, workspaces, numbered, setActiveWorkspace, handleCtrlSelect, renameWorkspace, handleClose, handleArchive, handleCopySessionInfo, duplicateWorkspace, reorderWorkspace]);
  const renderTask = renderTaskAt(2);


  // One top-level node: a task row whose owner is filtered out, or a
  // workspace row with its nested tasks. `hideOrderHint` rows (the Snoozed /
  // Settled groups and the user's groups) are drawn away from their place in
  // the stored order, so a Ctrl+N hint there would not match the screen.
  const renderNode = (node: SidebarTreeNode, taskIds: ReadonlySet<string>, hideOrderHint = false) => {
    const ws = workspaceById.get(node.id);
    if (!ws) return null;
    // A task whose owner is only hidden by the search filter still
    // renders as a task row (prefix stripped, provenance, no drag).
    if (taskIds.has(node.id)) return <Fragment key={node.id}>{renderTask(node.id)}</Fragment>;
    return (
      <Fragment key={node.id}>
        <WorkspaceItem
          workspaceId={ws.id}
          isActive={ws.id === shownActiveId}
          isMultiview={shownGridIds.includes(ws.id)}
          multiviewGroup={multiviewGroupById.get(ws.id)}
          index={workspaces.indexOf(ws)}
          shortcutNumber={workspaceShortcutNumber(numbered.findIndex((w) => w.id === ws.id), numbered.length)}
          onSelect={setActiveWorkspace}
          onCtrlSelect={handleCtrlSelect}
          onRename={renameWorkspace}
          onClose={handleClose}
          onArchive={handleArchive}
          onCopyInfo={handleCopySessionInfo}
          onDuplicate={duplicateWorkspace}
          onReorder={reorderWorkspace}
          shortcutHintHidden={hideOrderHint}
          tabStop={ws.id === tabStopId}
          nestedTaskIds={node.taskIds.length > 0 ? node.taskIds : undefined}
          renderTask={node.taskIds.length > 0 ? renderTask : undefined}
          onCloseTask={node.taskIds.length > 0 ? handleClose : undefined}
        />
        {node.taskIds.length > 0 && (
          <ClosedPaneTaskGroup
            ownerId={node.id}
            ownerName={ws.name}
            taskIds={node.taskIds}
            ownerActive={node.id === activeWorkspaceId}
            renderTask={renderTask}
            onCloseWorkspace={handleClose}
          />
        )}
      </Fragment>
    );
  };

  return (
    <div
      className="wmux-sidebar relative flex flex-col h-full shrink-0 bg-[var(--bg-mantle)]"
      style={{ width: sidebarWidth, borderColor: 'var(--border-soft)' }}
      {...tokenAttrs('bgMantle', 'bg')} {...tokenAttrs('bgSurface', 'border')}
      onKeyDown={handleSidebarKeyDown}
    >
      {pickerOpen && <PresetPicker onClose={closePicker} anchorStyle={pickerAnchor} />}
      <SidebarResizeHandle />
      {!readOnly && chrome === 'full' && <SidebarNavigation />}
      {scopedHostId ? (
        <div className="wmux-sidebar-section" data-sidebar-scope={scopedHostId}>
          <PcSwitcherTitle title={t('sidebar.workspaces')} />
          <span className="wmux-sidebar-total" data-sidebar-total>{scopedRowCount}</span>
          {/* Only a computer that granted this desktop workspace creation; the
              workspace is made on that computer, never here. */}
          {remoteCreate.canCreate && <button
            type="button"
            className={`ui-icon-btn ml-auto h-7 w-7 ${FOCUS_RING}`}
            onClick={remoteCreate.create}
            disabled={remoteCreate.creating || !remoteCreate.online}
            title={t('sidebar.newRemoteWorkspace', { name: scopedHostLabel })}
            aria-label={t('sidebar.newRemoteWorkspace', { name: scopedHostLabel })}
            data-sidebar-add-remote-workspace
          ><IconPlus size={15} /></button>}
        </div>
      ) : (
      <div className="wmux-sidebar-section">
        <PcSwitcherTitle title={t('sidebar.workspaces')} />
        {/* Filtered, the count is the compact "shown/total" so it never wraps in a
            narrow sidebar; the full sentence stays as the tooltip and as the text a
            screen reader reads (aria-label on a plain span is not exposed). */}
        {narrowed ? (
          <span
            className="wmux-sidebar-total"
            data-sidebar-total
            title={t('sidebar.filter.count', { shown: shownCount, total: listedCount })}
          >
            <span aria-hidden="true" data-sidebar-total-compact>{`${shownCount}/${listedCount}`}</span>
            <span className="sr-only">{t('sidebar.filter.count', { shown: shownCount, total: listedCount })}</span>
          </span>
        ) : (
          <span className="wmux-sidebar-total" data-sidebar-total>{listedCount}</span>
        )}
        {/* The order is a visible choice here, not only in Settings. */}
        {listedCount >= 2 && <span className="ml-auto flex">
          <SidebarSortMenu />
        </span>}
        {listedCount >= 3 && <button
          type="button"
          className={`ui-icon-btn relative h-7 w-7 ${FOCUS_RING}`}
          onClick={() => (wsSearchOpen ? closeWsSearch() : openWsSearch())}
          data-filter-active={narrowed ? 'true' : undefined}
          // A filter for this list — distinct from the rail's Search &
          // commands, which opens the command palette.
          title={t('sidebar.filterWorkspaces')}
          aria-label={t('sidebar.filterWorkspaces')}
          aria-expanded={wsSearchOpen}
          aria-haspopup="dialog"
          data-sidebar-search-toggle
        ><svg width="15" height="15" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 3h10L8.2 7.6V11L5.8 12V7.6Z" /></svg>
          {narrowed && <span className="wmux-ws-filter-dot" aria-hidden="true" />}</button>}
        {!readOnly && <button
          ref={pickerButtonRef}
          type="button"
          className={`ui-icon-btn ${listedCount >= 2 ? '' : 'ml-auto '}h-7 w-7 ${FOCUS_RING}`}
          onClick={togglePicker}
          title={t('sidebar.newWorkspace')}
          aria-label={t('sidebar.newWorkspace')}
          aria-expanded={pickerOpen}
        ><IconPlus size={15} /></button>}
      </div>
      )}

      {!scopedHostId && listedCount >= 3 && wsSearchOpen && (
        <WorkspaceFilterPopover
          query={wsSearch}
          onQuery={setWsSearch}
          filter={wsFilter}
          onToggle={(chip) => useStore.getState().setSidebarFilter(toggleFacet(useStore.getState().sidebarFilter, chip))}
          onClose={closeWsSearch}
          searchRef={wsSearchRef}
        />
      )}
      {/* The checks in force, one removable chip each. */}
      {!scopedHostId && narrowed && (
        <div className="wmux-ws-filter-chips" data-ws-filter-chips>
          {wsSearch.trim() && (
            <span className="wmux-ws-filter-chip">
              “{wsSearch.trim()}”
              <button type="button" aria-label={t('sidebar.filter.remove', { name: wsSearch.trim() })} onClick={() => setWsSearch('')}>×</button>
            </span>
          )}
          {filterChips(wsFilter).map((chip) => (
            <span key={filterChipKey(chip)} className="wmux-ws-filter-chip" data-ws-filter-chip={filterChipKey(chip)}>
              {t(filterChipKey(chip))}
              <button type="button" aria-label={t('sidebar.filter.remove', { name: t(filterChipKey(chip)) })}
                onClick={() => useStore.getState().setSidebarFilter(toggleFacet(useStore.getState().sidebarFilter, chip))}>×</button>
            </span>
          ))}
          <button type="button" className="wmux-ws-filter-clear" onClick={clearFilters} data-ws-filter-clear>{t('sidebar.filter.clear')}</button>
        </div>
      )}
      {!scopedHostId && narrowed && activeHidden && (
        <p className="wmux-ws-filter-note" role="status" data-ws-filter-hidden-active>{t('sidebar.filter.activeHidden')}</p>
      )}
      {!scopedHostId && narrowed && shownCount === 0 && (
        <div className="wmux-ws-filter-empty" data-ws-filter-empty>
          <p>{t(noBookmarks ? 'sidebar.filter.noBookmarks' : 'sidebar.filter.noMatch')}</p>
          <button type="button" className="wmux-ws-filter-clear" onClick={clearFilters}>{t('sidebar.filter.clearAll')}</button>
        </div>
      )}

      {scopedHostId ? (
        <HostWorkspaceList hostId={scopedHostId} />
      ) : (
      /* The list container absorbs dragover for sidebar-internal reorder
          drags so the gaps between WorkspaceItem rows (and the empty area
          below the last row) don't paint a 🚫 cursor mid-drag. External
          drags hover-through the container untouched.
          `overflow-y-auto` alone computes overflow-x to auto: a row a few px
          too wide made the whole list swipe sideways, cutting the status marks
          at the left edge. The list never scrolls horizontally. */
      <div
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-0 pb-2 space-y-0.5"
        onPointerEnter={onListPointerEnter}
        onPointerLeave={onListPointerLeave}
        onFocusCapture={onListFocus}
        onBlurCapture={onListBlur}
        onDragOver={(e) => {
          if (useStore.getState().draggedWorkspaceIndex !== null) {
            e.preventDefault();
          }
        }}
      >
        {/* 사이클 C — fan-out 미션 섹션. It always renders its collapsible header
            (with a zero count and, when expanded, an empty line) — it does not
            return null. Coexists with the worktree badge (⊕): the badge is the
            low-level fact, this section is the higher-level concept. */}
        {/* Main's cards of this desktop only; a web viewer has none. */}
        {!readOnly && <WorkspacePrepCards />}
        <MissionsSection />
        {/* A1/A2: 각 항목에 id + 안정 콜백만 내린다. 콜백은 모두 id 인자를 받는
            스토어 액션/useCallback 핸들러라 렌더마다 새로 만들어지지 않아
            memo(WorkspaceItem)가 실효한다. 항목 내용은 WorkspaceItem이 자기
            ws를 self-subscribe해 반영한다. */}
        {/* index must be the position in the UNFILTERED list — reorder and
            the Ctrl+number labels are defined against it. The pinned group
            leads that list and is shown as stored, so inside it the row's
            real position and its place on screen agree. */}
        {/* #1481 — fan-out tasks nest under the workspace that fanned them
            out; since 2026-09-27 under the roster row of the pane that
            requested them (PaneTaskGroup: rollup, fold, close-finished), with
            the rest in the owner's trailing "From closed pane" group.
            Detached tasks are ordinary rows; tasks whose owner is gone
            collect in the "From closed workspace" group below. */}
        <div
          ref={setTreeEl}
          role="tree"
          aria-label={t('sidebar.workspaces')}
          className="space-y-0.5"
          onKeyDown={onTreeKeyDown}
          onFocus={onTreeFocus}
          onBlur={onTreeBlur}
          data-sidebar-tree
        >
        <TaskChildrenContext.Provider value={taskChildren}>
        {trees.pinned.top.map((node) => renderNode(node, trees.pinned.taskIds))}
        {/* #3069 — the user's groups. An empty group is drawn (it was just
            made, or is waiting for rows) unless a filter is narrowing the
            list, where it would only be noise. */}
        {trees.groups.map(({ group, tree: groupTree }) => (
          narrowed && groupTree.top.length === 0 && group.id !== renamingGroupId ? null : (
          <WorkspaceGroupSection
            key={group.id}
            group={group}
            count={groupTree.top.length}
            // A filter shows what it found: a folded group opens while it narrows.
            forceOpen={narrowed}
            containsActive={!!shownActiveId && groupTree.top.some((n) => n.id === shownActiveId || n.taskIds.includes(shownActiveId) || descendantTaskIds(taskChildren, n.taskIds).includes(shownActiveId))}
          >
            {groupTree.top.map((node) => renderNode(node, groupTree.taskIds, true))}
          </WorkspaceGroupSection>
        )))}
        {/* #3273 — a grouped row dropped here leaves its group. */}
        <WorkspaceUngroupedArea hasGroups={workspaceGroups.length > 0}>
          {trees.rest.top.map((node) => renderNode(node, trees.rest.taskIds))}
        </WorkspaceUngroupedArea>
        {/* Until the first lineage + ledger refresh lands, a task whose owner
            is not yet known to be gone is not called orphaned: it waits as a
            plain task row instead of flashing into the group. */}
        {!fanoutSettled && orphanTaskIds.map((id) => <Fragment key={id}>{renderTask(id)}</Fragment>)}
        {fanoutSettled && orphanTaskIds.length > 0 && (
          <SidebarTaskGroup
            groupKey={ORPHAN_GROUP_KEY}
            taskIds={orphanTaskIds}
            // Open by default: these are the tasks nobody is watching.
            ownerActive
            label={t('sidebar.tasks.orphanGroup')}
            ownerName={t('sidebar.tasks.orphanGroup')}
            renderTask={renderTask}
            onCloseWorkspace={handleClose}
          />
        )}

        {/* Snoozed, then settled: rows main took out of the main list. Still
            live — nothing is closed; any activity brings a row back. */}
        {(['snoozed', 'settled'] as const).map((kind) => (
          <WorkspaceSettleGroup
            key={kind}
            kind={kind}
            count={settleTrees[kind].top.length}
            containsActive={!!activeWorkspaceId && settleSplit[kind].some((w) => w.id === activeWorkspaceId)}
          >
            {settleTrees[kind].top.map((node) => renderNode(node, settleTrees[kind].taskIds, true))}
          </WorkspaceSettleGroup>
        ))}
        </TaskChildrenContext.Provider>
        </div>

        {/* Agents started outside wmux whose folder no workspace holds
            (placement B, 2026-11-01). Empty → invisible. */}
        {!readOnly && <ExternalSessionsGroup />}

        {/* #1011 — put-away workspaces: configuration snapshots, one click
            back to live. Collapsed by default; empty → invisible. */}
        {!readOnly && <ArchivedWorkspaces />}

        {/* #1101 — daemon sessions that outlived their pane: still running,
            owned by nothing. Click a row to bring one back, ✕ to kill it.
            Renders nothing when the list is empty. */}
        {!readOnly && <OrphanSessions />}
      </div>
      )}

      {/* Plugin sidebar panels (B-1 ui.sidebar contribution point) */}
      {!readOnly && <PluginPanels />}

      {/* Neither agent is ready (the user chose "Later" in setup): one muted
          row that reopens the setup wizard. Renders nothing otherwise. */}
      {!readOnly && <AgentNotReadyRow />}

      {/* "Enjoying wmux? · Star on GitHub": below the row above in priority
          (it waits until an agent is ready), and only after real use. */}
      {!readOnly && <StarPromptRow />}

      {/* Footer — when docked right, mirror the row so the collapse arrow sits
          on the inner edge facing the content area (issue #151). */}
      {chrome === 'full' && <div className={`wmux-sidebar-footer flex items-center shrink-0 gap-1 ${sidebarPosition === 'right' ? 'flex-row-reverse' : ''}`} {...tokenAttrs('textMuted', 'text')}>
        {readOnly ? <span className="flex-1" /> : <button
          type="button"
          className={`wmux-nav-button flex-1 ${FOCUS_RING}`}
          aria-label={t('settings.title')}
          data-onboarding-target="settings-button"
          aria-pressed={settingsPanelVisible}
          onClick={() => useStore.getState().toggleSettingsPanel()}
        >
          <IconGear size={16} />
          <span>{t('settings.title')}</span>
        </button>}
        <button
          data-sidebar-collapse
          className={`${HIT_TARGET_24} rounded-md text-[color-mix(in_srgb,var(--text-main)_50%,transparent)] hover:text-[var(--text-main)] hover:bg-[var(--hover-fill)] transition-colors duration-150 ${FOCUS_RING}`}
          onClick={() => useStore.getState().toggleSidebar()}
          title={withShortcut(t('sidebar.hideTooltip'), sidebarKey)}
          aria-label={t('sidebar.hideTooltip')}
        >
          <IconChevronDir dir={collapseDirection(sidebarPosition)} />
        </button>
      </div>}
    </div>
  );
}
