// Adapted from MonoCode (hardbeat920/monocode@6bd432ca, src/app/shell/Sidebar.tsx), MIT License, Copyright (c) 2026 Nick
// ─── Fan-out task groups (#1481, per requesting pane since 2026-09-27) ──────
//
// A rollup (`N tasks · M need you`, nothing at zero), a chevron that folds the
// group, a ⋮ menu with "Close finished tasks (N)", and the task rows
// themselves, indented on a hairline guide.
//
//   - PaneTaskGroup: the tasks one roster pane requested. Its chevron and
//     count ride that pane's own roster row; the rows nest right under it.
//   - SidebarTaskGroup: a group with a rollup line of its own — an owner's
//     "From closed pane" tasks, and the workspace-level "From closed
//     workspace" group for tasks whose owner is gone.
//
// It subscribes to its own tasks' statuses so the Sidebar list above it stays
// decoupled from per-pane churn (see Sidebar.tsx, A1).

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { selectWorkspaceAgentStatus } from '../../stores/selectors/fleet';
import { useT } from '../../hooks/useT';
import type { TranslationKey } from '../../i18n/locales/en';
import { IconChevron, IconFanOut, IconMoreVertical } from '../icons';
import { FOCUS_RING } from '../focusRing';
import { HIT_TARGET_24 } from '../hitArea';
import Popover from '../ui/Popover';
import { placePopover } from '../AgentToolbar/placePopover';
import { CloseWorkspaceConfirm, type CloseConfirmAnchor } from './WorkspaceItem';
import { CLOSE_SKIP_KEY as SKIP_KEY, closedPaneFoldKey, descendantTaskIds, isTaskGroupExpanded, paneRowsFinished, paneTaskFoldKey, revalidateTaskForClose, selectOwnerPaneTaskSplit, taskFinished, taskRollup, taskWorkAtRest, withTimeout, type PaneTaskSplit } from './sidebarTree';
import { selectWorkspaceAgentRoster } from '../../stores/selectors/workspaceAgentRoster';
import { useTaskChildren } from './taskChildrenContext';
import { isTaskReadyForReview } from '../../stores/selectors/reviewQueue';
import { displayWorkspaceName } from '../../utils/fanoutProvenance';
import { refuseWorkspaceClose } from '../Moa/moaHqGuard';
import { keepFolderAction, keptFolderMessage, openTasksLeftMessage, workspaceBusy } from '../WorkTask/closeKeepFolder';
import { openOwnTaskCountNow } from '../../utils/openOwnTaskCount';

/**
 * An owner's tasks split by requesting pane (see selectOwnerPaneTaskSplit:
 * one memoized split per owner, shared by the owner row, its roster and its
 * closed-pane group, stable while no task changes group).
 */
export function usePaneTaskSplit(ownerId: string, taskIds: readonly string[] | undefined): PaneTaskSplit {
  return useStore((s) => selectOwnerPaneTaskSplit(s, ownerId, taskIds));
}

interface TaskGroupModelArgs {
  taskIds: readonly string[];
  /** Key of the remembered fold state (sidebarTaskGroupExpanded). */
  foldKey: string;
  /** The owner is the active workspace (opens the group by default). */
  ownerActive: boolean;
}

/** Rollup, fold state and the finished set of one task group. It subscribes
 *  to its own tasks' statuses so the lists above it stay decoupled from
 *  per-pane churn (see Sidebar.tsx, A1). */
