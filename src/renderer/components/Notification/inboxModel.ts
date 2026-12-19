// Adapted from stablyai/orca@f44bf463 (src/renderer/src/components/activity/inbox/activity-inbox-opened.ts), MIT
// Changed: only the opened row that lingers (groupInbox); it lingers for the
// panel's visit, and only a to-do that left.
//
// ─── The Inbox's rows: notifications, bot items and A2A tasks, one list ────
//
// Three sources meet here, all pure:
// - notifications (notificationSlice): news, with their own `read`;
// - what main gathers for the owner (shared/inbox.ts, INBOX_LIST): bot
//   to-dos and bot news, with the owner's marks applied;
// - A2A tasks waiting on input (a2aSlice): to-dos, the renderer's own
//   source; main keeps only their marks (`a2a:` keys).
// - failing required checks on a pane's PR (main/metadata/PrCiTodos.ts):
//   to-dos, one per PR head;
// - task supervisor records (main/a2a/taskSupervisorInbox.ts): news, with
//   their own `read`, kept by main apart from notifications so no mute or
//   agent action hides one.
// - Claude plan dialogs (the daemon's approval registry) and browser help
//   requests (browserHelpSlice): to-dos that Fleet's approvals tab answers;
//   Enter opens Fleet on them.
// - a local pane whose agent waits on its terminal prompt (the pane's
//   lifecycle status): a to-do that Enter takes to the pane.
// A to-do is answered where it lives: it is never read, unread, archived
// or picked here, and it leaves once its source closes it.
import type { AgentStatus, Notification, Task, Workspace } from '../../../shared/types';
import type { TaskSupervisorInboxRecord } from '../../../shared/a2aTaskSupervisor';
import type { PrCiTodo } from '../../../shared/prCiTodo';
import type { PlanApprovalView } from '../../../shared/planApproval';
import type { InboxItem as ApprovalItem } from '../../stores/selectors/approvalInbox';
import { helpApprovalKey, planApprovalKey } from '../FleetView/approvalFocusKey';
import { collectWorkspaceTerminalSurfaces } from '../../utils/paneTraversal';
import {
  INBOX_LIMITS, inboxKey, inboxMarkState,
  type InboxMark, type InboxMarkPatch, type InboxRow,
} from '../../../shared/inbox';

interface EntryBase {
  key: string;
  todo: boolean;
  read: boolean;
  at: number;
  /** An opened to-do that has since left: it lingers, muted, for the visit. */
  gone?: true;
  /** The owner snoozed it: it sits in the folded Snoozed group. */
  snoozed?: true;
}

export type InboxEntry =
  | (EntryBase & { source: 'notification'; notif: Notification })
  | (EntryBase & { source: 'bot'; row: InboxRow })
  | (EntryBase & { source: 'a2a'; task: Task; sig: string })
  | (EntryBase & { source: 'supervisor'; record: TaskSupervisorInboxRecord })
  | (EntryBase & { source: 'ci'; ci: PrCiTodo })
  | (EntryBase & { source: 'help'; help: BrowserHelpItem; workspaceId?: string })
  | (EntryBase & { source: 'plan'; plan: PlanApprovalView })
  | (EntryBase & { source: 'prompt'; ptyId: string; surfaceId: string; workspaceId: string; agent: string });

/** A browser help request as Fleet's approvals list holds it. */
export type BrowserHelpItem = Extract<ApprovalItem, { source: 'browserHelp' }>;

export const notifKey = (id: string): string => `notif:${id}`;

export function notificationEntry(notif: Notification): InboxEntry {
  return { source: 'notification', key: notifKey(notif.id), todo: false, read: notif.read, at: notif.timestamp, notif };
}

export const supervisorKey = (id: string): string => `supervisor:${id}`;

/** Task supervisor records: news, read as main keeps them. */
export function supervisorEntries(records: readonly TaskSupervisorInboxRecord[]): InboxEntry[] {
  return records.map((record) => ({ source: 'supervisor', key: supervisorKey(record.id), todo: false, read: record.read, at: record.at, record }));
}

export const ciKey = (key: string): string => `ci:${key}`;

/** Failing required checks on a pane's PR: to-dos, one per PR head, that
 *  leave once the checks go green, the PR closes or no pane shows it. */
export function ciEntries(todos: readonly PrCiTodo[]): InboxEntry[] {
  return todos.map((ci) => ({ source: 'ci', key: ciKey(ci.key), todo: true, read: false, at: ci.at, ci }));
}

/** Browser help requests (Fleet's approval rows of that source): to-dos.
 *  A request carries no creation time, so `firstSeen(key)` gives the time
 *  the panel first saw it, which keeps its rank for the visit;
 *  `workspaceOf` names the workspace that asked. */
