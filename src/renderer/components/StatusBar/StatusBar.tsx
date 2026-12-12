import { type CSSProperties, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { t } from '../../i18n';
import type { Notification, Workspace } from '../../../shared/types';
import { StatusClockUsage, StatusClockTime } from './StatusClock';
import { selectActiveWorkspaceSummary } from '../../stores/selectors/workspaceProjections';
import { tokenAttrs } from '../../themes';
import { HIT_TARGET_24 } from '../hitArea';
import { IconGear, IconCornerUpLeft } from '../icons';
import { selectFleetPanes, selectLocalAgentsInTurn, type FleetPane } from '../../stores/selectors/fleet';
import { selectDownHostIds, selectOutdatedRemoteKeys } from '../../stores/selectors/pcRail';
import { selectOwnerWorkspaces } from '../Sidebar/botTasks';
import PluginStatusBarWidgets from '../../plugins/PluginStatusBarWidgets';
import { FOCUS_RING } from '../focusRing';
import type { StoreState } from '../../stores';
import { RAIL_PAGE_TITLE_KEYS, workspaceChromeInTitlebar } from '../Titlebar/railPageTitle';
import { displayWorkspaceName, resolveTaskLink } from '../../utils/fanoutProvenance';

/**
 * #1481 — when the active workspace is a fan-out task, the workspace that fanned
 * it out (for the header's `↰ owner` link) and whether the active one is a task
 * at all (its name is shown without the `wtask: ` prefix). A detached task, or
 * one whose owner is gone, has no link.
 */
export function selectActiveTaskOwner(s: Pick<StoreState, 'workspaces' | 'activeWorkspaceId' | 'missionByPaneGroup' | 'fanoutLineage' | 'fanoutSpawnOwner'>): {
  isTask: boolean;
  ownerId: string;
  ownerName: string;
} {
  const ws = s.workspaces.find((w) => w.id === s.activeWorkspaceId);
  const none = { isTask: false, ownerId: '', ownerName: '' };
  if (!ws) return none;
  const link = resolveTaskLink(s.missionByPaneGroup?.[ws.id], s.fanoutLineage?.[ws.id], s.fanoutSpawnOwner?.[ws.id]);
  if (!link || link.detached) return none;
  const owner = link.ownerId ? s.workspaces.find((w) => w.id === link.ownerId) : undefined;
  if (!owner || owner.id === ws.id) return { ...none, isTask: true };
  return { isTask: true, ownerId: owner.id, ownerName: displayWorkspaceName(owner.name, false) };
}

/**
 * Compute the unread notification count, excluding notifications whose
 * originating workspace has `metadata.notificationsMuted === true` (CEO A4 +
 * DESIGN bell-math). Pure helper so it can be unit-tested without mounting.
 *
 * T4 (per-workspace notification mute) is merged — `notificationsMuted` is a
 * first-class optional field on `WorkspaceMetadata`, so we read it directly
 * with no structural-widening cast.
 */
export function computeUnreadCount(
  notifications: readonly Notification[],
  workspaces: readonly Workspace[],
): number {
  const mutedIds = new Set<string>();
  for (const w of workspaces) {
    if (w.metadata?.notificationsMuted === true) mutedIds.add(w.id);
  }
  let n = 0;
  for (const notif of notifications) {
    if (!notif.read && !mutedIds.has(notif.workspaceId)) n++;
  }
  return n;
}

/**
 * The bell's unread count: the unmuted notifications plus the unread task
 * supervisor records, which no workspace or category mute suppresses. Pure.
 */
export function computeBellUnreadCount(s: {
  notifications: readonly Notification[];
  workspaces: readonly Workspace[];
  taskSupervisorUnread: number;
}): number {
  return computeUnreadCount(s.notifications, s.workspaces) + s.taskSupervisorUnread;
}

/**
 * Format the bell badge contents. >= 1000 clips to "● 999+" per DESIGN D8
 * (no "1k+", no "∞"). 0 returns null — caller hides the badge entirely.
 */
export function formatBellContent(unreadCount: number): string | null {
  if (unreadCount <= 0) return null;
  if (unreadCount >= 1000) return '● 999+';
  return `● ${unreadCount}`;
}

/** ARIA label, with correct singular/plural per a11y spec. */
export function formatBellAriaLabel(unreadCount: number): string {
  const noun = unreadCount === 1 ? t('statusbar.notifSingular') : t('statusbar.notifPlural');
  return t('statusbar.unreadAria', { count: unreadCount, noun });
}

interface NotificationBellBadgeProps {
  unreadCount: number;
  /** Daemon security notices still waiting on the user (notificationSlice). */
  securityCount?: number;
  onActivate: () => void;
}

/**
 * Marks the control that toggles the notification panel. The panel's
 * outside-click handler ignores presses on it, or the bell's own click would
 * immediately reopen the panel it just closed.
 */
export const NOTIFICATION_TOGGLE_ATTR = 'data-notification-toggle';

/**
 * Presentational bell badge. Extracted from StatusBar so the static-markup
 * test in __tests__/StatusBar.test.tsx can assert role / aria-label / focus
 * classes without mounting the full StatusBar tree (vitest runs in `node`
 * env — no jsdom).
 *
 * Renders nothing when unreadCount <= 0 (matches pre-T9 behavior where the
 * bell hid entirely on empty count) and no security notice is pending. A
 * pending notice counts in, and turns the dot the caution yellow.
 */
export function NotificationBellBadgeView({ unreadCount, securityCount = 0, onActivate }: NotificationBellBadgeProps) {
  const label = formatBellContent(Math.max(unreadCount, 0) + securityCount);
  if (label === null) return null;
  const unreadAria = formatBellAriaLabel(unreadCount);
  const ariaLabel = securityCount > 0
    ? `${t('statusbar.securityAria', { count: securityCount })}, ${unreadAria}`
    : unreadAria;
  return (
    <button
      type="button"
      onClick={onActivate}
      aria-label={ariaLabel}
      title={ariaLabel}
      data-testid="statusbar-notification-bell"
      {...{ [NOTIFICATION_TOGGLE_ATTR]: '' }}
      className="text-[var(--text-sub)] hover:text-[var(--text-main)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-blue)] focus-visible:outline-offset-1 transition-colors px-1.5 py-0.5 min-w-[24px] min-h-[24px] inline-flex items-center justify-center rounded-sm"
      {...tokenAttrs('textSub', 'text')}
    >
      {securityCount > 0 ? (
        <>
          {/* The label's leading "●" drawn on its own, in the caution yellow. */}
          <span className="text-[var(--accent-yellow)]" {...tokenAttrs('warning', 'accent')}>●</span>
          {label.slice(1)}
        </>
      ) : label}
    </button>
  );
}

/**
 * Rows the vitals chip counts as agents.
 *
 * A local row needs a spawned PTY on a terminal surface. #1343 — a remote row
 * has neither: `surfaceType` is 'remote-terminal' and its ptyId is the
 * synthetic remote key, so it is admitted on `remote` alone. The chip is a
 * fleet-wide READOUT, not a command surface, which is why
 * remote agents belong here but not in DeckFleet.
 */
function isFleetAgentRow(p: FleetPane): boolean {
  return p.remote ? true : p.ptyId !== '' && p.surfaceType === 'terminal';
}

export default function StatusBar() {
  const t = useT();
  // A1: 통트리 구독 해체. StatusBar는 활성 ws의 name/branch 요약과 unreadCount
  // 파생값만 필요하다 — workspaces 전체를 구독하지 않는다.
  //  - activeWs 요약: 활성 ws의 name/gitBranch가 바뀔 때만 리렌더(useShallow).
  //  - unreadCount: computeUnreadCount를 셀렉터 안으로 옮겨 number를 직접 구독.
  //    number 반환이라 zustand 기본 Object.is 비교로 값이 바뀔 때만 리렌더된다.
  const activeWs = useStore(useShallow(selectActiveWorkspaceSummary));
  const taskOwner = useStore(useShallow(selectActiveTaskOwner));
  const unreadCount = useStore((s) => computeUnreadCount(s.notifications, s.workspaces));
  const securityCount = useStore((s) => s.securityNotices.length);
  // Task supervisor records count on the bell whatever is muted (no toast, no OS notification).
  const bellUnread = useStore(computeBellUnreadCount);

  // E5 — push unread count to main for the dock/tray badge whenever it changes.
  useEffect(() => {
    window.electronAPI?.notification?.setBadgeCount?.(unreadCount);
  }, [unreadCount]);
  // Bridge P2 rev2 — fleet vitals as APPEARING chips (owner call: the always-on
  // bottom instrument strip read as dead chrome at "0 running", so it's gone;
  // the signal moved here and renders ONLY when nonzero). Derived-number
  // subscription (useShallow on two counters) keeps the A1 no-whole-tree rule:
  // re-render only when a count actually changes.
  const fleetVitals = useStore(
    useShallow((s) => {
      const panes = selectFleetPanes({
        workspaces: selectOwnerWorkspaces(s),
        surfaceAgentStatus: s.surfaceAgentStatus,
        surfaceActivity: s.surfaceActivity,
        surfaceAgent: s.surfaceAgent,
        surfacePendingQuestion: s.surfacePendingQuestion,
        remoteWorkspaces: s.remoteWorkspaces,
        downHostIds: selectDownHostIds(s),
        outdatedRemoteKeys: selectOutdatedRemoteKeys(s),
        usageLimitWaiting: s.usageLimitWaiting,
        providerWaiting: s.providerWaiting,
      }).filter((p) => isFleetAgentRow(p));
      return {
        running: panes.filter((p) => p.agentStatus === 'running').length,
      };
    }),
  );
  // Windows taskbar: the overlay setting and whether any agent runs. The unread
  // count itself rides setBadgeCount above, so the overlay and the dock badge
  // read one number. Held until the saved session has loaded, so a default "on"
  // never flashes an overlay for someone who turned it off. Main ignores this
  // off Windows.
  const taskbarBadgeEnabled = useStore((s) => s.taskbarBadgeEnabled);
  const sessionSettingsLoaded = useStore((s) => s.sessionSettingsLoaded);
  // Fleet's Running rule for this computer's agents, bot workers included.
  // The chip's selector above has no turn or hook inputs, and the store never
  // keeps 'running' in surfaceAgentStatus, so it misses a local Claude turn.
  const anyRunning = useStore(selectLocalAgentsInTurn);
  useEffect(() => {
    if (!sessionSettingsLoaded) return;
    window.electronAPI?.notification?.setTaskbarState?.({ enabled: taskbarBadgeEnabled, running: anyRunning });
  }, [sessionSettingsLoaded, taskbarBadgeEnabled, anyRunning]);
  // No Needs you count here (DESIGN.md › Colour grammar › Attention
  // renditions): one event is drawn at most twice — the sidebar row that is its
  // evidence and one global count, the rail's Fleet badge.
  const toggleNotificationPanel = useStore((s) => s.toggleNotificationPanel);
  // The Fleet page has its own summary line; the titlebar's would repeat it.
  const onFleetPage = useStore((s) => s.appRoute === 'fleet');
  // On a rail page the workspace's name, task link and branch belong to the
  // Workspaces page under it: the titlebar names the page instead.
  const railPageTitleKey = useStore((s) => RAIL_PAGE_TITLE_KEYS[s.appRoute]);
  // On the Workspaces page an open sidebar already shows them (the highlighted
  // row), so the titlebar carries them only while it is hidden.
  const showWorkspaceChrome = useStore(workspaceChromeInTitlebar);

  // Prefix mode (tmux-style Ctrl+B)
  const prefixMode = useStore((s) => s.prefixMode);
  const prefixError = useStore((s) => s.prefixError);

  const branch = activeWs.branch;

  // Bridge redesign P1.5 — the status strip lives INSIDE the custom titlebar
  // now (owner feedback: the empty titlebar center read as wasted space, and
  // the separate status row doubled the top chrome). The component renders a
  // transparent, full-height flex strip: the titlebar supplies bg + height +
  // the drag region; the two content clusters opt OUT of dragging so their
  // buttons stay clickable, and the flex-1 gap between them stays draggable.
  // The workspace NAME moved to the titlebar's mantle segment (Titlebar.tsx)
  // — rendering it here again would duplicate it 20px away.
  const noDrag = { WebkitAppRegion: 'no-drag' } as CSSProperties;
  return (
    <div className="flex items-center flex-1 min-w-0 h-full px-3 text-[11px] text-[var(--text-muted)] select-none font-sans" data-onboarding-target="status-bar" {...tokenAttrs('textMuted', 'text')}>
      {/* Left: current workspace (back at its original status-row spot —
          owner call) + transient indicators (prefix mode, branch, badge) */}
      <div className="flex items-center gap-3 min-w-0" style={noDrag}>
        {(railPageTitleKey || showWorkspaceChrome) && <span className="text-[13px] text-[var(--text-main)] font-medium truncate" data-titlebar-title {...tokenAttrs('textMain', 'text')}>{railPageTitleKey ? t(railPageTitleKey) : displayWorkspaceName(activeWs.name, taskOwner.isTask) || 'wmux'}</span>}
        {/* #1481 — inside a fan-out task, one hop back to the workspace that
            fanned it out. A link, so steel on hover; muted at rest. */}
        {showWorkspaceChrome && taskOwner.ownerId && (
          <button
            type="button"
            className={`flex min-w-0 items-center gap-1 rounded px-1 min-h-[24px] text-[11px] text-[var(--text-muted)] hover:text-[var(--accent-blue)] transition-colors ${FOCUS_RING}`}
            onClick={() => useStore.getState().setActiveWorkspace(taskOwner.ownerId)}
            title={t('sidebar.tasks.backToOwner', { owner: taskOwner.ownerName })}
            aria-label={t('sidebar.tasks.backToOwner', { owner: taskOwner.ownerName })}
            data-task-owner-link
          >
            <span className="flex-none" aria-hidden="true"><IconCornerUpLeft size={11} /></span>
            <span className="truncate max-w-[180px]">{taskOwner.ownerName}</span>
          </button>
        )}
        {prefixMode && (
          <span className="text-[var(--accent-red)] font-bold animate-pulse" {...tokenAttrs('danger', 'accent')}>
            [PREFIX]
          </span>
        )}
        {prefixError && (
          <span className="text-[var(--accent-yellow)]" {...tokenAttrs('warning', 'accent')}>
            {prefixError}
          </span>
        )}
        {/* The branch is the shortcut to the Git page (no button of its own). */}
        {showWorkspaceChrome && branch && (
          <button
            type="button"
            className={`min-w-0 truncate rounded px-1 min-h-[24px] text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--hover-fill)] transition-colors ${FOCUS_RING}`}
            onClick={() => useStore.getState().setAppRoute('git')}
            title={t('statusBar.openGit')}
            aria-label={`${branch} — ${t('statusBar.openGit')}`}
            data-titlebar-branch
          >
            <span className="text-[var(--text-muted)]" {...tokenAttrs('textMuted', 'text')}>⎇</span> {branch}
          </button>
        )}
        {/* Plugin status-bar widgets (B-1 ui.statusbar, left-aligned) */}
        <PluginStatusBarWidgets alignment="left" />
      </div>

      {/* Draggable gap: the titlebar's grab surface. The command palette has
          no titlebar entry; ⌘K and the rail's More menu open it. */}
      <div className="flex-1 min-w-0 h-full" data-titlebar-drag-gap />

      {/* Right: status indicators */}
      <div className="flex items-center shrink-0 gap-2" style={noDrag}>
        {/* Fleet vitals — render only when there is signal (no dead gauges). */}
        {!onFleetPage && fleetVitals.running > 0 && (
          <span className="flex items-center gap-1.5" data-statusbar-running>
            <span
              aria-hidden="true"
              className="w-[6px] h-[6px] rounded-full bg-[var(--accent-cursor)]"
            />
            {(t('strip.running') || '{count} running').replace('{count}', String(fleetVitals.running))}
          </span>
        )}
        {/* A5: 사용량 위젯(시계 커서 의존) — 분리된 소형 컴포넌트. */}
        {!onFleetPage && <StatusClockUsage />}
        {/* Plugin status-bar widgets (B-1 ui.statusbar, right-aligned) */}
        <PluginStatusBarWidgets alignment="right" />
        <NotificationBellBadgeView unreadCount={bellUnread} securityCount={securityCount} onActivate={toggleNotificationPanel} />
        {/* A5: 메모리 + 시각(시계 커서 의존) — 분리된 소형 컴포넌트. */}
        <StatusClockTime />
      </div>
    </div>
  );
}