function useTaskGroupModel({ taskIds, foldKey, ownerActive }: TaskGroupModelArgs) {
  // The rollup, its fold rule and "contains the active row" cover the tasks
  // these tasks started too (#3021), so a folded group still shows a waiting
  // task further down. Close finished acts on this group's own rows only.
  // At depth 1 there are none, and every value is what it was.
  const taskChildren = useTaskChildren();
  const treeIds = useMemo(() => [...taskIds, ...descendantTaskIds(taskChildren, taskIds)], [taskIds, taskChildren]);
  const statuses = useStore(useShallow((s) => treeIds.map((id) => selectWorkspaceAgentStatus(s, id))));
  // #1481 review — finished is decided per agent PANE, never from the
  // workspace roll-up (where `complete` outranks `running`). A closed task
  // whose agents are at rest counts too (taskFinished).
  const finishedFlags = useStore(useShallow((s) => taskIds.map((id) => taskFinished(s, id, selectWorkspaceAgentRoster(s, id).rows))));
  // Ready to review — the same predicate as Fleet's section (#1508 parity).
  const readyFlags = useStore(useShallow((s) => treeIds.map((id) => isTaskReadyForReview(s, id))));
  const remembered = useStore((s) => s.sidebarTaskGroupExpanded[foldKey]);
  const setExpanded = useStore((s) => s.setSidebarTaskGroupExpanded);
  const childActive = useStore((s) => treeIds.includes(s.activeWorkspaceId ?? ''));
  const workspaceNames = useStore(useShallow((s) => taskIds.map((id) => s.workspaces.find((w) => w.id === id)?.name ?? '')));

  const statusById = new Map(treeIds.map((id, i) => [id, statuses[i]]));
  const readyById = new Map(treeIds.map((id, i) => [id, readyFlags[i]]));
  const rollup = taskRollup(treeIds, (id) => statusById.get(id) ?? 'idle', (id) => readyById.get(id) ?? false);
  const anyNeedsYou = (rollup?.needYou ?? 0) > 0;
  const expanded = isTaskGroupExpanded({ remembered, ownerActive, anyNeedsYou, childActive });
  const finishedIds = taskIds.filter((_id, i) => finishedFlags[i]);
  const nameOf = (id: string) => displayWorkspaceName(workspaceNames[taskIds.indexOf(id)] ?? '', true);
  const toggle = () => setExpanded(foldKey, !expanded);
  return { rollup, anyNeedsYou, expanded, toggle, finishedIds, nameOf };
}

/** Opens Fleet on its Ready to review section. */
function openReview(): void {
  const st = useStore.getState();
  st.setFleetFocusReview(true);
  st.setFleetActiveTab('fleet');
  st.setFleetViewVisible(true);
}

interface TaskGroupMenuProps {
  /** Owner workspace id, or ORPHAN_GROUP_KEY — what a task must still belong
   *  to when it is closed (revalidateTaskForClose). */
  ownerKey: string;
  finishedIds: readonly string[];
  nameOf: (id: string) => string;
  /** Pane groups have no rollup line to show "N to review" on: the menu
   *  offers it instead. */
  toReview?: number;
  /** Names the group the menu acts on (its accessible name). */
  groupName: string;
  onCloseWorkspace: (id: string) => void;
  className: string;
}

/** Whether closing task `id` now would end work. An open task keeps
 *  workspaceBusy's rule; an ended one (closed, or its ledger row ended) whose
 *  agents are not all `complete` is judged by taskFinished. After a Close and keep folder (`afterClose`) the
 *  record is closed and detached by that close itself: only the work counts. */
function taskWorkBusy(id: string, afterClose: boolean): boolean {
  const st = useStore.getState();
  const rows = selectWorkspaceAgentRoster(st, id).rows;
  if (paneRowsFinished(rows)) return workspaceBusy(id);
  return afterClose ? !taskWorkAtRest(st, id, rows) : !taskFinished(st, id, rows);
}

const stopBubble = (event: { stopPropagation: () => void }) => event.stopPropagation();

