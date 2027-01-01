import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { useShortcutLabel } from '../../utils/shortcutLabel';
import { timeAgo } from '../../utils/timeAgo';
import { tokenAttrs } from '../../themes';
import type { AgentStatus, Notification, NotificationType, Workspace } from '../../../shared/types';
import type { SecurityNotice } from '../../../shared/securityNotice';
import type { ThreadId } from '../../../shared/room';
import { findWorkspaceSurfaceByPtyId } from '../../utils/paneTraversal';
import { describeNotificationSource, focusNotificationTarget, osToastBody } from '../../hooks/useNotificationListener';
import { AGENT_IDENTITIES, agentRow } from '../../../shared/agentIdentity';
import { INBOX_LIMITS, NO_INBOX_RANKS, orderInboxRows, type InboxRanks, type InboxRow } from '../../../shared/inbox';
import { isChannelMentionTask } from '../../hooks/channelMentionFlush';
import Badge from '../ui/Badge';
import Button from '../ui/Button';
import Checkbox from '../ui/Checkbox';
import SegmentedControl from '../ui/SegmentedControl';
import { CatchUpPane, useCatchUp } from './CatchUpView';
import { IconBell, IconCheck, IconChevron, IconLock, IconOrgChart, IconRobot, IconTerminal, IconUsers, IconWarning, IconX } from '../icons';
import { SNOOZE_CHOICES, snoozeUntil, type SnoozeChoice } from '../Git/worktreeRows';
import {
  a2aEntries, a2aQuestion, botEntries, botKindKey, ciEntries, dropShadowedOpened, groupInbox, helpEntries, hideShadowedApprovalNotif, inboxBulkPlan,
  inboxSnoozable, inboxSnoozePatch, notificationEntry, planEntries, promptEntries, supervisorEntries, untrustedLine,
  type InboxBulkOp, type InboxEntry,
} from './inboxModel';
import { createInboxSelection, useInboxPicks } from './inboxSelection';
import { useInboxKeyboard } from './useInboxKeyboard';
import { useInboxRows } from './useInboxRows';
import { useSupervisorRecords } from './useSupervisorRecords';
import { usePrCiTodos } from './usePrCiTodos';
import { usePlanApprovalsRead } from '../../hooks/usePlanApprovals';
import { selectOwnerWorkspaces } from '../Sidebar/botTasks';
import { selectApprovalInbox } from '../../stores/selectors/approvalInbox';
import { TITLEBAR_HEIGHT } from '../Titlebar/Titlebar';
import { NOTIFICATION_TOGGLE_ATTR } from '../StatusBar/StatusBar';
import { noticeText, routineCardText } from '../Room/roomFormat';

/** A listed row's focusable element, by its key. */
function rowFocusTarget(list: HTMLElement | null, key: string): HTMLElement | null {
  const item = [...(list?.querySelectorAll<HTMLElement>('[data-inbox-key]') ?? [])].find((el) => el.dataset.inboxKey === key);
  return item?.querySelector<HTMLElement>('[tabindex="0"]') ?? null;
}

/** Archiving a look around suggestion dismisses it at its source too, as
 *  Dismiss on the bot's page does: it is not offered again. */
function dismissLooks(entries: readonly InboxEntry[]): void {
  const dismiss = window.electronAPI?.factory?.lookDismiss;
  if (!dismiss) return;
  for (const e of entries) {
    if (e.source === 'bot' && e.row.target.kind === 'look') void dismiss(e.row.target.botId, e.row.target.suggestionId).catch(() => undefined);
  }
}

/** Why a work item is news: how long it has sat, or what it waits on. */
function itemStateLabel(state: NonNullable<InboxRow['itemState']>, t: ReturnType<typeof useT>): string {
  if (state.staleDays !== undefined) return t('botsPage.items.staleFor', { count: state.staleDays });
  const waiting = t('botsPage.items.status.waiting');
  return state.waitingOn ? `${waiting} · ${state.waitingOn}` : waiting;
}

// ─── Pure helpers (exported for tests) ────────────────────────────────────────

/**
 * Sort notifications by timestamp DESC (newest first). Pure for tests.
 */
