// ─── A bot's Work panel: its work items in groups (pure) ─────────────────
//
// The side panel of a bot's 1:1 lists the items the bot took on
// (shared/botWorkItem.ts) in groups, not columns: Needs you, In progress,
// Waiting and Planned, then the folded Snoozed, Stale and Closed. An item
// sits in one group only: a closed one in Closed; an open one the owner
// snoozed (an inbox mark, read from the inbox's own rows) in Snoozed; an
// open one gone without a change too long in Stale; the rest by status.
// Each group shows five rows, then "Show N more". BotsWorkPanel.tsx draws it.
import { WORK_ITEM_LIMITS, WORK_ITEM_STALE_DAYS, type WorkItemStatus, type WorkItemView } from '../../../shared/botWorkItem';
import type { InboxRow } from '../../../shared/inbox';
import type { BotTaskView } from '../../../shared/botTask';
import type { PaneUsageLimit } from '../../../shared/usageLimit';
import type { PaneProviderWait } from '../../../shared/providerWait';

export type WorkGroupKey = 'needs_you' | 'working' | 'waiting' | 'planned' | 'snoozed' | 'stale' | 'closed';

export const WORK_GROUP_ORDER: readonly WorkGroupKey[] = ['needs_you', 'working', 'waiting', 'planned', 'snoozed', 'stale', 'closed'];

/** The groups that start folded. */
export const FOLDED_WORK_GROUPS: ReadonlySet<WorkGroupKey> = new Set(['snoozed', 'stale', 'closed']);

/** Rows a group shows before "Show N more". */
export const WORK_GROUP_ROWS = 5;

export interface WorkGroup {
  key: WorkGroupKey;
  items: WorkItemView[];
}

/** What the inbox says of this bot's items: the ones it lists (only those
 *  can be snoozed) and, of them, the snoozed. Pure. */
export interface WorkSnoozeState {
  listed: ReadonlySet<number>;
  snoozed: ReadonlySet<number>;
}

export const NO_SNOOZE_STATE: WorkSnoozeState = { listed: new Set(), snoozed: new Set() };

export function workSnoozeState(rows: readonly InboxRow[], botId: string): WorkSnoozeState {
  const listed = new Set<number>();
  const snoozed = new Set<number>();
  for (const r of rows) {
    if (r.kind !== 'item' || r.target.kind !== 'item' || r.target.botId !== botId) continue;
    listed.add(r.target.n);
    if (r.snoozed) snoozed.add(r.target.n);
  }
  return { listed, snoozed };
}

const isClosed = (s: WorkItemStatus): boolean => s === 'done' || s === 'cancelled';

/** What holds an item's worker pane: its provider's usage limit (until
 *  `resetsAt`, once known), or the provider itself (a retry). */
export type PaneWait = { kind: 'limit'; resetsAt?: number } | { kind: 'provider' };

/** The wait of any of a worker's panes; a usage limit wins. Pure. */
export function paneWaitOf(
  ptyIds: readonly string[],
  limits: Readonly<Record<string, PaneUsageLimit>>,
  waits: Readonly<Record<string, PaneProviderWait>>,
): PaneWait | null {
  let provider = false;
  for (const id of ptyIds) {
    const limit = limits[id];
    if (limit) return { kind: 'limit', ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}) };
    if (waits[id]) provider = true;
  }
  return provider ? { kind: 'provider' } : null;
}

/**
 * The open items (in progress or planned) whose worker is held: an item's
 * `task` link names the task, the task its worker's workspace, and a pane
 * there at a usage limit or waiting on its provider holds it. Nothing is
 * stored: it ends when the pane's wait does. Pure.
 */
