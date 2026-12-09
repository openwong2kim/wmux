// ─── A bot's work items ─────────────────────────────────────────────────────
//
// What a bot has taken on, kept across its sessions and workers: a title,
// what done means, where it stands (planned, working, waiting on something,
// waiting on the owner, done, cancelled) and the work it links to (its own
// ledger tasks, workflows and questions). Only the bot adds items, through
// its work_item tool; the owner comments on them, moves them and cancels
// them from the main window. Stored per bot by main
// (main/factory/botWorkItems.ts).

/** The bot's one RPC; `action` picks what it does. */
export const WORK_ITEM_RPC = 'workItem.call' as const;

/** Owner IPC channels, main window only. Not on the bot surface. */
export const WORK_ITEM_OWNER_IPC = {
  list: 'factory:workItems:list',
  status: 'factory:workItems:status',
  comment: 'factory:workItems:comment',
} as const;

export const WORK_ITEM_LIMITS = {
  titleChars: 120,
  doneMeansChars: 300,
  noteChars: 1_000,
  waitingOnChars: 120,
  /** Why the bot closed an item as done over its open work. */
  reasonChars: 300,
  links: 8,
  linkIdChars: 128,
  /** Bot events kept per item; owner events are kept apart, as many again. */
  events: 20,
  open: 60,
  fileBytes: 256 * 1024,
  closedDays: 60,
  /** The most closed items `work_item list` with `closed` returns, newest first. */
  closedList: 20,
  writesPerWake: 30,
  commentChars: 4_000,
  /** Items one owner status call may move. */
  bulk: 60,
} as const;

export const WORK_ITEM_STALE_DAYS = { planned: 15, other: 5 } as const;

/** A waiting item checks back with its bot once per waiting episode, after
 *  this many days (main/factory/workItemCheckback.ts). */
export const CHECKBACK_AFTER_DAYS = 3;
/** Items one check-back wake names. */
export const CHECKBACK_PER_WAKE = 5;
/** Check-back wakes per bot per local day. */
export const CHECKBACK_WAKES_PER_DAY = 2;

export const WORK_ITEM_STATUSES = ['planned', 'working', 'waiting', 'needs_you', 'done', 'cancelled'] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];
export const OPEN_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set(['planned', 'working', 'waiting', 'needs_you']);
export const isOpenWorkItemStatus = (s: WorkItemStatus): boolean => OPEN_WORK_ITEM_STATUSES.has(s);

export const WORK_ITEM_LINK_KINDS = ['task', 'workflow', 'ask'] as const;
export type WorkItemLinkKind = (typeof WORK_ITEM_LINK_KINDS)[number];
/** `task`: a ledger task the bot started. `workflow`: one of its saved
 *  workflows. `ask`: a question it raised, by handoff id (its card may be
 *  raised later; main finds it on read). */
export interface WorkItemLink { kind: WorkItemLinkKind; id: string }

/** `checked_back`: the system woke the bot to re-check a waiting item.
 *  System-only: never shown to the owner. */
export type WorkItemEventKind = 'made' | 'edited' | 'status' | 'linked' | 'comment' | 'cancelled_by_owner' | 'ask_closed' | 'checked_back';
export interface WorkItemEvent {
  at: number;
  by: 'bot' | 'owner' | 'system';
  kind: WorkItemEventKind;
  /** `status`: the new status. */
  status?: WorkItemStatus;
  /** Set when the bot closed it as done over open work, with its reason. */
  forced?: true;
  reason?: string;
}

export const WORK_ITEM_TEXT_KEYS = ['title', 'doneMeans', 'note', 'waitingOn'] as const;
export type WorkItemTextKey = (typeof WORK_ITEM_TEXT_KEYS)[number];
/** Where a text field's words came from: the owner, or a bot wake known
 *  clean and not guest-sourced. Anything else (no stamp: an item written
 *  before stamps) is unknown. */
export type WorkItemTextSource = 'owner' | 'clean';

export interface WorkItem {
  /** Per bot, from a counter that never hands out a number twice. */
  n: number;
  title: string;
  doneMeans?: string;
  note?: string;
  status: WorkItemStatus;
  /** Required while `waiting`. */
  waitingOn?: string;
  /** Per text field, where its words came from (missing: unknown). */
  textFrom?: Partial<Record<WorkItemTextKey, WorkItemTextSource>>;
  /** When the current waiting episode started: the last write that set
   *  `waiting` or changed `waitingOn`. Cleared when it leaves waiting. */
  waitingSince?: number;
  /** When the system last checked back on it (no revision bump). */
  checkedBackAt?: number;
  /** Bumped on every write; owner actions name the one they saw. */
  revision: number;
  links: WorkItemLink[];
  /** Set when the owner cancelled it: the bot may not reopen it, nor add
   *  one with the same title. Cleared when the owner reopens it. */
  cancelledByOwner?: true;
  /** The owner's last comment's room post id: a retry of the same comment
   *  resends it without a second revision check or event. */
  lastCommentPostId?: string;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
  events: WorkItemEvent[];
}

export interface WorkItemsFile {
  version: 1;
  nextN: number;
  items: WorkItem[];
}

/** A link as read back: `gone` when its target no longer exists (the ledger
 *  pruned the task, the workflow was dropped). An `ask` link carries the
 *  question card once it is raised; a `task` link its pull request, from
 *  the repository facts main already holds. */
export interface WorkItemLinkView extends WorkItemLink {
  gone?: true;
  cardId?: string;
  pr?: { number: number; state: 'open' | 'merged' | 'closed' };
}

export interface WorkItemView extends Omit<WorkItem, 'links' | 'events'> {
  links: WorkItemLinkView[];
  stale: boolean;
  events: WorkItemEvent[];
}

/** Whether an open item has gone without a change for too long. Pure. */
export function workItemStale(item: Pick<WorkItem, 'status' | 'updatedAt'>, now: number): boolean {
  if (!isOpenWorkItemStatus(item.status) || item.status === 'needs_you') return false;
  const days = item.status === 'planned' ? WORK_ITEM_STALE_DAYS.planned : WORK_ITEM_STALE_DAYS.other;
  return now - item.updatedAt > days * 86_400_000;
}

export interface OwnerWorkItemsRequest { botId: string; workspaceId: string }
export interface OwnerWorkItemStatusRequest extends OwnerWorkItemsRequest {
  items: Array<{ n: number; expectedRevision: number }>;
  status: WorkItemStatus;
}
export interface OwnerWorkItemCommentRequest extends OwnerWorkItemsRequest {
  n: number;
  expectedRevision: number;
  text: string;
  clientPostId: string;
}
export type OwnerWorkItemFailure = { ok: false; code: 'operator_only' | 'invalid_request' | 'unavailable' | 'not_found' | 'revision_conflict' | 'post_failed' | 'full' };
export type OwnerWorkItemsResult = { ok: true; items: WorkItemView[] } | OwnerWorkItemFailure;