export function sortNotificationsDesc(notifications: Notification[]): Notification[] {
  return [...notifications].sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Map a NotificationType to a screen-reader friendly noun.
 * Kept as literal English; no i18n keys exist yet for these (DESIGN D5 + scope hygiene).
 */
export function notifTypeName(type: NotificationType): string {
  switch (type) {
    case 'agent': return 'agent';
    case 'error': return 'error';
    case 'warning': return 'warning';
    default: return 'info';
  }
}

/**
 * Build the screen-reader announce string for a notification row.
 * Shape: "{typeName}, {title}, {timeAgo}, {read|unread}" — or, when the row
 * is drawn from `display`, "{typeName}, {title}, {body}, {timeAgo}, …" so the
 * spoken name says what the row shows.
 */
export function buildNotifAriaLabel(notif: Notification, now: number = Date.now(), display?: NotifDisplay): string {
  const typeName = notifTypeName(notif.type);
  const rel = timeAgo(notif.timestamp, now);
  const state = notif.read ? 'read' : 'unread';
  const said = display ? `${display.title}, ${display.body}` : notif.title;
  return `${typeName}, ${said}, ${rel}, ${state}`;
}

// ─── What a row says ─────────────────────────────────────────────────────────

/** A row as drawn: a headline and one line under it. */
export interface NotifDisplay {
  title: string;
  body: string;
}

/** The store slices a row's wording reads. */
export interface NotifDisplayState {
  workspaces: Workspace[];
  surfaceAgent: Record<string, { name: string; status: AgentStatus } | undefined>;
  surfaceAgentStatus: Record<string, AgentStatus | undefined>;
  surfacePendingQuestion: Record<string, string | undefined>;
}

const KNOWN_AGENT_NAMES = new Set(AGENT_IDENTITIES.map((a) => a.display.toLowerCase()));

/** The agent a hook title names ("Claude Code: Awaiting input" → "Claude
 *  Code"), when it is a known agent. */
function agentFromTitle(title: string): string | undefined {
  const head = title.split(': ')[0]?.trim();
  return head && head !== title && KNOWN_AGENT_NAMES.has(head.toLowerCase()) ? head : undefined;
}

/**
 * What a panel row says, from data the store already has. A needs-you row
 * (an agent in a local pane waiting on an approval, or whose turn ended on a
 * question it still waits on) names where
 * it waits — workspace · agent — and what it asks: the agent's question while
 * it still waits (on its newest row only), a plain sentence when no question
 * text was captured, another when it no longer waits. It never repeats the
 * state word main put in the title and body ("Awaiting input" twice). Any
 * other row keeps its title; a body that only repeats the title gives way to
 * where the notification came from, as the OS toast does.
 */
export function describeNotification(
  notif: Notification,
  state: NotifDisplayState,
  t: (key: string, vars?: Record<string, string | number>) => string,
  latestForPty: boolean,
): NotifDisplay {
  const ws = state.workspaces.find((w) => w.id === notif.workspaceId);
  const ptyId = notif.ptyId;
  const question = latestForPty && ptyId ? state.surfacePendingQuestion[ptyId]?.trim() : undefined;
  // A turn that ended on a question still waiting is needs you too.
  const needsYou = !!ptyId && (notif.category === 'approval' || (notif.category === 'agent-turn' && !!question));
  if (needsYou && ptyId) {
    // The agent the notification itself names: the pane may run another
    // agent by now. The pane's live agent only when the title names none.
    const agent = agentFromTitle(notif.title) || state.surfaceAgent[ptyId]?.name;
    const title = [ws?.name?.trim(), agent].filter(Boolean).join(' · ') || notif.title;
    const waiting = latestForPty && (!!question
      || state.surfaceAgent[ptyId]?.status === 'awaiting_input'
      || state.surfaceAgentStatus[ptyId] === 'awaiting_input');
    const body = question ? t('notification.needsYou.question', { question })
      : waiting ? t('notification.needsYou.noQuestion')
      : t('notification.needsYou.over');
    return { title, body };
  }
  const source = describeNotificationSource(ws, notif.surfaceId);
  const body = source && osToastBody(notif.title, notif.body, source) === source ? source : notif.body;
  return { title: notif.title, body };
}

/**
 * Whether a pointer press at `target` should dismiss the open panel: anywhere
 * outside the panel except the toggle that opened it.
 */
export function isOutsidePanelPress(target: EventTarget | null, panel: Element | null): boolean {
  if (!panel || !(target instanceof Element)) return false;
  if (panel.contains(target)) return false;
  return !target.closest(`[${NOTIFICATION_TOGGLE_ATTR}]`);
}

// ─── Scroll-position memory (cmux parity) ─────────────────────────────────────
//
// The panel unmounts entirely when hidden (`return null`), so its list scroll
// offset is lost on close. Per-session, in-memory only (module-level — a store
// slice would broadcast every scroll tick to all subscribers for no benefit):
// remember the offset at close and restore it on reopen, UNLESS new
// notifications arrived while the panel was closed — then snap to top so the
// newest entries are visible (the list is newest-first).
export interface PanelScrollMemory {
  /** Last observed scrollTop of the list container. */
  scrollTop: number;
  /** id of the newest notification the panel last saw while open. */
  newestId: string | null;
}

/** Exported for tests; reset between test cases. */
export const panelScrollMemory: PanelScrollMemory = { scrollTop: 0, newestId: null };

/**
 * Pure resolver: restore the saved offset only if the newest notification is
 * still the one the panel saw before closing; otherwise snap to top.
 */
export function resolveRestoredScrollTop(
  memory: PanelScrollMemory,
  currentNewestId: string | null,
): number {
  return memory.newestId === currentNewestId ? memory.scrollTop : 0;
}

/**
 * Monochrome status mark for a notification type (DESIGN.md: no emoji glyphs
 * in chrome; status marks are icons). Only error and warning take a hue, on
 * the icon alone.
 */
function TypeIcon({ type }: { type: string }): ReactElement {
  switch (type) {
    case 'agent':
      return <span className="text-[var(--text-sub)]"><IconRobot size={13} /></span>;
    case 'error':
      return <span className="text-[var(--accent-red)]"><IconWarning size={13} /></span>;
    case 'warning':
      return <span className="text-[var(--accent-yellow)]"><IconWarning size={13} /></span>;
    default:
      return <span className="text-[var(--text-sub)]"><IconBell size={13} /></span>;
  }
}

// ─── Pinned security notices ─────────────────────────────────────────────────

/** A pending security notice as the panel pins it. */
export interface PinnedSecurityNotice {
  notice: SecurityNotice;
  /** "workspace › tab" of its pane while the pane is still open (empty when
   *  neither has a name), else null (and no Go to pane). */
  location: string | null;
}

/** Where each pending notice's pane is now, oldest notice first. */
export function pinSecurityNotices(notices: readonly SecurityNotice[], workspaces: readonly Workspace[]): PinnedSecurityNotice[] {
  return notices.map((notice) => {
    if (notice.ptyId) {
      for (const ws of workspaces) {
        const found = findWorkspaceSurfaceByPtyId(ws, notice.ptyId);
        if (found) return { notice, location: describeNotificationSource(ws, found.surfaceId) };
      }
    }
    return { notice, location: null };
  });
}

interface SecurityNoticesSectionProps {
  items: readonly PinnedSecurityNotice[];
  headingLabel: string;
  goToPaneLabel: string;
  ackLabel: string;
  onGoToPane: (notice: SecurityNotice) => void;
  onAcknowledge: (notice: SecurityNotice) => void;
}

/**
 * Notices a paired phone's risky agent start raised, pinned above the list
 * until acknowledged. Warning icon in the caution yellow (a warning, not the
 * needs-you orange); the read and clear actions never reach them.
 */
function SecurityNoticesSection(props: SecurityNoticesSectionProps): ReactElement {
  const { items, headingLabel, goToPaneLabel, ackLabel, onGoToPane, onAcknowledge } = props;
  // Every notice has the same two buttons; each names its notice's title as
  // its description so a screen reader can tell them apart.
  const titleIdBase = useId();
  return (
    <section
      aria-label={headingLabel}
      data-security-notices
      className="max-h-[50%] shrink-0 overflow-y-auto"
      style={{ borderBottom: '1px solid var(--surface-hairline)' }}
    >
      <div className="ui-note px-4 pt-2.5">{headingLabel}</div>
      {items.map(({ notice, location }) => {
        const titleId = `${titleIdBase}-${notice.id}`;
        return (
        <div key={notice.id} data-security-notice={notice.id} className="flex items-start gap-2.5 px-4 py-3">
          <span className="mt-[3px] shrink-0 text-[var(--accent-yellow)]" aria-hidden="true" {...tokenAttrs('warning', 'accent')}>
            <IconWarning size={13} />
          </span>
          <div className="min-w-0 flex-1">
            <div id={titleId} className="text-[13px] font-medium leading-5 text-[var(--text-main)]">{notice.title}</div>
            <p className="m-0 mt-0.5 text-[11px] leading-4 text-[var(--text-sub2)]" data-derived="textSub2">{notice.body}</p>
            {location && <p className="m-0 mt-0.5 truncate text-[11px] leading-4 text-[var(--text-sub)]" title={location}>{location}</p>}
            <div className="-ml-2.5 mt-1.5 flex items-center gap-1">
              {location !== null && (
                <Button variant="secondary" size="sm" aria-describedby={titleId} onClick={() => onGoToPane(notice)}>
                  {goToPaneLabel}
                </Button>
              )}
              <Button variant="ghost" size="sm" aria-describedby={titleId} onClick={() => onAcknowledge(notice)}>
                {ackLabel}
              </Button>
            </div>
          </div>
        </div>
        );
      })}
    </section>
  );
}

/** The first button of the pinned notice `id` (the first notice when null). */
function firstPinnedButton(panel: HTMLElement | null, id: string | null): HTMLButtonElement | null {
  const notices = [...(panel?.querySelectorAll<HTMLElement>('[data-security-notice]') ?? [])];
  const notice = id === null ? notices[0] : notices.find((el) => el.dataset.securityNotice === id);
  return notice?.querySelector('button') ?? null;
}

// ─── Pure view (exported for tests) ───────────────────────────────────────────

/** How a bot or A2A row reads: a headline, one line under it, and the work
 *  item a question waits for. */
export interface InboxRowDisplay {
  title: string;
  body: string;
  /** "#3 Ship the release": the bot's work item that waits on this answer. */
  label?: string;
  /** Outside text (an issue, a PR, a guest's words): plain text, marked. */
  outside?: boolean;
}

/** The Inbox's own words, translated by the caller. */
export interface InboxLabels {
  needsYou: string;
  everythingElse: string;
  /** "{count} picked", already filled in. */
  picked: string;
  markRead: string;
  markUnread: string;
  archive: string;
  /** The pick checkbox's name (the row's title follows it). */
  pick: string;
  outside: string;
  /** The snooze words (the Worktrees grammar). */
  snooze: string;
  snoozed: string;
  unsnooze: string;
  snoozeFor: string;
  snoozeCancel: string;
  snoozeChoices: Readonly<Record<SnoozeChoice, string>>;
  /** A failing-checks to-do's actions; the last two only on a PR whose nudges are paused. */
  goToPane?: string;
  openPullRequest?: string;
  resumeNudges?: string;
  /** Resume nudges' tooltip: what it does when this session saw no red head. */
  resumeNudgesHint?: string;
  dismissCi?: string;
}

export interface NotificationPanelViewProps {
  notifications: Notification[];     // pre-sorted (DESC) by caller
  /** How each row reads (describeNotification), by id; a row without an
   *  entry shows its raw title and body. */
  displayById?: Readonly<Record<string, NotifDisplay>>;
  unreadCount: number;
  dialogLabel: string;               // t('notification.title') equivalent
  emptyLabel: string;                // t('notification.empty')
  toggleHintLabel: string;           // t('notification.toggle')
  markAllReadLabel: string;          // t('notification.markAllRead')
  markWorkspaceReadLabel: string;    // t('notification.markWorkspaceRead')
  closeLabel: string;                // t('notification.close')
  clearLabel: string;                // t('notification.clear')
  onNotifClick: (notif: Notification) => void;
  onNotifKeyDown: (e: React.KeyboardEvent, notif: Notification) => void;
  onClose: () => void;
  onMarkAllRead: () => void;         // global
  onMarkWorkspaceRead: () => void;   // active workspace only
  onClear: () => void;
  /** Pending security notices, pinned above the list; none = no section. */
  securityNotices?: readonly PinnedSecurityNotice[];
  securityHeadingLabel?: string;     // t('notification.security.heading')
  securityGoToPaneLabel?: string;    // t('notification.security.goToPane')
  securityAckLabel?: string;         // t('notification.security.ack')
  onSecurityGoToPane?: (notice: SecurityNotice) => void;
  onSecurityAcknowledge?: (notice: SecurityNotice) => void;
  /** The Inbox's two groups, in order. Absent: every notification is news. */
  todos?: readonly InboxEntry[];
  news?: readonly InboxEntry[];
  /** The snoozed rows: a folded group at the end. */
  snoozed?: readonly InboxEntry[];
  snoozedOpen?: boolean;
  onToggleSnoozed?: () => void;
  /** The row whose snooze choices are open, or BULK_SNOOZE for the picks. */
  snoozingKey?: string | null;
  onSnoozeChoice?: (choice: SnoozeChoice) => void;
  onSnoozeCancel?: () => void;
  onBulkSnooze?: () => void;
  onUnsnooze?: (key: string) => void;
  /** A failing-checks to-do's actions: go to the pane, open the PR, or (paused
   *  nudges) resume the agent's nudges or dismiss the to-do. */
  onCiAction?: (entry: InboxEntry, action: 'pane' | 'pr' | 'resume' | 'dismiss') => void;
  /** How each bot or A2A row reads, by key. */
  inboxDisplay?: Readonly<Record<string, InboxRowDisplay>>;
  inboxLabels?: InboxLabels;
  /** The picked rows (news only). */
  picks?: ReadonlySet<string>;
  /** One polite line under the header (a key that did nothing says why). */
  note?: string | null;
  /** The row that takes focus on open (firstUnreadRef); absent: the first
   *  unread notification. */
  firstRowKey?: string | null;
  onEntryOpen?: (entry: InboxEntry) => void;
  onPick?: (key: string, range: boolean) => void;
  onBulk?: (op: InboxBulkOp) => void;
  onListKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  firstUnreadRef?: React.Ref<HTMLDivElement>;
  markAllReadBtnRef?: React.Ref<HTMLButtonElement>;
  closeBtnRef?: React.Ref<HTMLButtonElement>;
  listRef?: React.Ref<HTMLDivElement>;
  onListScroll?: React.UIEventHandler<HTMLDivElement>;
  panelRef?: React.Ref<HTMLDivElement>;
  /** The Inbox | Catch up switch, under the title. */
  modeControl?: ReactNode;
  /** While set (Catch up), it takes the list's place and the header's actions. */
  altBody?: ReactNode;
}

const ROW_CLASS = 'wmux-notification-row px-4 py-3 cursor-pointer hover:bg-[var(--surface-fill)] transition-colors';
const HAIRLINE = { borderBottom: '1px solid var(--surface-hairline)' };
/** The snooze choices' key while they act on the picks. */
export const BULK_SNOOZE = '*picks';

/**
 * Stateless presentation. Receives all data + handlers via props.
 * Safe to renderToStaticMarkup without any store wiring.
 */
export function NotificationPanelView(props: NotificationPanelViewProps): ReactElement {
  const {
    notifications, displayById, unreadCount, dialogLabel, emptyLabel, toggleHintLabel,
    markAllReadLabel, markWorkspaceReadLabel, clearLabel, closeLabel,
    onNotifClick, onNotifKeyDown, onClose,
    onMarkAllRead, onMarkWorkspaceRead, onClear,
    securityNotices, securityHeadingLabel = '', securityGoToPaneLabel = '', securityAckLabel = '',
    onSecurityGoToPane, onSecurityAcknowledge,
    inboxDisplay, inboxLabels, picks, note, onEntryOpen, onPick, onBulk, onListKeyDown,
    snoozedOpen = false, onToggleSnoozed, snoozingKey = null, onSnoozeChoice, onSnoozeCancel, onBulkSnooze, onUnsnooze, onCiAction,
    firstUnreadRef, markAllReadBtnRef, closeBtnRef, listRef, onListScroll, panelRef, modeControl, altBody,
  } = props;

  const todos = props.todos ?? [];
  const news = props.news ?? notifications.map(notificationEntry);
  const firstRowKey = props.firstRowKey !== undefined
    ? props.firstRowKey
    : news.find((e) => !e.read)?.key ?? null;
  const snoozed = props.snoozed ?? [];
  const hasRows = todos.length + news.length + snoozed.length > 0;
  // The Worktrees snooze grammar, inline under its row (or the header).
  const snoozeChoices = (): ReactElement | null => inboxLabels && onSnoozeChoice ? (
    <div
      role="group"
      aria-label={inboxLabels.snoozeFor}
      data-inbox-snooze-choices
      className="flex flex-wrap items-center gap-1 px-4 pb-2 pl-[30px]"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onSnoozeCancel?.(); } }}
    >
      {SNOOZE_CHOICES.map((choice, i) => (
        <Button key={choice} variant="ghost" size="sm" autoFocus={i === 0} data-inbox-snooze-choice={choice} onClick={() => onSnoozeChoice(choice)}>
          {inboxLabels.snoozeChoices[choice]}
        </Button>
      ))}
      <Button variant="ghost" size="sm" onClick={() => onSnoozeCancel?.()}>{inboxLabels.snoozeCancel}</Button>
    </div>
  ) : null;
  const picking = !altBody && !!picks && picks.size > 0 && !!inboxLabels;

  const renderEntry = (entry: InboxEntry): ReactElement => {
    const pickable = !entry.todo && !entry.gone && !entry.snoozed && !!onPick && !!inboxLabels;
    const picked = !!picks?.has(entry.key);
    const focusRef = entry.key === firstRowKey ? firstUnreadRef : undefined;
    let row: ReactElement;
    let name: string;
    if (entry.source === 'notification') {
      const notif = entry.notif;
      const display = displayById?.[notif.id];
      name = display?.title ?? notif.title;
      row = (
        <div
          ref={focusRef}
          role="button"
          tabIndex={0}
          aria-label={buildNotifAriaLabel(notif, Date.now(), display)}
          data-notification-row
          data-inbox-row
          data-category={notif.category}
          // The focused row (the panel focuses the first unread one) wears
          // the neutral selection, never the OS focus colour (ui.css).
          className={`${ROW_CLASS} ${notif.read ? 'opacity-60' : ''}`}
          style={HAIRLINE}
          onClick={() => onNotifClick(notif)}
          onKeyDown={(e) => onNotifKeyDown(e, notif)}
        >
          <div className="flex items-start gap-2.5">
            <span className="wmux-inbox-icon mt-[3px] shrink-0" aria-hidden="true"><TypeIcon type={notif.type} /></span>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between">
                <span className={`text-[13px] leading-5 font-medium truncate ${notif.read ? 'text-[var(--text-sub)]' : 'text-[var(--text-main)]'}`}>
                  {name}
                </span>
                <span className="text-[11px] text-[var(--text-sub)] flex-shrink-0 ml-2">
                  {timeAgo(notif.timestamp)}
                </span>
              </div>
              <p className="m-0 mt-0.5 text-[11px] leading-4 text-[var(--text-sub2)] truncate" {...tokenAttrs('textMain', 'text')} data-derived="textSub2" title={display?.body}>{display?.body ?? notif.body}</p>
            </div>
            {!notif.read && (
              <div className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] mt-2 flex-shrink-0" {...tokenAttrs('accent', 'accent')} />
            )}
          </div>
        </div>
      );
    } else {
      const display = inboxDisplay?.[entry.key] ?? { title: entry.key, body: '' };
      name = display.title;
      const dim = entry.gone || (!entry.todo && entry.read);
      const state = entry.gone ? 'gone' : entry.todo ? 'needs you' : entry.read ? 'read' : 'unread';
      row = (
        <div
          ref={focusRef}
          role="button"
          tabIndex={0}
          aria-label={`${[display.title, display.body, display.label].filter(Boolean).join(', ')}, ${timeAgo(entry.at)}, ${state}`}
          data-inbox-row
          data-inbox-source={entry.source}
          {...(entry.gone ? { 'data-inbox-gone': '' } : {})}
          className={`${ROW_CLASS} ${dim ? 'opacity-60' : ''}`}
          // A row with its snooze choices or Unsnooze under it: the divider
          // goes under those (the wrapper's), so they read as this row's.
          style={snoozingKey === entry.key || entry.snoozed || entry.source === 'ci' ? undefined : HAIRLINE}
          onClick={() => onEntryOpen?.(entry)}
          onKeyDown={(e) => {
            // Enter that confirms an IME candidate is not an open.
            if (e.nativeEvent.isComposing || e.key === 'Process') return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onEntryOpen?.(entry);
            }
          }}
        >
          <div className="flex items-start gap-2.5">
            <span className="wmux-inbox-icon mt-[3px] shrink-0 text-[var(--text-sub)]" aria-hidden="true">
              {entry.source === 'a2a' ? <IconUsers size={13} />
                : entry.source === 'supervisor' ? <IconOrgChart size={13} />
                : entry.source === 'ci' ? <IconWarning size={13} />
                : entry.source === 'plan' ? <IconCheck size={13} />
                : entry.source === 'help' ? <IconLock size={13} />
                : entry.source === 'prompt' ? <IconTerminal size={13} />
                : <IconRobot size={13} />}
            </span>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between">
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className={`text-[13px] leading-5 font-medium truncate ${dim ? 'text-[var(--text-sub)]' : 'text-[var(--text-main)]'}`}>{display.title}</span>
                  {display.outside && inboxLabels && (
                    <span data-inbox-outside className="shrink-0 text-[11px] leading-4 text-[var(--text-muted)]">{inboxLabels.outside}</span>
                  )}
                </span>
                <span className="text-[11px] text-[var(--text-sub)] flex-shrink-0 ml-2">{timeAgo(entry.at)}</span>
              </div>
              {/* Plain text: outside words are never links or markup here. */}
              <p className="m-0 mt-0.5 text-[11px] leading-4 text-[var(--text-sub2)] truncate" data-derived="textSub2" title={display.body}>{display.body}</p>
              {display.label && (
                <p data-inbox-work-item className="m-0 mt-0.5 truncate text-[11px] leading-4 text-[var(--text-muted)]" title={display.label}>{display.label}</p>
              )}
            </div>
            {!entry.todo && !entry.read && !entry.gone && !entry.snoozed && (
              <div className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] mt-2 flex-shrink-0" {...tokenAttrs('accent', 'accent')} />
            )}
          </div>
        </div>
      );
    }
    return (
      <div key={entry.key} data-inbox-key={entry.key} className={`wmux-inbox-item relative${picked ? ' is-picked' : ''}`} style={entry.source !== 'notification' && (snoozingKey === entry.key || entry.snoozed || entry.source === 'ci') ? HAIRLINE : undefined}>
        {pickable && (
          // Out of the tab order: the row is the stop, and X picks it. The
          // wrapper places it over the row's icon (the box itself is
          // position: relative).
          <span className="absolute left-[14px] top-[13px] z-[1] flex">
            <Checkbox
              tabIndex={-1}
              checked={picked}
              aria-label={`${inboxLabels.pick}: ${name}`}
              data-inbox-pick
              className="wmux-inbox-pick"
              // Space (and a plain click) picks this row; Shift+click a range.
              onCheckedChange={() => onPick(entry.key, false)}
              onClick={(e) => {
                e.stopPropagation();
                if (!e.shiftKey) return;
                e.preventDefault();
                onPick(entry.key, true);
              }}
            />
          </span>
        )}
        {row}
        {entry.source === 'ci' && !entry.gone && inboxLabels?.goToPane && inboxLabels.openPullRequest && onCiAction && (
          <div className="flex flex-wrap gap-1 px-4 pb-2 pl-[42px]" data-inbox-ci-actions>
            {entry.ci.ptyId && (
              <Button variant="ghost" size="sm" data-inbox-ci-pane onClick={() => onCiAction(entry, 'pane')}>{inboxLabels.goToPane}</Button>
            )}
            <Button variant="ghost" size="sm" data-inbox-ci-pr onClick={() => onCiAction(entry, 'pr')}>{inboxLabels.openPullRequest}</Button>
            {entry.ci.nudgesPaused && inboxLabels.resumeNudges && (
              <Button variant="ghost" size="sm" data-inbox-ci-resume title={inboxLabels.resumeNudgesHint} onClick={() => onCiAction(entry, 'resume')}>{inboxLabels.resumeNudges}</Button>
            )}
            {(entry.ci.nudgesPaused || entry.ci.reportedBy !== undefined) && inboxLabels.dismissCi && (
              <Button variant="ghost" size="sm" data-inbox-ci-dismiss onClick={() => onCiAction(entry, 'dismiss')}>{inboxLabels.dismissCi}</Button>
            )}
          </div>
        )}
        {snoozingKey === entry.key && snoozeChoices()}
        {entry.snoozed && inboxLabels && onUnsnooze && (
          <div className="px-4 pb-2 pl-[42px]">
            <Button variant="ghost" size="sm" data-inbox-unsnooze onClick={() => onUnsnooze(entry.key)}>{inboxLabels.unsnooze}</Button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={dialogLabel}
      // A drawer, not a floating card: the quiet surface rules (hairline, one
      // soft shadow, Inter, flat controls) without the 14px card radius.
      className={`ui-surface fixed right-0 bottom-0 w-80 bg-[var(--bg-mantle)] z-50 flex flex-col font-sans notification-panel-enter${picking ? ' wmux-inbox-picking' : ''}`}
      style={{
        // Hang under the titlebar (#1747). On Windows the top-right
        // TITLEBAR_HEIGHT strip belongs to the native caption buttons
        // (titleBarOverlay), drawn by the OS above any z-index, so a drawer
        // starting at top: 0 put its close button under them.
        top: TITLEBAR_HEIGHT,
        borderLeft: '1px solid var(--surface-hairline)',
        boxShadow: 'var(--surface-shadow)',
      }}
      {...tokenAttrs('bgMantle', 'bg')}
    >
      {/* Header */}
      <div className="flex flex-col gap-2 px-4 pb-2.5 pt-3" style={HAIRLINE}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-semibold leading-5 text-[var(--text-main)]" {...tokenAttrs('textMain', 'text')}>{dialogLabel}</span>
            {unreadCount > 0 && <Badge>{unreadCount}</Badge>}
          </div>
          <Button ref={closeBtnRef} variant="icon" className="h-7 w-7 shrink-0" onClick={onClose} aria-label={closeLabel}>
            <IconX size={12} />
          </Button>
        </div>
        {modeControl}
        {altBody ? null : picking ? (
          // While anything is picked the header acts on the picks.
          <div className="-ml-2.5 flex flex-wrap items-center gap-1" data-inbox-bulk>
            {/* The count on its own line: the actions stay together on the next. */}
            <span className="ui-note w-full px-2.5" aria-live="polite">{inboxLabels.picked}</span>
            <Button variant="ghost" size="sm" onClick={() => onBulk?.('read')}>{inboxLabels.markRead}</Button>
            <Button variant="ghost" size="sm" onClick={() => onBulk?.('unread')}>{inboxLabels.markUnread}</Button>
            <Button variant="ghost" size="sm" onClick={() => onBulk?.('archive')}>{inboxLabels.archive}</Button>
            {onBulkSnooze && <Button variant="ghost" size="sm" data-inbox-bulk-snooze onClick={onBulkSnooze}>{inboxLabels.snooze}</Button>}
            {snoozingKey === BULK_SNOOZE && <div className="w-full">{snoozeChoices()}</div>}
          </div>
        ) : hasRows && (
          <div className="-ml-2.5 flex flex-wrap items-center gap-1">
            {/* Global mark-all-read (T2). Placed FIRST per plan. */}
            <Button
              ref={markAllReadBtnRef}
              variant="ghost"
              size="sm"
              onClick={onMarkAllRead}
              aria-label={markAllReadLabel}
            >
              {markAllReadLabel}
            </Button>
            {/* Per-workspace mark-all-read (legacy behavior). */}
            <Button
              variant="ghost"
              size="sm"
              onClick={onMarkWorkspaceRead}
              aria-label={markWorkspaceReadLabel}
            >
              {markWorkspaceReadLabel}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="hover:text-[var(--accent-red)]"
              onClick={onClear}
              {...tokenAttrs('danger', 'accent')}
            >
              {clearLabel}
            </Button>
          </div>
        )}
      </div>
      <div role="status" aria-live="polite" data-inbox-note className={note ? 'ui-note px-4 py-2' : 'sr-only'} style={note ? HAIRLINE : undefined}>{note ?? ''}</div>

      {securityNotices && securityNotices.length > 0 && (
        <SecurityNoticesSection
          items={securityNotices}
          headingLabel={securityHeadingLabel}
          goToPaneLabel={securityGoToPaneLabel}
          ackLabel={securityAckLabel}
          onGoToPane={(notice) => onSecurityGoToPane?.(notice)}
          onAcknowledge={(notice) => onSecurityAcknowledge?.(notice)}
        />
      )}

      {altBody && <div data-catchup-body className="flex-1 overflow-y-auto">{altBody}</div>}
      {/* Kept mounted under Catch up: its listeners and scroll stay for the visit. */}
      <div ref={listRef} hidden={!!altBody} onScroll={onListScroll} onKeyDown={onListKeyDown} data-notification-list className="flex-1 overflow-y-auto">
        {!hasRows ? (
          // A pinned notice above is not "no notifications".
          securityNotices && securityNotices.length > 0 ? null : <div className="flex items-center justify-center h-full text-[13px] text-[var(--text-sub)]" {...tokenAttrs('textSub', 'text')}>
            {emptyLabel}
          </div>
        ) : (
          <>
            {todos.length > 0 && (
              <div role="group" aria-label={inboxLabels?.needsYou} data-inbox-group="todo">
                <div className="ui-note px-4 pb-1 pt-2.5" aria-hidden="true">{inboxLabels?.needsYou}</div>
                {todos.map(renderEntry)}
              </div>
            )}
            {news.length > 0 && (
              <div role="group" aria-label={todos.length > 0 ? inboxLabels?.everythingElse : undefined} data-inbox-group="news">
                {/* Named only below Needs you: alone it is just the list. */}
                {todos.length > 0 && <div className="ui-note px-4 pb-1 pt-2.5" aria-hidden="true">{inboxLabels?.everythingElse}</div>}
                {news.map(renderEntry)}
              </div>
            )}
            {snoozed.length > 0 && inboxLabels && (
              <div role="group" aria-label={inboxLabels.snoozed} data-inbox-group="snoozed">
                <button
                  type="button"
                  data-inbox-snoozed-fold
                  aria-expanded={snoozedOpen}
                  onClick={() => onToggleSnoozed?.()}
                  className="ui-note flex w-full items-center gap-1 px-4 pb-1 pt-2.5 text-left"
                >
                  <span aria-hidden="true" className="inline-flex transition-transform" style={{ transform: snoozedOpen ? 'rotate(90deg)' : undefined }}><IconChevron size={10} /></span>
                  {inboxLabels.snoozed} <span className="tabular-nums">{snoozed.length}</span>
                </button>
                {snoozedOpen && snoozed.map(renderEntry)}
              </div>
            )}
          </>
        )}
      </div>

      {/* Footer */}
      {toggleHintLabel && (
        <div className="ui-note px-4 py-2.5" style={{ borderTop: '1px solid var(--surface-hairline)' }}>
          {toggleHintLabel}
        </div>
      )}
    </div>
  );
}

// ─── Container (store-wired) ──────────────────────────────────────────────────

const NONE: Workspace[] = [];
const EMPTY: Record<string, never> = {};
const NO_IDS: string[] = [];
/** A to-do's polite line stays this long. */
const NOTE_MS = 4000;

export default function NotificationPanel() {
  const t = useT();
  const toggleKey = useShortcutLabel('toggleNotifications');
  const notifications = useStore((s) => s.notifications);
  const notificationPanelVisible = useStore((s) => s.notificationPanelVisible);
  const toggleNotificationPanel = useStore((s) => s.toggleNotificationPanel);
  const markRead = useStore((s) => s.markRead);
  const markAllReadForWorkspace = useStore((s) => s.markAllReadForWorkspace);
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const securityNotices = useStore((s) => s.securityNotices);

  const firstUnreadRef = useRef<HTMLDivElement>(null);
  const markAllReadBtnRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const sorted = useMemo(() => sortNotificationsDesc(notifications), [notifications]);
  // Read only while the panel is open: a closed panel must not re-render on
  // every agent status change.
  const workspaces = useStore((s) => (s.notificationPanelVisible ? s.workspaces : NONE));
  const surfaceAgent = useStore((s) => (s.notificationPanelVisible ? s.surfaceAgent : EMPTY));
  const surfaceAgentStatus = useStore((s) => (s.notificationPanelVisible ? s.surfaceAgentStatus : EMPTY));
  const surfacePendingQuestion = useStore((s) => (s.notificationPanelVisible ? s.surfacePendingQuestion : EMPTY));
  const a2aTasks = useStore((s) => (s.notificationPanelVisible ? s.a2aTasks : EMPTY));
  const actors = useStore((s) => (s.notificationPanelVisible ? s.roomActors : EMPTY));
  // `t` stays the same function across a locale change: the rows' words
  // are read again when it changes.
  const locale = useStore((s) => s.locale);
  const displayById = useMemo(() => {
    const out: Record<string, NotifDisplay> = {};
    if (!notificationPanelVisible) return out;
    const seenPty = new Set<string>();
    const state = { workspaces, surfaceAgent, surfaceAgentStatus, surfacePendingQuestion };
    for (const n of sorted) {
      // Newest first: a pane's newest agent row is the one its live question
      // belongs to.
      const latest = (n.category === 'approval' || n.category === 'agent-turn') && !!n.ptyId && !seenPty.has(n.ptyId);
      if (latest && n.ptyId) seenPty.add(n.ptyId);
      out[n.id] = describeNotification(n, state, t, latest);
    }
    return out;
  }, [notificationPanelVisible, sorted, workspaces, surfaceAgent, surfaceAgentStatus, surfacePendingQuestion, t]);
  const pinnedSecurityNotices = useMemo(
    () => pinSecurityNotices(securityNotices, workspaces),
    [securityNotices, workspaces],
  );

  // ─── The Inbox's rows ──────────────────────────────────────────────────────
  const inbox = useInboxRows(notificationPanelVisible);
  const supervisor = useSupervisorRecords(notificationPanelVisible);
  const ciTodos = usePrCiTodos(notificationPanelVisible);
  // Approvals answered only in Fleet's approvals tab: browser help requests
  // and Claude's plan dialogs. MCP prompts and A2A run requests are not
  // listed: their dialog is already on screen over this panel.
  const browserHelpRequests = useStore((s) => (s.notificationPanelVisible ? s.browserHelpRequests : EMPTY));
  const browserHelpOrder = useStore((s) => (s.notificationPanelVisible ? s.browserHelpOrder : NO_IDS));
  const helpItems = useMemo(() => selectApprovalInbox({
    mcpPrompts: EMPTY, mcpPromptOrder: NO_IDS, pendingExecuteApprovals: EMPTY, pendingExecuteApprovalOrder: NO_IDS,
    browserHelpRequests, browserHelpOrder,
  }), [browserHelpRequests, browserHelpOrder]);
  const { plans, settled: plansSettled } = usePlanApprovalsRead(notificationPanelVisible);
  const planPtys = useMemo(() => new Set(plans.map((p) => p.sessionId)), [plans]);
  // Panes whose agent waits on its terminal prompt, in the owner's
  // workspaces (Fleet's set: no bot workers).
  const ownerWorkspaces = useStore((s) => (s.notificationPanelVisible ? selectOwnerWorkspaces(s) : NONE));
  // A help request has no creation time: the first time the panel saw it
  // stands in, so its rank holds for the visit. A prompt to-do takes its
  // pane's newest Needs-you notification's time, else the same.
  const helpSeenRef = useRef(new Map<string, number>());
  const promptSeenRef = useRef(new Map<string, number>());
  const prompts = useMemo<InboxEntry[]>(() => {
    const seen = promptSeenRef.current;
    // Until the first plans read answers, a plan dialog's pane would show
    // as a prompt and then swap to its plan: list none before then.
    if (!plansSettled) { seen.clear(); return []; }
    const newestApproval = new Map<string, number>();
    for (const n of sorted) {
      if (n.category === 'approval' && n.ptyId && !newestApproval.has(n.ptyId)) newestApproval.set(n.ptyId, n.timestamp);
    }
    const out = promptEntries(ownerWorkspaces, surfaceAgent, surfaceAgentStatus, planPtys, (ptyId) => {
      const at = newestApproval.get(ptyId) ?? seen.get(ptyId) ?? Date.now();
      seen.set(ptyId, at);
      return at;
    });
    const listed = new Set(out.map((e) => (e.source === 'prompt' ? e.ptyId : '')));
    for (const pty of [...seen.keys()]) if (!listed.has(pty)) seen.delete(pty);
    return out;
  }, [plansSettled, sorted, ownerWorkspaces, surfaceAgent, surfaceAgentStatus, planPtys]);
  const entries = useMemo<InboxEntry[]>(() => {
    const seen = helpSeenRef.current;
    const help = helpEntries(helpItems, (key) => {
      const at = seen.get(key) ?? Date.now();
      seen.set(key, at);
      return at;
    }, (requestId) => browserHelpRequests[requestId]?.workspaceId);
    const listedHelp = new Set(help.map((e) => e.key));
    for (const key of [...seen.keys()]) if (!listedHelp.has(key)) seen.delete(key);
    // A plan or prompt to-do stands for its pane's newest Needs-you notification.
    const shadowed = new Set(planPtys);
    for (const e of prompts) if (e.source === 'prompt') shadowed.add(e.ptyId);
    return hideShadowedApprovalNotif([
      ...sorted.map(notificationEntry),
      ...botEntries(inbox.rows),
      ...a2aEntries(a2aTasks, inbox.marks, Date.now(), isChannelMentionTask),
      ...supervisorEntries(supervisor.records),
      ...ciEntries(ciTodos),
      ...help,
      ...planEntries(plans),
      ...prompts,
    ], shadowed);
  }, [sorted, inbox.rows, inbox.marks, a2aTasks, supervisor.records, ciTodos, helpItems, browserHelpRequests, plans, planPtys, prompts]);
  // Each row keeps the group it had when the visit saw it (orderInboxRows),
  // so reading one never moves it out from under the keyboard.
  const ranksRef = useRef<InboxRanks>(NO_INBOX_RANKS);
  const order = useMemo(() => orderInboxRows(ranksRef.current, entries), [entries]);
  useEffect(() => {
    ranksRef.current = notificationPanelVisible ? order.ranks : NO_INBOX_RANKS;
  }, [order, notificationPanelVisible]);
  const [opened, setOpened] = useState<InboxEntry | null>(null);
  // A prompt to-do whose pane a plan now lists does not linger beside it.
  const groups = useMemo(() => groupInbox(order.ordered, dropShadowedOpened(opened, planPtys)), [order, opened, planPtys]);
  // The Snoozed fold starts folded each visit; its rows join the keys open.
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [snoozingKey, setSnoozingKey] = useState<string | null>(null);
  const listed = useMemo(() => [...groups.todos, ...groups.news, ...(snoozedOpen ? groups.snoozed : [])], [groups, snoozedOpen]);
  const orderedKeys = useMemo(() => listed.map((e) => e.key), [listed]);
  const firstRowKey = listed.find((e) => !e.snoozed && ((e.todo && !e.gone) || (!e.todo && !e.read)))?.key ?? null;
  const count = listed.filter((e) => !e.gone && !e.snoozed && (e.todo || !e.read)).length;

  const [selection] = useState(createInboxSelection);
  const picks = useInboxPicks(selection);
  useEffect(() => {
    selection.setPickable(groups.news.filter((e) => !e.gone).map((e) => e.key));
  }, [groups, selection]);

  // Inbox or Catch up; a visit starts on the Inbox unless the launch open
  // asked for Catch up. Catch up is read the first time the visit shows it,
  // and held until the panel closes.
  const [mode, setMode] = useState<'inbox' | 'catchUp'>('inbox');
  const [catchUpWanted, setCatchUpWanted] = useState(false);
  useEffect(() => {
    if (!notificationPanelVisible) { setMode('inbox'); setCatchUpWanted(false); return; }
    if (useStore.getState().takeNotificationPanelStartView() === 'catchUp') setMode('catchUp');
  }, [notificationPanelVisible]);
  useEffect(() => { if (mode === 'catchUp') setCatchUpWanted(true); }, [mode]);
  const catchUpLoad = useCatchUp(notificationPanelVisible && catchUpWanted);
  const [note, setNote] = useState<string | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const say = useCallback((text: string) => {
    setNote(text);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), NOTE_MS);
  }, []);
  useEffect(() => () => clearTimeout(noteTimer.current), []);
  // A visit ends on close: the opened row, the picks and the line go with it.
  useEffect(() => {
    if (notificationPanelVisible) return;
    setOpened(null);
    setNote(null);
    setSnoozedOpen(false);
    setSnoozingKey(null);
    selection.clear();
  }, [notificationPanelVisible, selection]);

  const inboxDisplay = useMemo(() => {
    const out: Record<string, InboxRowDisplay> = {};
    // A snoozed row says until when, in place of its other line.
    const snoozedLabel = (key: string, rowUntil?: number): string | undefined => {
      // A bot row carries its end; an A2A task's is in the marks main sends.
      const until = rowUntil ?? inbox.marks[key]?.snoozeUntil;
      if (until === undefined) return t('git.wt.snoozedUntilChange');
      return t('inbox.snoozedUntil', { time: new Date(until).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) });
    };
    for (const e of [...groups.todos, ...groups.news, ...groups.snoozed]) {
      if (e.source === 'bot') {
        const row = e.row;
        const bot = (row.botId && actors[row.botId]?.name) || t('inbox.bot');
        out[e.key] = {
          title: `${bot} · ${t(botKindKey(row))}`,
          // A routine's row, and a question main words, is its card's title: main's words of it in the reader's language.
          body: e.gone ? t('inbox.gone') : (row.kind === 'routine' && routineCardText({ kind: 'routine', title: row.title }, t)?.title)
            || (row.notice && noticeText({ kind: 'question', actor: { kind: 'system' }, notice: row.notice }, t)?.title) || row.title,
          ...(row.workItem ? { label: `#${row.workItem.n} ${row.workItem.title}` } : {}),
          ...(row.itemState ? { label: itemStateLabel(row.itemState, t) } : {}),
          ...(row.outside ? { outside: true } : {}),
          ...(e.snoozed ? { label: snoozedLabel(e.key, row.snoozeUntil) } : {}),
        };
      } else if (e.source === 'a2a') {
        const to = e.task.metadata.to;
        out[e.key] = {
          title: `${to.displayName || to.name} · ${t('inbox.kind.task')}`,
          body: e.gone ? t('inbox.gone') : a2aQuestion(e.task) || e.task.metadata.title,
          ...(e.snoozed ? { label: snoozedLabel(e.key) } : {}),
        };
      } else if (e.source === 'ci') {
        const ci = e.ci;
        // A paused PR no pane shows has no pty; an empty id would match any
        // browser or board surface.
        const ws = ci.ptyId ? workspaces.find((w) => findWorkspaceSurfaceByPtyId(w, ci.ptyId)) : undefined;
        // Check names come from the repository's workflows: one plain line.
        const checks = ci.failing.length > 0 ? ` · ${untrustedLine(ci.failing.join(', '))}` : '';
        const paused = ci.nudgesPaused ? ` · ${t('inbox.ci.paused', { count: ci.cycles ?? 0 })}` : '';
        out[e.key] = {
          // A PR a task's report named, graded red by main: that task's title (its owner's or worker's words).
          title: `${ws?.name ?? (ci.reportedBy ? untrustedLine(ci.reportedBy) : t('inbox.ci.pane'))} · ${t('inbox.kind.ci')}`,
          // The pause goes before the check names: the body is one clamped line.
          body: e.gone ? t('inbox.gone') : `#${ci.prNumber}${paused}${checks}`,
        };
      } else if (e.source === 'plan') {
        const plan = e.plan;
        const ws = workspaces.find((w) => w.id === plan.workspaceId)
          ?? workspaces.find((w) => findWorkspaceSurfaceByPtyId(w, plan.sessionId));
        const text = plan.summary || plan.question;
        out[e.key] = {
          // The daemon names the agent by its slug: show its display name.
          title: [ws?.name, agentRow(plan.agent)?.display ?? plan.agent, t('inbox.kind.plan')].filter(Boolean).join(' · '),
          // The plan's title or the dialog's question (the agent's words);
          // a dialog the daemon could not tie to its call has neither.
          body: e.gone ? t('inbox.gone') : text ? untrustedLine(text) : t('fleet.plan.title'),
        };
      } else if (e.source === 'prompt') {
        const ws = workspaces.find((w) => w.id === e.workspaceId);
        out[e.key] = {
          title: [ws?.name?.trim(), e.agent, t('inbox.kind.prompt')].filter(Boolean).join(' · '),
          // A fixed line: the screen's text and the command never show here.
          body: e.gone ? t('inbox.gone') : t('inbox.prompt.body'),
        };
      } else if (e.source === 'help') {
        const ws = workspaces.find((w) => w.id === e.workspaceId);
        out[e.key] = {
          title: [ws?.name, t('inbox.kind.browserHelp')].filter(Boolean).join(' · '),
          // The agent's words: one plain line.
          body: e.gone ? t('inbox.gone') : untrustedLine(e.help.prompt),
        };
      } else if (e.source === 'supervisor') {
        const r = e.record;
        // The reason is the supervisor's own words: one plain, cut line.
        out[e.key] = {
          title: `${r.supervisorName} · ${t('inbox.kind.supervisor')}`,
          body: untrustedLine(r.reason),
          label: t('inbox.supervisor.canceled', { count: r.count, workspaces: r.byWorkspace.map((w) => `${w.workspaceName} ${w.count}`).join(', ') }),
        };
      }
    }
    return out;
  }, [groups, actors, t, locale, inbox.marks, workspaces]);

  const entryOf = useCallback((key: string) => listed.find((e) => e.key === key), [listed]);
  const toggleRead = useCallback((key: string) => {
    const e = entryOf(key);
    if (!e || e.gone) return;
    if (e.todo) { say(t('inbox.note.todo')); return; }
    if (e.source === 'notification') {
      if (e.read) useStore.getState().markUnread(e.notif.id);
      else useStore.getState().markRead(e.notif.id);
    } else if (e.source === 'bot') {
      inbox.mark([{ key, op: e.read ? 'unread' : 'read' }]);
    } else if (e.source === 'supervisor') {
      supervisor.mark([e.record.id], e.read ? 'unread' : 'read');
    }
  }, [entryOf, inbox, supervisor, say, t]);
  const archive = useCallback((key: string): boolean => {
    const e = entryOf(key);
    if (!e || e.gone) return false;
    if (e.todo) { say(t('inbox.note.todo')); return false; }
    if (e.source === 'notification') useStore.getState().removeNotification(e.notif.id);
    else if (e.source === 'bot') { inbox.mark([{ key, op: 'archive' }]); dismissLooks([e]); }
    else if (e.source === 'supervisor') supervisor.mark([e.record.id], 'archive');
    return true;
  }, [entryOf, inbox, supervisor, say, t]);
  const pick = useCallback((key: string, range: boolean) => {
    const e = entryOf(key);
    if (e?.todo) { say(t('inbox.note.todo')); return; }
    if (e && !e.gone) selection.toggle(key, range);
  }, [entryOf, selection, say, t]);
  // S: open a row's snooze choices, or wake a snoozed row. A to-do may be
  // snoozed (it still counts on its source's badge); a notification may not.
  const snooze = useCallback((key: string) => {
    const e = entryOf(key);
    if (!e || !inboxSnoozable(e)) { say(t('inbox.note.notSnoozable')); return; }
    if (e.snoozed) { inbox.mark([{ key, op: 'unsnooze' }]); return; }
    setSnoozingKey(key);
  }, [entryOf, inbox, say, t]);
  // Esc or Cancel: focus goes back where the choices were opened from.
  const snoozingRef = useRef<string | null>(null);
  useEffect(() => { snoozingRef.current = snoozingKey; }, [snoozingKey]);
  const cancelSnooze = useCallback(() => {
    const key = snoozingRef.current;
    snoozingRef.current = null;
    setSnoozingKey(null);
    requestAnimationFrame(() => {
      const from = key === BULK_SNOOZE
        ? panelRef.current?.querySelector<HTMLElement>('[data-inbox-bulk-snooze]')
        : key ? rowFocusTarget(listRef.current, key) : null;
      (from ?? closeBtnRef.current)?.focus({ preventScroll: true });
    });
  }, []);
  const chooseSnooze = useCallback((choice: SnoozeChoice) => {
    const until = snoozeUntil(choice, Date.now());
    const targets = snoozingKey === BULK_SNOOZE
      ? listed.filter((e) => selection.keys().has(e.key) && inboxSnoozable(e) && !e.snoozed)
      : listed.filter((e) => e.key === snoozingKey && inboxSnoozable(e));
    const patches = targets.map((e) => inboxSnoozePatch(e, until));
    for (let i = 0; i < patches.length; i += INBOX_LIMITS.PATCH_MAX) inbox.mark(patches.slice(i, i + INBOX_LIMITS.PATCH_MAX));
    if (snoozingKey === BULK_SNOOZE) selection.clear();
    // A snoozed row leaves for the fold: focus goes to the row after it.
    const at = orderedKeys.indexOf(snoozingKey ?? '');
    const next = at < 0 ? undefined : orderedKeys[at + 1] ?? orderedKeys[at - 1];
    setSnoozingKey(null);
    requestAnimationFrame(() => {
      const row = next ? rowFocusTarget(listRef.current, next) : null;
      (row ?? closeBtnRef.current)?.focus({ preventScroll: true });
    });
  }, [snoozingKey, listed, selection, inbox, orderedKeys]);
  // Resume nudges or Dismiss removes the button that had focus: once the list
  // shows the result, focus goes to the row (if it stays), the next row, or Close.
  const ciFocusRef = useRef<{ key: string; next?: string } | null>(null);
  useEffect(() => {
    const pending = ciFocusRef.current;
    if (!pending) return;
    const item = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-inbox-key]') ?? [])].find((el) => el.dataset.inboxKey === pending.key);
    if (item?.querySelector('[data-inbox-ci-resume]')) return;
    ciFocusRef.current = null;
    requestAnimationFrame(() => {
      const row = (item ? rowFocusTarget(listRef.current, pending.key) : null)
        ?? (pending.next ? rowFocusTarget(listRef.current, pending.next) : null);
      (row ?? closeBtnRef.current)?.focus({ preventScroll: true });
    });
  }, [listed]);
  // A focused row that leaves (a plan or help request answered elsewhere, a
  // task that stopped waiting) would drop focus to the page: the row now in
  // its place takes it, else the one above, else Close.
  const focusedRowRef = useRef<{ key: string; at: number } | null>(null);
  const orderedKeysRef = useRef(orderedKeys);
  useEffect(() => {
    const list = listRef.current;
    if (!notificationPanelVisible || !list) return undefined;
    const onFocusIn = (e: FocusEvent) => {
      const key = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-inbox-key]')?.dataset.inboxKey;
      focusedRowRef.current = key ? { key, at: orderedKeysRef.current.indexOf(key) } : null;
    };
    list.addEventListener('focusin', onFocusIn);
    return () => list.removeEventListener('focusin', onFocusIn);
  }, [notificationPanelVisible]);
  useEffect(() => {
    orderedKeysRef.current = orderedKeys;
    const held = focusedRowRef.current;
    if (!held || orderedKeys.includes(held.key)) return;
    focusedRowRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const next = orderedKeys[Math.min(Math.max(held.at, 0), orderedKeys.length - 1)];
    ((next ? rowFocusTarget(listRef.current, next) : null) ?? closeBtnRef.current)?.focus({ preventScroll: true });
  }, [orderedKeys]);
  const dropPicks = useCallback((): boolean => {
    if (selection.keys().size === 0) return false;
    selection.clear();
    return true;
  }, [selection]);
  // Every notification and every unread piece of bot news.
  const markAllRead = useCallback(() => {
    // The action also clears paneNotificationRing as part of the global
    // "seen everything" semantics (see notificationSlice.markAllRead).
    useStore.getState().markAllRead();
    inbox.mark(listed.filter((e) => e.source === 'bot' && !e.todo && !e.read && !e.gone && !e.snoozed).map((e) => ({ key: e.key, op: 'read' as const })));
    supervisor.mark(listed.flatMap((e) => (e.source === 'supervisor' && !e.read ? [e.record.id] : [])), 'read');
  }, [inbox, supervisor, listed]);
  const bulk = useCallback((op: InboxBulkOp) => {
    const plan = inboxBulkPlan(listed, selection.keys(), op);
    const st = useStore.getState();
    for (const id of plan.notifIds) {
      if (op === 'read') st.markRead(id);
      else if (op === 'unread') st.markUnread(id);
      else st.removeNotification(id);
    }
    for (const patches of plan.patches) inbox.mark(patches);
    supervisor.mark(plan.supervisorIds, op);
    if (op === 'archive') dismissLooks(listed.filter((e) => selection.keys().has(e.key) && !e.todo && !e.gone));
  }, [inbox, supervisor, listed, selection]);

  const onListKeyDown = useInboxKeyboard({
    listRef,
    // Mounted while the list is empty, unlike Mark all read.
    fallbackFocusRef: closeBtnRef,
    orderedKeys,
    onToggleRead: toggleRead,
    onArchive: archive,
    onPick: pick,
    onSnooze: snooze,
    onDropPicks: dropPicks,
    onMarkAllRead: markAllRead,
  });

  // ─── Esc to close ──────────────────────────────────────────────────────────
  // Picks are dropped first; Shift+Esc is the list's (mark all read).
  useEffect(() => {
    if (!notificationPanelVisible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.shiftKey) return;
      e.preventDefault();
      // Open snooze choices close first, wherever focus went.
      if (snoozingRef.current !== null) cancelSnooze();
      else if (selection.keys().size > 0) selection.clear();
      else toggleNotificationPanel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [notificationPanelVisible, toggleNotificationPanel, selection, cancelSnooze]);

  // ─── Outside click to close ────────────────────────────────────────────────
  // Deferred one tick (the PresetPicker / create-channel pattern) so the
  // press that opened the panel cannot also close it. Capture phase: xterm
  // stops propagation of some presses (Shift/Option+click in a
  // mouse-tracking terminal), which a bubbling listener would never see.
  //
  // A press inside a browser pane's <webview> lands in the guest page and
  // never reaches this document; the window blurs and the <webview> becomes
  // the active element instead, so that is treated as an outside press too.
  // (A press on the titlebar's drag region reaches neither — known gap.)
  useEffect(() => {
    if (!notificationPanelVisible) return;
    const close = () => useStore.getState().setNotificationPanelVisible(false);
    const onDown = (e: MouseEvent) => {
      if (isOutsidePanelPress(e.target, panelRef.current)) close();
    };
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    const onBlur = () => {
      // activeElement settles after the blur event; read it a tick later.
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (document.activeElement?.tagName === 'WEBVIEW') close();
      }, 0);
    };
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', onDown, true);
      window.addEventListener('blur', onBlur);
    }, 0);
    return () => {
      clearTimeout(timer);
      clearTimeout(blurTimer);
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [notificationPanelVisible]);

  // ─── Initial focus: the first to-do or unread row, else markAllRead (D5) ───
  // Deferred with requestAnimationFrame so the enter animation has flipped
  // the panel into the visible DOM tree before focus moves. The ref follows
  // the newest render, so a row that arrived in between is the one focused,
  // never a row it demoted.
  useEffect(() => {
    if (!notificationPanelVisible) return;
    const raf = requestAnimationFrame(() => {
      // Opened on Catch up (the launch open), the list is hidden: its rows
      // cannot take focus, and Catch up focuses its own first row.
      const row = firstUnreadRef.current;
      if (row?.isConnected && !row.closest('[hidden]')) {
        row.focus();
      } else if (panelRef.current?.contains(document.activeElement)) {
        // Catch up already focused its first row: leave it there.
      } else if (markAllReadBtnRef.current) {
        markAllReadBtnRef.current.focus();
      } else {
        // No ordinary rows: the first pinned security notice, else Close
        // (bot rows may still be on their way).
        (firstPinnedButton(panelRef.current, null) ?? closeBtnRef.current)?.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [notificationPanelVisible]);

  // ─── Focus after acknowledging a pinned notice ─────────────────────────────
  // Its buttons leave the DOM with it; focus goes to the notice that took its
  // place, else Mark all read (acknowledging adds a read row, so it is there),
  // never to <body>.
  const focusAfterAckRef = useRef<{ nextId: string | null } | null>(null);
  useLayoutEffect(() => {
    const pending = focusAfterAckRef.current;
    if (!pending) return;
    focusAfterAckRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    (firstPinnedButton(panelRef.current, pending.nextId) ?? markAllReadBtnRef.current)?.focus();
  }, [securityNotices]);

  // ─── Scroll-position restore (cmux parity) ─────────────────────────────────
  // On open: restore the offset saved at close, unless new notifications
  // arrived while closed — then snap to top (list is newest-first). The
  // decision is computed synchronously at effect time (BEFORE the memory-sync
  // effect below overwrites `newestId`), and applied in a rAF registered
  // AFTER the focus effect above so the scrollTop write lands after any
  // implicit scroll caused by `.focus()`.
  useEffect(() => {
    if (!notificationPanelVisible) return;
    const liveNewestId =
      sortNotificationsDesc(useStore.getState().notifications)[0]?.id ?? null;
    const target = resolveRestoredScrollTop(panelScrollMemory, liveNewestId);
    // Keep memory coherent with what we actually applied, so a
    // snap-to-top open followed by a scroll-less close doesn't
    // resurrect the pre-snap offset on the next open.
    panelScrollMemory.scrollTop = target;
    const raf = requestAnimationFrame(() => {
      if (listRef.current) listRef.current.scrollTop = target;
    });
    return () => cancelAnimationFrame(raf);
  }, [notificationPanelVisible]);

  // While open, keep the "newest notification the panel has seen" marker in
  // sync so the reopen comparison above only fires for arrivals-while-CLOSED.
  useEffect(() => {
    if (!notificationPanelVisible) return;
    panelScrollMemory.newestId = sorted[0]?.id ?? null;
  }, [notificationPanelVisible, sorted]);

  if (!notificationPanelVisible) return null;

  const handleListScroll: React.UIEventHandler<HTMLDivElement> = (e) => {
    panelScrollMemory.scrollTop = e.currentTarget.scrollTop;
  };

  const handleNotifClick = (notif: Notification) => {
    // Full click-jump: workspace + pane + surface (+ zoom coherence), the
    // same path the OS toast click takes. ptyId is the strongest signal;
    // surfaceId survives PTY reconnects (panel entries can be old);
    // workspaceId remains the app-level fallback — focusNotificationTarget
    // handles the whole cascade, so no separate setActiveWorkspace call.
    //
    // Codex review catch: do NOT pre-mark read here. focusNotificationTarget
    // marks-read-and-clears-ring together, but only for notifications it
    // still SEES as unread at that moment — if this click's own notif.id was
    // the surface's only unread entry and we'd already marked it read above,
    // the helper would find nothing unread, `markedAny` stays false, and the
    // pane keeps a stale flash/glow ring despite the user having just
    // visited it. Let the helper observe the real pre-click state instead.
    focusNotificationTarget(() => useStore.getState(), {
      ptyId: notif.ptyId ?? null,
      surfaceId: notif.surfaceId ?? null,
      workspaceId: notif.workspaceId,
    });
    // Guaranteed fallback: a pure workspace-level record (no ptyId/
    // surfaceId) or a surface that's fully gone (pane closed, not just a
    // reconnected PTY) never reaches focusNotificationTarget's internal
    // mark-read loop — that loop only runs inside its ptyId/surfaceId match
    // branches. Re-check post-jump so the click always marks read; this is
    // a no-op when the jump above already marked it (the common case).
    if (!useStore.getState().notifications.find((n) => n.id === notif.id)?.read) {
      markRead(notif.id);
    }
  };

  const handleNotifKey = (e: React.KeyboardEvent, notif: Notification) => {
    if (e.nativeEvent.isComposing || e.key === 'Process') return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleNotifClick(notif);
    }
  };

  // Enter on a bot or A2A row jumps to where it is answered: the bot's chat
  // (a card's thread, a work item in its Work panel) or the asking pane.
  // Opening news reads it; an opened to-do lingers once it leaves.
  const handleEntryOpen = (entry: InboxEntry) => {
    if (entry.source === 'notification') { handleNotifClick(entry.notif); return; }
    // Only a to-do lingers once it leaves: opening news keeps it.
    if (entry.todo) setOpened(entry);
    // A plan dialog or a browser help request is answered in Fleet's
    // approvals tab, never here: open it there on this item.
    if (entry.source === 'plan' || entry.source === 'help') {
      const st = useStore.getState();
      st.setFleetFocusApprovalKey(entry.key);
      st.setFleetActiveTab('approvals');
      st.setFleetViewVisible(true);
      st.setNotificationPanelVisible(false);
      return;
    }
    // A terminal prompt is answered in its pane: go there.
    if (entry.source === 'prompt') {
      focusNotificationTarget(() => useStore.getState(), { ptyId: entry.ptyId, surfaceId: entry.surfaceId, workspaceId: entry.workspaceId });
      useStore.getState().setNotificationPanelVisible(false);
      return;
    }
    if (entry.source === 'ci') {
      // A paused PR no pane shows: its pull request is where to look.
      if (!entry.ci.ptyId) { void window.electronAPI?.shell?.openExternal?.(entry.ci.url); return; }
      focusNotificationTarget(() => useStore.getState(), { ptyId: entry.ci.ptyId });
      return;
    }
    if (entry.source === 'a2a') {
      const to = entry.task.metadata.to;
      focusNotificationTarget(() => useStore.getState(), { workspaceId: to.workspaceId, surfaceId: to.surfaceId ?? null });
      return;
    }
    // A supervisor record opens where the supervisor is chosen.
    if (entry.source === 'supervisor') {
      if (!entry.read) supervisor.mark([entry.record.id], 'read');
      const st = useStore.getState();
      st.openSettingsTab('roles');
      // With Settings already open the route does not change, so close the Inbox here.
      st.setNotificationPanelVisible(false);
      return;
    }
    const row = entry.row;
    if (!row.todo && !row.read && !entry.gone) inbox.mark([{ key: row.key, op: 'read' }]);
    const target = row.target;
    const st = useStore.getState();
    if (target.kind === 'card') {
      if (row.botId) st.openBotFromInbox({ botId: row.botId, thread: { workspaceId: target.workspaceId, threadId: target.threadId as ThreadId } });
    } else if (target.kind === 'look') {
      st.openBotFromInbox({ botId: target.botId });
    } else if (target.kind === 'item') {
      st.openBotFromInbox({ botId: target.botId, workItem: target.n });
    }
  };

  // Clear empties the news: every notification and every piece of bot news
  // (archived). To-dos stay; they leave once answered.
  const handleClear = () => {
    useStore.getState().clearNotifications();
    const news = listed.filter((e) => e.source === 'bot' && !e.todo && !e.gone && !e.snoozed);
    inbox.mark(news.map((e) => ({ key: e.key, op: 'archive' as const })));
    dismissLooks(news);
    supervisor.mark(listed.flatMap((e) => (e.source === 'supervisor' && !e.snoozed ? [e.record.id] : [])), 'archive');
  };

  // Acknowledging is the store (unpin; a read row joins the list) and main
  // (forget it, so a reload or another window does not pin it again).
  const handleSecurityAcknowledge = (notice: SecurityNotice) => {
    const idx = securityNotices.findIndex((n) => n.id === notice.id);
    const rest = securityNotices.filter((n) => n.id !== notice.id);
    focusAfterAckRef.current = { nextId: rest[Math.min(idx, rest.length - 1)]?.id ?? null };
    useStore.getState().acknowledgeSecurityNotice(notice.id);
    void window.electronAPI?.notification?.acknowledgeSecurityNotice?.(notice.id)?.catch(() => undefined);
  };

  const handleSecurityGoToPane = (notice: SecurityNotice) => {
    focusNotificationTarget(() => useStore.getState(), { ptyId: notice.ptyId });
    handleSecurityAcknowledge(notice);
  };

  return (
    <NotificationPanelView
      notifications={sorted}
      displayById={displayById}
      unreadCount={count}
      dialogLabel={t('notification.title')}
      emptyLabel={t('notification.empty')}
      toggleHintLabel={toggleKey ? t('notification.toggle', { key: toggleKey }) : ''}
      markAllReadLabel={t('notification.markAllRead')}
      markWorkspaceReadLabel={t('notification.markWorkspaceRead')}
      closeLabel={t('notification.close')}
      clearLabel={t('notification.clear')}
      onNotifClick={handleNotifClick}
      onNotifKeyDown={handleNotifKey}
      onClose={toggleNotificationPanel}
      onMarkAllRead={markAllRead}
      onMarkWorkspaceRead={() => markAllReadForWorkspace(activeWorkspaceId)}
      onClear={handleClear}
      securityNotices={pinnedSecurityNotices}
      securityHeadingLabel={t('notification.security.heading')}
      securityGoToPaneLabel={t('notification.security.goToPane')}
      securityAckLabel={t('notification.security.ack')}
      onSecurityGoToPane={handleSecurityGoToPane}
      onSecurityAcknowledge={handleSecurityAcknowledge}
      todos={groups.todos}
      news={groups.news}
      snoozed={groups.snoozed}
      snoozedOpen={snoozedOpen}
      onToggleSnoozed={() => setSnoozedOpen((v) => !v)}
      snoozingKey={snoozingKey}
      onSnoozeChoice={chooseSnooze}
      onSnoozeCancel={cancelSnooze}
      onBulkSnooze={() => setSnoozingKey(BULK_SNOOZE)}
      onUnsnooze={(key) => inbox.mark([{ key, op: 'unsnooze' }])}
      onCiAction={(entry, action) => {
        if (entry.source !== 'ci') return;
        if (action === 'pr') { void window.electronAPI?.shell?.openExternal?.(entry.ci.url); return; }
        if (action === 'resume' || action === 'dismiss') {
          const at = orderedKeys.indexOf(entry.key);
          ciFocusRef.current = { key: entry.key, next: at < 0 ? undefined : orderedKeys[at + 1] ?? orderedKeys[at - 1] };
          const api = window.electronAPI?.metadata;
          void (action === 'resume' ? api?.prCiTodoResume?.(entry.ci.url) : api?.prCiTodoDismiss?.(entry.ci.url));
          return;
        }
        handleEntryOpen(entry);
      }}
      inboxDisplay={inboxDisplay}
      inboxLabels={{
        needsYou: t('inbox.group.needsYou'),
        everythingElse: t('inbox.group.everythingElse'),
        picked: t('inbox.picked', { count: picks.size }),
        markRead: t('inbox.markRead'),
        markUnread: t('inbox.markUnread'),
        archive: t('inbox.archive'),
        pick: t('inbox.pick'),
        outside: t('inbox.outside'),
        snooze: t('git.wt.snoozeAction'),
        snoozed: t('git.wt.snoozed'),
        unsnooze: t('git.wt.unsnooze'),
        snoozeFor: t('git.wt.snoozeFor'),
        snoozeCancel: t('git.wt.snoozeCancel'),
        snoozeChoices: {
          hour: t('git.wt.snooze.hour'),
          day: t('git.wt.snooze.day'),
          week: t('git.wt.snooze.week'),
          change: t('git.wt.snooze.change'),
        },
        goToPane: t('notification.security.goToPane'),
        openPullRequest: t('inbox.ci.openPullRequest'),
        resumeNudges: t('inbox.ci.resume'),
        resumeNudgesHint: t('inbox.ci.resumeHint'),
        dismissCi: t('inbox.ci.dismiss'),
      }}
      picks={picks}
      note={note}
      firstRowKey={firstRowKey}
      onEntryOpen={handleEntryOpen}
      onPick={pick}
      onBulk={bulk}
      onListKeyDown={onListKeyDown}
      firstUnreadRef={firstUnreadRef}
      markAllReadBtnRef={markAllReadBtnRef}
      closeBtnRef={closeBtnRef}
      listRef={listRef}
      onListScroll={handleListScroll}
      panelRef={panelRef}
      modeControl={(
        <SegmentedControl
          value={mode}
          onValueChange={setMode}
          ariaLabel={t('inbox.catchUp.modeLabel')}
          data-testid="inbox-mode"
          className="self-start"
          options={[
            { value: 'inbox', label: t('inbox.catchUp.modeInbox') },
            { value: 'catchUp', label: t('inbox.catchUp.modeCatchUp') },
          ]}
        />
      )}
      altBody={mode === 'catchUp' ? <CatchUpPane load={catchUpLoad} onClose={toggleNotificationPanel} say={say} /> : undefined}
    />
  );
}