export function helpEntries(
  items: readonly ApprovalItem[],
  firstSeen: (key: string) => number,
  workspaceOf: (requestId: string) => string | undefined,
): InboxEntry[] {
  const out: InboxEntry[] = [];
  for (const help of items) {
    if (help.source !== 'browserHelp') continue;
    const key = helpApprovalKey(help.requestId);
    const workspaceId = workspaceOf(help.requestId);
    out.push({ source: 'help', key, todo: true, read: false, at: firstSeen(key), help, ...(workspaceId ? { workspaceId } : {}) });
  }
  return out;
}

/** Claude's pending plan dialogs: to-dos, newest by when the dialog opened. */
export function planEntries(plans: readonly PlanApprovalView[]): InboxEntry[] {
  return plans.map((plan) => ({ source: 'plan', key: planApprovalKey(plan.id), todo: true, read: false, at: plan.createdAt, plan }));
}

export const promptKey = (ptyId: string): string => `prompt:${ptyId}`;

/**
 * Local panes whose agent waits on its terminal prompt: to-dos, one per
 * pane. The pane's lifecycle status (`surfaceAgent`) outlives the focus
 * clear of the unread map, so the row stays while the pane waits, focused
 * or not; the unread map covers a status that came before that. A pane with
 * no named agent, a remote pane and a pane a plan lists (`planPtys`) get
 * none; a turn that ended on a question and a shell command waiting on
 * stdin are not read here at all. `workspaces` is the owner's (no bot
 * workers); `at(ptyId)` gives each row its time. Pure.
 */
export function promptEntries(
  workspaces: readonly Workspace[],
  surfaceAgent: Readonly<Record<string, { name: string; status: AgentStatus } | undefined>>,
  surfaceAgentStatus: Readonly<Record<string, AgentStatus | undefined>>,
  planPtys: ReadonlySet<string>,
  at: (ptyId: string) => number,
): InboxEntry[] {
  const out: InboxEntry[] = [];
  for (const ws of workspaces) {
    for (const surface of collectWorkspaceTerminalSurfaces(ws)) {
      const ptyId = surface.ptyId;
      if (!ptyId || surface.remoteHostId || planPtys.has(ptyId)) continue;
      const agent = surfaceAgent[ptyId];
      const name = agent?.name?.trim();
      if (!name) continue;
      if (agent?.status !== 'awaiting_input' && surfaceAgentStatus[ptyId] !== 'awaiting_input') continue;
      out.push({ source: 'prompt', key: promptKey(ptyId), todo: true, read: false, at: at(ptyId), ptyId, surfaceId: surface.id, workspaceId: ws.id, agent: name });
    }
  }
  return out;
}

/** The opened to-do, unless it is a prompt to-do whose pane a plan now
 *  lists: the plan row stands for that pane, so it does not linger. Pure. */
export function dropShadowedOpened(opened: InboxEntry | null, planPtys: ReadonlySet<string>): InboxEntry | null {
  return opened?.source === 'prompt' && planPtys.has(opened.ptyId) ? null : opened;
}

/**
 * The entries without the Needs-you notification a plan or prompt to-do
 * stands for: for each pane one lists (`planPtys`), its newest `approval`
 * notification is left out; older ones stay. Rendering only: the record and
 * its read state are untouched, and it is listed again once the to-do
 * leaves. Pure.
 */
export function hideShadowedApprovalNotif(entries: readonly InboxEntry[], planPtys: ReadonlySet<string>): InboxEntry[] {
  if (planPtys.size === 0) return [...entries];
  const newest = new Map<string, Notification>();
  for (const e of entries) {
    if (e.source !== 'notification') continue;
    const n = e.notif;
    if (n.category !== 'approval' || !n.ptyId || !planPtys.has(n.ptyId)) continue;
    const held = newest.get(n.ptyId);
    if (!held || n.timestamp > held.timestamp) newest.set(n.ptyId, n);
  }
  const hidden = new Set([...newest.values()].map((n) => n.id));
  return entries.filter((e) => e.source !== 'notification' || !hidden.has(e.notif.id));
}

/** The longest untrusted text a row shows (a supervisor's reason). */
export const UNTRUSTED_LINE_MAX = 200;

/**
 * Untrusted words as one plain line: whitespace (newlines and tabs too)
 * collapsed, cut at `max` characters (code points) with an ellipsis. The
 * caller renders it as a text node only. Pure.
 */
export function untrustedLine(text: string, max = UNTRUSTED_LINE_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : flat;
}

/** A row from main; a snoozed one is marked so (the Snoozed group). */
export function botEntries(rows: readonly InboxRow[]): InboxEntry[] {
  return rows.map((row) => ({ source: 'bot', key: row.key, todo: row.todo, read: row.read, at: row.at, row, ...(row.snoozed ? { snoozed: true as const } : {}) }));
}

/** An A2A task's state signature, for "until it changes". */
export function a2aSig(task: Task): string {
  return `${task.status.state}:${task.status.timestamp}`.slice(0, INBOX_LIMITS.SIG_MAX);
}