/** The ⋮ button with "Close finished tasks (N)" and its confirm. */
function TaskGroupMenu({ ownerKey, finishedIds, nameOf, toReview = 0, groupName, onCloseWorkspace, className }: TaskGroupMenuProps) {
  const t = useT();
  // The exact set the confirm lists — closed as listed, each re-checked.
  const [confirmIds, setConfirmIds] = useState<string[]>([]);
  const [menuAnchor, setMenuAnchor] = useState<CloseConfirmAnchor | null>(null);
  const [confirmAnchor, setConfirmAnchor] = useState<CloseConfirmAnchor | null>(null);
  const [closing, setClosing] = useState(false);
  // Panes started in the listed tasks' worktrees: the close stops them.
  const [paneCount, setPaneCount] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!confirmAnchor) return;
    setPaneCount(0);
    const st = useStore.getState();
    const paths = confirmIds.flatMap((id) => {
      const check = revalidateTaskForClose(st, id, ownerKey, (wsId) => selectWorkspaceAgentRoster(st, wsId).rows);
      return check.ok && check.mission.worktreePath ? [check.mission.worktreePath] : [];
    });
    let live = true;
    void window.electronAPI?.workTask?.countPanes?.(paths).then((n) => { if (live) setPaneCount(n); }).catch(() => undefined);
    return () => { live = false; };
  }, [confirmAnchor, confirmIds, ownerKey]);

  useEffect(() => {
    if (!menuAnchor) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setMenuAnchor(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuAnchor(null); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuAnchor]);

  // Same outside-click / Escape dismissal the workspace close confirm uses
  // (the confirm stops its own mousedown from reaching the document).
  useEffect(() => {
    if (!confirmAnchor) return;
    const close = () => setConfirmAnchor(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setConfirmAnchor(null); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [confirmAnchor]);

  const closeFinished = useCallback(async (ids: readonly string[]) => {
    setClosing(true);
    const kept: Array<{ line: string; action?: { label: string; onClick: () => void } }> = [];
    const keptFolders: string[] = [];
    let closed = 0;
    try {
      // The ledger flags come from a 15 s poll: re-read them first, so a task
      // whose ledger row went back to working since is not closed as ended.
      await useStore.getState().refreshTaskLedgerEnded?.();
      for (const id of ids) {
        // Moa's HQ and the last workspace are never closed: refused (with the
        // reason) before the task close can remove a worktree or dispose a session.
        if (refuseWorkspaceClose(id)) continue;
        // Re-validate against the CURRENT store right before each close: the
        // task may have resumed, been detached or closed while the confirm
        // was open or while an earlier close ran.
        const st = useStore.getState();
        const name = displayWorkspaceName(st.workspaces.find((w) => w.id === id)?.name ?? id, true);
        const check = revalidateTaskForClose(st, id, ownerKey, (wsId) => selectWorkspaceAgentRoster(st, wsId).rows);
        if (!check.ok) {
          kept.push({ line: `${name}: ${t(SKIP_KEY[check.reason])}` });
          continue;
        }
        const mission = check.mission;
        try {
          // Always the real task close — also for a record already closed in
          // the ledger (it is idempotent there): it refuses a dirty or unpushed
          // worktree with the reason and removes the worktree otherwise.
          // The owner id is the same authz anchor the other GUI close paths
          // pass (renderer-trusted IPC; see the PR notes).
          const res = await withTimeout(
            window.electronAPI.workTask.close(mission.id, mission.owner.verifiedWorkspaceId),
            TASK_CLOSE_TIMEOUT_MS,
          );
          // #2388: the way out of a close that keeps refusing. An unpushed
          // branch has its own next step (push or a PR).
          const keepFolder = keepFolderAction(mission.id, mission.owner.verifiedWorkspaceId, t, () => onCloseWorkspace(id), (afterClose) => {
            // Asked again at the click and once the task closed: the task's
            // work may have started again since.
            if (!afterClose) {
              const now = useStore.getState();
              const again = revalidateTaskForClose(now, id, ownerKey, (wsId) => selectWorkspaceAgentRoster(now, wsId).rows);
              if (!again.ok) return `${name}: ${t(SKIP_KEY[again.reason])}`;
            }
            return taskWorkBusy(id, afterClose) ? `${name}: ${t(SKIP_KEY['not-finished'])}` : null;
          });
          if (res.ok) {
            onCloseWorkspace(id);
            closed += 1;
            const keptAt = keptFolderMessage(res, t);
            if (keptAt) keptFolders.push(keptAt);
            const left = openTasksLeftMessage(res, t);
            if (left) kept.push({ line: `${name}: ${left}` });
          } else if (res.reason === 'dirty') {
            kept.push({ line: `${name}: ${t('worktask.cleanup.preserved')}`, action: keepFolder });
          } else if (res.reason === 'unpushed') {
            kept.push({ line: `${name}: ${t('worktask.cleanup.unpushed', { count: res.aheadCount ?? '' })}` });
          } else {
            kept.push({ line: `${name}: ${t('worktask.cleanup.closeFailed', { error: res.error ?? '' })}`, action: keepFolder });
          }
        } catch (err) {
          kept.push({ line: `${name}: ${t('worktask.cleanup.closeFailed', { error: err instanceof Error ? err.message : String(err) })}` });
        }
      }
    } finally {
      setClosing(false);
    }
    const push = useStore.getState().pushToast;
    if (closed > 0) push({ level: 'info', message: t('sidebar.tasks.closeFinishedDone', { count: closed }) });
    for (const message of keptFolders) push({ level: 'info', message });
    for (const k of kept) push({ level: 'warn', message: k.line, ...(k.action ? { action: k.action } : {}) });
  }, [ownerKey, onCloseWorkspace, t]);

  const menuHeight = toReview > 0 ? 88 : 48;
  const menuPos = menuAnchor ? placePopover(menuAnchor, { width: MENU_WIDTH, height: menuHeight }) : null;

  return (
    <>
      <button
        type="button"
        draggable={false}
        className={className}
        aria-label={t('sidebar.tasks.menuFor', { name: groupName })}
        title={t('sidebar.tasks.menuFor', { name: groupName })}
        aria-haspopup="menu"
        aria-expanded={!!menuAnchor}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          setMenuAnchor(menuAnchor ? null : { top: r.top, left: r.left, right: r.right, bottom: r.bottom });
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        data-task-group-menu
      >
        <IconMoreVertical size={12} />
      </button>
      {/* The menu and its confirm render inside the owner workspace's row for
          a pane group: no click on them may reach the row (it would switch
          workspace). `contents` keeps them out of the flex layout. */}
      <span
        className="contents"
        onClick={stopBubble}
        onDoubleClick={stopBubble}
        onContextMenu={stopBubble}
        data-task-group-overlay
      >
      {menuAnchor && menuPos && (
        <Popover
          ref={menuRef}
          role="menu"
          className="fixed z-[var(--z-popover-top)] sidebar-popover-enter"
          style={{ top: menuPos.top, left: menuPos.left, width: MENU_WIDTH }}
        >
          {toReview > 0 && (
            <button
              type="button"
              role="menuitem"
              className="ui-section-row w-full text-left text-[13px]"
              onClick={(e) => {
                e.stopPropagation();
                setMenuAnchor(null);
                openReview();
              }}
              data-task-to-review={toReview}
            >
              {t('sidebar.tasks.toReviewLabel', { count: toReview })}
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="ui-section-row w-full text-left text-[13px] disabled:opacity-50"
            disabled={finishedIds.length === 0 || closing}
            onClick={(e) => {
              e.stopPropagation();
              const anchor = menuAnchor;
              setMenuAnchor(null);
              setConfirmIds([...finishedIds]);
              setConfirmAnchor(anchor);
            }}
            data-close-finished
          >
            {t('sidebar.tasks.closeFinished', { count: finishedIds.length })}
          </button>
        </Popover>
      )}
      {confirmAnchor && (
        <CloseWorkspaceConfirm
          anchor={confirmAnchor}
          title={t('sidebar.tasks.closeFinishedConfirm', { count: confirmIds.length })}
          terminalCount={confirmIds.length}
          detail={() => {
            const base = paneCount > 0
              ? `${t('sidebar.tasks.closeFinishedDetail')} ${t('sidebar.tasks.closeFinishedPanes', { count: paneCount })}`
              : t('sidebar.tasks.closeFinishedDetail');
            // #3021: tasks the listed ones started keep running after this close.
            const open = openOwnTaskCountNow(useStore.getState(), confirmIds);
            return open > 0 ? `${base} ${t('worktask.closeOpenTasksConfirm', { count: open })}` : base;
          }}
          items={confirmIds.map(nameOf)}
          cancelLabel={t('workspace.closeCancel')}
          confirmLabel={t('sidebar.tasks.closeFinishedYes')}
          onCancel={() => setConfirmAnchor(null)}
          onConfirm={() => {
            setConfirmAnchor(null);
            void closeFinished(confirmIds);
          }}
        />
      )}
      </span>
    </>
  );
}

/**
 * The indented task rows. Inside a roster the list sits within the owner
 * workspace's row, which selects, renames, opens its menu and drags on these
 * gestures: none of them may bubble past a nested task row to it. Mousedown
 * is left alone (document-level menu dismissal listens for it; the roster
 * lets it through for this subtree so the task row can still start a drag).
 */
function TaskList({ id, label, taskIds, renderTask, className }: {
  id: string;
  label: string;
  taskIds: readonly string[];
  renderTask: (id: string) => ReactNode;
  className: string;
}) {
  return (
    <div
      id={id}
      role="group"
      aria-label={label}
      className={className}
      data-task-group-list
      data-pane-tasks
      onClick={stopBubble}
      onDoubleClick={stopBubble}
      onContextMenu={stopBubble}
      onDragStart={stopBubble}
      onDragEnd={stopBubble}
      onDragOver={stopBubble}
      onDragLeave={stopBubble}
      onDrop={stopBubble}
    >
      {taskIds.map((taskId) => <div key={taskId}>{renderTask(taskId)}</div>)}
    </div>
  );
}

interface SidebarTaskGroupProps {
  /** Owner workspace id, or ORPHAN_GROUP_KEY for the closed-owner group. */
  groupKey: string;
  /** Fold-state key when it differs from the owner (the "From closed pane"
   *  group of an owner). Defaults to groupKey. */
  foldKey?: string;
  taskIds: readonly string[];
  /** The owner is the active workspace (opens the group by default). */
  ownerActive: boolean;
  /** Leading label ("From closed workspace", "From closed pane"). */
  label?: string;
  /** Names the group for assistive tech ("Fan-out tasks of <owner>"). */
  ownerName: string;
  renderTask: (id: string) => ReactNode;
  /** Sidebar's workspace close (disposes PTYs, removes the workspace). */
  onCloseWorkspace: (id: string) => void;
}

const MENU_WIDTH = 220;

/** A close that has not answered in this long is reported stuck; the menu comes back. */
export const TASK_CLOSE_TIMEOUT_MS = 90_000;

function SidebarTaskGroup({ groupKey, foldKey, taskIds, ownerActive, label, ownerName, renderTask, onCloseWorkspace }: SidebarTaskGroupProps) {
  const t = useT();
  const listId = useId();
  const { rollup, anyNeedsYou, expanded, toggle, finishedIds, nameOf } = useTaskGroupModel({
    taskIds, foldKey: foldKey ?? groupKey, ownerActive,
  });

  if (!rollup) return null;

  const toReview = rollup.toReview;
  const rollupText = rollup.tasks === 1 ? t('sidebar.tasks.countOne') : t('sidebar.tasks.count', { count: rollup.tasks });
  const toggleLabel = [label, rollupText, anyNeedsYou ? t(rollup.needYou === 1 ? 'strip.needsYouOne' : 'strip.needsYou', { count: rollup.needYou }) : undefined,
    expanded ? t('sidebar.tasks.collapse') : t('sidebar.tasks.expand')].filter(Boolean).join(', ');

  return (
    <div data-task-group={foldKey ?? groupKey}>
      <div className="mx-2 flex h-6 items-center gap-1 pl-[22px] pr-1 text-[11px] text-[color-mix(in_srgb,var(--text-main)_45%,transparent)]" data-task-rollup>
        <button
          type="button"
          // A labelled group keeps its name whole; the review link truncates.
          className={`flex min-w-0 ${label && toReview > 0 ? 'flex-none' : toReview > 0 ? 'flex-initial' : 'flex-1'} items-center gap-1.5 self-stretch rounded-md px-1 text-left hover:text-[var(--text-main)] ${FOCUS_RING}`}
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={toggle}
        >
          <span className="flex-none transition-transform duration-150" style={{ transform: expanded ? 'rotate(90deg)' : undefined }} aria-hidden="true">
            <IconChevron size={8} />
          </span>
          <span className="flex-none" aria-hidden="true"><IconFanOut size={10} /></span>
          {/* The group's name keeps its width; the counts truncate first. */}
          {label && <span className="flex-none whitespace-nowrap">{`${label} ·`}</span>}
          <span className="min-w-0 truncate">
            {rollupText}
            {anyNeedsYou && (
              <>
                {' · '}
                {/* Amber only while folded: then this line is the only place the
                    blocked task shows. Unfolded, the task row itself carries
                    the amber (attention grammar: two renditions, not three). */}
                <span className={expanded ? '' : 'font-semibold text-[var(--attention-text)]'}>
                  {t(rollup.needYou === 1 ? 'strip.needsYouOne' : 'strip.needsYou', { count: rollup.needYou })}
                </span>
              </>
            )}
          </span>
        </button>
        {toReview > 0 && (
          <>
            <span className="flex-none" aria-hidden="true">·</span>
            <button
              type="button"
              className={`min-w-0 flex-initial self-stretch truncate rounded-md px-1 hover:text-[var(--text-main)] ${FOCUS_RING}`}
              aria-label={t('sidebar.tasks.toReviewLabel', { count: toReview })}
              title={t('sidebar.tasks.toReviewLabel', { count: toReview })}
              onClick={openReview}
              data-task-to-review={toReview}
            >
              {t('sidebar.tasks.toReview', { count: toReview })}
            </button>
            <span className="flex-1" aria-hidden="true" />
          </>
        )}
        <TaskGroupMenu
          ownerKey={groupKey}
          finishedIds={finishedIds}
          nameOf={nameOf}
          groupName={label ?? displayWorkspaceName(ownerName, false)}
          onCloseWorkspace={onCloseWorkspace}
          className={`${HIT_TARGET_24} flex-none rounded-md text-[var(--text-muted)] hover:bg-[var(--selection)] hover:text-[var(--text-main)] ${FOCUS_RING}`}
        />
      </div>
      {expanded && (
        <TaskList
          id={listId}
          label={t('sidebar.tasks.groupLabel', { owner: displayWorkspaceName(ownerName, false) })}
          taskIds={taskIds}
          renderTask={renderTask}
          className="ml-[25px] space-y-0.5 border-l border-[var(--border-soft)]"
        />
      )}
    </div>
  );
}

interface PaneTaskGroupProps {
  ownerId: string;
  /** The requesting pane — the group's identity. */
  paneId: string;
  /** The requesting pane's name, for the group's accessible name. */
  paneName: string;
  taskIds: readonly string[];
  ownerActive: boolean;
  renderTask: (id: string) => ReactNode;
  onCloseWorkspace: (id: string) => void;
  /** Renders the pane's own roster row; `controls` (the fold toggle and ⋮
   *  menu) go at its end. */
  children: (controls: ReactNode) => ReactNode;
}

/**
 * The tasks one roster pane requested, nested under that pane's row. The
 * row itself carries the fold chevron and the task count; while folded with a
 * task that needs you, the count leads with the needs-you number in amber —
 * the only place the blocked task shows then. Unfolded, the task row carries
 * the amber itself (two renditions, not three).
 */
function PaneTaskGroupInner({ ownerId, paneId, paneName, taskIds, ownerActive, renderTask, onCloseWorkspace, children }: PaneTaskGroupProps) {
  const t = useT();
  const listId = useId();
  const foldKey = paneTaskFoldKey(ownerId, paneId);
  const { rollup, anyNeedsYou, expanded, toggle, finishedIds, nameOf } = useTaskGroupModel({ taskIds, foldKey, ownerActive });

  if (!rollup) return <>{children(null)}</>;

  const rollupText = rollup.tasks === 1 ? t('sidebar.tasks.countOne') : t('sidebar.tasks.count', { count: rollup.tasks });
  const toggleLabel = [rollupText, anyNeedsYou ? t(rollup.needYou === 1 ? 'strip.needsYouOne' : 'strip.needsYou', { count: rollup.needYou }) : undefined,
    rollup.toReview > 0 ? t('sidebar.tasks.toReview', { count: rollup.toReview }) : undefined,
    expanded ? t('sidebar.tasks.collapse') : t('sidebar.tasks.expand')].filter(Boolean).join(', ');
  const redCount = anyNeedsYou && !expanded;

  const controls = (
    <>
      <button
        type="button"
        draggable={false}
        className={`flex-none self-center inline-flex items-center gap-0.5 rounded-md px-1 text-[11px] font-mono tabular-nums text-[var(--text-muted)] hover:text-[var(--text-sub)] ${FOCUS_RING}`}
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={(e) => {
          e.stopPropagation();
          toggle();
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        data-pane-task-toggle={rollup.tasks}
        data-pane-task-needs-you={anyNeedsYou ? rollup.needYou : undefined}
      >
        <span className="flex-none transition-transform duration-150" style={{ transform: expanded ? 'rotate(90deg)' : undefined }} aria-hidden="true">
          <IconChevron size={8} />
        </span>
        <span className="flex-none" aria-hidden="true"><IconFanOut size={9} /></span>
        {redCount ? (
          <span aria-hidden="true">
            <span className="font-semibold text-[var(--attention-text)]" data-pane-task-red>{rollup.needYou}</span>/{rollup.tasks}
          </span>
        ) : (
          <span aria-hidden="true">{rollup.tasks}</span>
        )}
      </button>
      {/* Revealed like the row's `@`: zero width at rest, its own 24px under
          the pointer or keyboard focus. */}
      <TaskGroupMenu
        ownerKey={ownerId}
        finishedIds={finishedIds}
        nameOf={nameOf}
        toReview={rollup.toReview}
        groupName={paneName}
        onCloseWorkspace={onCloseWorkspace}
        className={`inline-flex h-6 w-0 min-w-0 flex-none items-center justify-center self-center -my-1.5 overflow-hidden rounded-md text-[var(--text-muted)] hover:text-[var(--text-main)] group-hover/mention:w-6 focus-visible:w-6 aria-expanded:w-6 ${FOCUS_RING}`}
      />
    </>
  );

  return (
    <div data-task-group={foldKey}>
      {children(controls)}
      {expanded && (
        <TaskList
          id={listId}
          label={t('sidebar.tasks.paneGroupLabel', { pane: paneName })}
          taskIds={taskIds}
          renderTask={renderTask}
          // The nested rows sit three indents deep inside the owner row: they
          // drop their own side margins and run to the owner row's right edge
          // so the task name keeps the width it needs.
          className="-mr-2 ml-[9px] mt-0.5 space-y-0.5 border-l border-[var(--border-soft)] [&>div>div]:ml-1 [&>div>div]:mr-0"
        />
      )}
    </div>
  );
}

export const PaneTaskGroup = memo(PaneTaskGroupInner);

interface ClosedPaneTaskGroupProps {
  ownerId: string;
  ownerName: string;
  /** All of the owner's nested tasks; this group keeps the ones no live
   *  roster row requested. */
  taskIds: readonly string[];
  ownerActive: boolean;
  renderTask: (id: string) => ReactNode;
  onCloseWorkspace: (id: string) => void;
}

/**
 * An owner's tasks with no live requesting pane — its pane closed (or no
 * longer runs an agent), the GUI or the orchestrator asked, or the stamp
 * predates origins. One trailing group under the owner, after its roster.
 */
/**
 * The trailing group's name, from who asked for its tasks: tasks started
 * from the app (the GUI) or by the orchestrator never had a pane, so "From
 * closed pane" would be false for them, and so would it for a factory bot's
 * tasks. A pane origin, or none recorded (a stamp older than origins), keeps
 * the closed-pane name; a mix of kinds is "Other tasks".
 */
export function closedGroupLabelKey(kinds: readonly (string | undefined)[]): TranslationKey {
  const set = new Set(kinds.map((k) => (k === 'gui' || k === 'orchestrator' || k === 'bot' ? k : 'pane')));
  if (set.size > 1) return 'sidebar.tasks.otherGroup';
  if (set.has('gui')) return 'sidebar.tasks.guiGroup';
  if (set.has('orchestrator')) return 'sidebar.tasks.orchestratorGroup';
  if (set.has('bot')) return 'sidebar.tasks.botGroup';
  return 'sidebar.tasks.closedPaneGroup';
}

function ClosedPaneTaskGroupInner({ ownerId, ownerName, taskIds, ownerActive, renderTask, onCloseWorkspace }: ClosedPaneTaskGroupProps) {
  const t = useT();
  const { closedPane } = usePaneTaskSplit(ownerId, taskIds);
  const originKinds = useStore(useShallow((s) => closedPane.map((id) => s.fanoutOrigin[id]?.kind)));
  if (closedPane.length === 0) return null;
  return (
    <SidebarTaskGroup
      groupKey={ownerId}
      foldKey={closedPaneFoldKey(ownerId)}
      taskIds={closedPane}
      ownerActive={ownerActive}
      label={t(closedGroupLabelKey(originKinds))}
      ownerName={ownerName}
      renderTask={renderTask}
      onCloseWorkspace={onCloseWorkspace}
    />
  );
}

export const ClosedPaneTaskGroup = memo(ClosedPaneTaskGroupInner);

export default memo(SidebarTaskGroup);