export function itemPaneWaits(
  items: readonly WorkItemView[],
  tasks: readonly BotTaskView[],
  panesOf: (workspaceId: string) => readonly string[],
  limits: Readonly<Record<string, PaneUsageLimit>>,
  waits: Readonly<Record<string, PaneProviderWait>>,
): Map<number, PaneWait> {
  const out = new Map<number, PaneWait>();
  for (const item of items) {
    if (item.status !== 'working' && item.status !== 'planned') continue;
    // Every linked task is checked: a usage limit on any wins over a
    // provider wait on another, whatever the links' order.
    let found: PaneWait | null = null;
    for (const link of item.links) {
      if (link.kind !== 'task' || link.gone) continue;
      const task = tasks.find((t) => t.taskId === link.id);
      if (!task || (task.stage !== 'working' && task.stage !== 'needs_input')) continue;
      const wait = paneWaitOf(panesOf(task.workerWorkspaceId ?? task.taskWorkspaceId), limits, waits);
      if (wait?.kind === 'limit') { found = wait; break; }
      if (wait && !found) found = wait;
    }
    if (found) out.set(item.n, found);
  }
  return out;
}

/** The capped connections' calls of an item's linked tasks (each task's
 *  connectorCalls, in link order), or undefined for none. Pure. */
export function itemConnectorCalls(item: WorkItemView, tasks: readonly BotTaskView[]): BotTaskView['connectorCalls'] {
  const out: NonNullable<BotTaskView['connectorCalls']> = [];
  for (const link of item.links) {
    if (link.kind !== 'task' || link.gone) continue;
    out.push(...(tasks.find((t) => t.taskId === link.id)?.connectorCalls ?? []));
  }
  return out.length > 0 ? out : undefined;
}

/** The group an item sits in: one its worker's pane holds reads as
 *  Waiting. Pure. */
export function workGroupOf(item: WorkItemView, snoozed: ReadonlySet<number>, held: ReadonlyMap<number, PaneWait> = new Map()): WorkGroupKey {
  if (isClosed(item.status)) return 'closed';
  if (snoozed.has(item.n)) return 'snoozed';
  if (held.has(item.n)) return 'waiting';
  if (item.stale) return 'stale';
  return item.status as Exclude<WorkItemStatus, 'done' | 'cancelled'>;
}

/** The non-empty groups in order, newest change first in each (Closed by
 *  when it closed). Pure. */
export function groupWorkItems(items: readonly WorkItemView[], snoozed: ReadonlySet<number>, held: ReadonlyMap<number, PaneWait> = new Map()): WorkGroup[] {
  const by = new Map<WorkGroupKey, WorkItemView[]>();
  for (const item of items) {
    const key = workGroupOf(item, snoozed, held);
    const list = by.get(key);
    if (list) list.push(item);
    else by.set(key, [item]);
  }
  const when = (i: WorkItemView, key: WorkGroupKey) => (key === 'closed' ? i.closedAt ?? i.updatedAt : i.updatedAt);
  return WORK_GROUP_ORDER.flatMap((key) => {
    const list = by.get(key);
    if (!list) return [];
    list.sort((a, b) => when(b, key) - when(a, key) || b.n - a.n);
    return [{ key, items: list }];
  });
}

/** The rows a group shows, and how many more it holds. Pure. */
export function shownWorkRows(items: readonly WorkItemView[], expanded: boolean): { rows: WorkItemView[]; more: number } {
  if (expanded || items.length <= WORK_GROUP_ROWS) return { rows: [...items], more: 0 };
  return { rows: items.slice(0, WORK_GROUP_ROWS), more: items.length - WORK_GROUP_ROWS };
}

/** Whole days a stale item has gone without a change: never fewer than
 *  the days that made it stale. Pure. */
export function workIdleDays(item: Pick<WorkItemView, 'status' | 'updatedAt'>, now: number): number {
  const threshold = item.status === 'planned' ? WORK_ITEM_STALE_DAYS.planned : WORK_ITEM_STALE_DAYS.other;
  return Math.max(threshold, Math.floor((now - item.updatedAt) / 86_400_000));
}

/** One status call's items for "Cancel all stale": each at the revision
 *  shown, at most the bulk limit. Pure. */
export function staleCancelBatch(items: readonly WorkItemView[]): Array<{ n: number; expectedRevision: number }> {
  return items.slice(0, WORK_ITEM_LIMITS.bulk).map((i) => ({ n: i.n, expectedRevision: i.revision }));
}