/**
 * The A2A tasks that wait on this desktop's owner: in `input-required`,
 * neither a task another host sent here (`metadata.remote`: that host
 * answers) nor a channel mention (agents answer those). A task the owner
 * snoozed (a mark main keeps) is marked so (the Snoozed group). Pure.
 */
export function a2aEntries(
  tasks: Readonly<Record<string, Task>>,
  marks: Readonly<Record<string, InboxMark>>,
  now: number,
  isChannelMention: (taskId: string) => boolean,
): InboxEntry[] {
  const out: InboxEntry[] = [];
  for (const task of Object.values(tasks)) {
    if (task.status.state !== 'input-required' || task.metadata.remote || isChannelMention(task.id)) continue;
    const key = inboxKey.a2a(task.id);
    const sig = a2aSig(task);
    const at = Date.parse(task.status.timestamp) || Date.parse(task.metadata.updatedAt) || 0;
    const snoozed = inboxMarkState({ todo: true, at, sig }, marks[key], now).snoozed;
    out.push({ source: 'a2a', key, todo: true, read: false, at, task, sig, ...(snoozed ? { snoozed: true as const } : {}) });
  }
  return out;
}

/** The text of a task's status message (what it asks), or ''. Pure. */
export function a2aQuestion(task: Task): string {
  const parts = task.status.message?.parts ?? [];
  return parts.map((p) => (p.kind === 'text' ? p.text : '')).join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * The visit's rows in groups, in the order given: Needs you (to-dos), then
 * everything else, then the snoozed (folded). The last opened to-do, once
 * it has left the list, stays at the end of Needs you, marked gone, until
 * the panel closes or another row opens. Pure.
 */
export function groupInbox(ordered: readonly InboxEntry[], opened: InboxEntry | null): { todos: InboxEntry[]; news: InboxEntry[]; snoozed: InboxEntry[] } {
  const awake = ordered.filter((e) => !e.snoozed);
  const todos = awake.filter((e) => e.todo);
  const news = awake.filter((e) => !e.todo);
  if (opened && opened.todo && !ordered.some((e) => e.key === opened.key)) todos.push({ ...opened, gone: true });
  return { todos, news, snoozed: ordered.filter((e) => e.snoozed) };
}

/** Whether a row can be snoozed: what main keeps marks for (a bot row, an
 *  A2A task), not a notification or a supervisor record, nor a to-do opened
 *  and gone. Pure. */
export const inboxSnoozable = (e: InboxEntry): boolean => (e.source === 'bot' || e.source === 'a2a') && !e.gone;

/** The mark patch that snoozes a row: until a time, or until it changes
 *  (an A2A task carries its signature; main keeps no A2A tasks). Pure. */
export function inboxSnoozePatch(e: InboxEntry, until: number | null): InboxMarkPatch {
  return {
    key: e.key,
    op: 'snooze',
    ...(until !== null ? { until } : {}),
    ...(until === null && e.source === 'a2a' ? { sig: e.sig } : {}),
  };
}

export type InboxBulkOp = 'read' | 'unread' | 'archive';

/**
 * What a bulk action does to the picked rows: the notifications and
 * supervisor records it touches (by id) and the mark patches for main, in
 * calls of at most PATCH_MAX. To-dos, and rows that have gone, are skipped. Pure.
 */
export function inboxBulkPlan(entries: readonly InboxEntry[], picked: ReadonlySet<string>, op: InboxBulkOp): { notifIds: string[]; supervisorIds: string[]; patches: InboxMarkPatch[][] } {
  const notifIds: string[] = [];
  const supervisorIds: string[] = [];
  const flat: InboxMarkPatch[] = [];
  for (const e of entries) {
    if (!picked.has(e.key) || e.todo || e.gone) continue;
    if (op === 'read' && e.read) continue;
    if (op === 'unread' && !e.read) continue;
    if (e.source === 'notification') notifIds.push(e.notif.id);
    else if (e.source === 'supervisor') supervisorIds.push(e.record.id);
    else if (e.source === 'bot') flat.push({ key: e.key, op });
  }
  const patches: InboxMarkPatch[][] = [];
  for (let i = 0; i < flat.length; i += INBOX_LIMITS.PATCH_MAX) patches.push(flat.slice(i, i + INBOX_LIMITS.PATCH_MAX));
  return { notifIds, supervisorIds, patches };
}

/** The i18n key of a bot row's kind word: a card says its kind as the
 *  chat does (room.kind.*). */
export function botKindKey(row: Pick<InboxRow, 'kind' | 'cardKind'>): string {
  if (row.kind === 'routine') return 'inbox.kind.routine';
  if (row.kind === 'look') return 'inbox.kind.look';
  if (row.kind === 'item') return 'inbox.kind.item';
  if (row.kind === 'a2a') return 'inbox.kind.task';
  return row.cardKind ? `room.kind.${row.cardKind}` : 'room.kind.question';
}
