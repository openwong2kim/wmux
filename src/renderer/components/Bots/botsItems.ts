// ─── A bot's work items, as cards in its 1:1 (pure) ────────────────────────
//
// What a bot took on (shared/botWorkItem.ts) also shows in the conversation
// itself, not only in the Work side panel: each item at the time the bot
// added it (neighbours as one grouped list), drawn as it stands now, so a change (In progress → Needs you
// → Done, a pull request merged) updates the same row in place instead of
// adding lines. A closed item older than the history the chat has read stays
// in the panel only; an open one always shows, at the top of what is read
// when it is older. This module derives the card's view and places it;
// BotsItemCard.tsx draws it.
import type { WorkItemLinkView, WorkItemStatus, WorkItemView } from '../../../shared/botWorkItem';
import type { TimelineItem } from './botsTimeline';
import type { WorkState } from './botsWork';
import type { PaneWait } from './botWorkModel';
import { placeByTime, type WorkflowTimelineItem } from './botsWorkflow';

export type ItemTimelineItem = { kind: 'item'; key: string; item: WorkItemView; botId: string; workspaceId: string; at: number };

/** Items with nothing between them, drawn as one grouped list. */
export type ItemsTimelineItem = { kind: 'items'; key: string; items: WorkItemView[] };

export type ChatTimelineItem = WorkflowTimelineItem | ItemsTimelineItem;

/** The card's state mark: a muted dot while open, the needs-you dot, a
 *  success check, none when cancelled. */
export const ITEM_MARK: Record<WorkItemStatus, WorkState> = {
  planned: 'working', working: 'working', waiting: 'working', needs_you: 'needsYou', done: 'done', cancelled: 'cancelled',
};

export interface ItemPr { taskId: string; number: number; state: 'open' | 'merged' | 'closed' }

export interface ItemCardView {
  /** The status the card names: a held worker's item reads Waiting. */
  status: WorkItemStatus;
  /** The held worker's wait, when one holds it. */
  held: PaneWait | null;
  /** The one line under the title: what it waits on, else the bot's note. */
  line: string | null;
  /** The pull requests its tasks opened, in link order. */
  prs: ItemPr[];
  /** The question it waits on, when raised and still there. */
  askCardId: string | null;
  /** When it last changed (closed: when it closed). */
  lastAt: number;
}

const isClosed = (s: WorkItemStatus): boolean => s === 'done' || s === 'cancelled';

function prOf(link: WorkItemLinkView): ItemPr | null {
  if (link.kind !== 'task' || link.gone || !link.pr) return null;
  return { taskId: link.id, number: link.pr.number, state: link.pr.state };
}

export function itemCardView(item: WorkItemView, held: PaneWait | null = null): ItemCardView {
  const holding = held !== null && (item.status === 'working' || item.status === 'planned');
  const status: WorkItemStatus = holding ? 'waiting' : item.status;
  const text = (s: string | undefined): string | null => (s && s.trim() ? s.trim() : null);
  const line = item.status === 'waiting' ? text(item.waitingOn) ?? text(item.note) : text(item.note);
  const prs = item.links.map(prOf).filter((p): p is ItemPr => p !== null);
  const ask = item.status === 'needs_you' ? item.links.find((l) => l.kind === 'ask' && !l.gone && l.cardId) : undefined;
  return {
    status,
    held: holding ? held : null,
    line,
    prs,
    askCardId: ask?.cardId ?? null,
    lastAt: isClosed(item.status) ? item.closedAt ?? item.updatedAt : item.updatedAt,
  };
}

/** The items a 1:1 shows: every open one, and a closed one added since
 *  `oldest` (the oldest card the chat has read; null: none read, so none
 *  closed). Oldest first. Pure. */
export function chatWorkItems(items: readonly WorkItemView[], oldest: number | null): WorkItemView[] {
  return items
    .filter((i) => !isClosed(i.status) || (oldest !== null && i.createdAt >= oldest))
    .sort((a, b) => a.createdAt - b.createdAt || a.n - b.n);
}

/** The oldest time the timeline holds, or null. Pure. */
export function oldestShown(items: readonly TimelineItem[]): number | null {
  let oldest: number | null = null;
  for (const it of items) {
    const at = it.kind === 'message' ? it.card.at : it.kind === 'system' ? it.cards[0]?.at : it.kind === 'work' || it.kind === 'report' || it.kind === 'day' ? it.at : undefined;
    if (typeof at === 'number' && (oldest === null || at < oldest)) oldest = at;
  }
  return oldest;
}

/** The timeline with each item's card at the time the bot added it
 *  (botsWorkflow.ts placeByTime: never inside a run of bubbles). Pure. */
export function withWorkItems(items: readonly WorkflowTimelineItem[], workItems: readonly WorkItemView[], botId: string, workspaceId: string): (WorkflowTimelineItem | ItemTimelineItem)[] {
  if (workItems.length === 0) return [...items];
  const cards: ItemTimelineItem[] = workItems.map((item) => ({ kind: 'item', key: `item:${botId}:${item.n}`, item, botId, workspaceId, at: item.createdAt }));
  return placeByTime<Exclude<WorkflowTimelineItem | ItemTimelineItem, TimelineItem>>(items, cards);
}

/** Neighbouring items as one list, keyed by its first item, so one added at
 *  its end keeps the list's place. Pure. */
export function groupWorkItems(items: readonly (WorkflowTimelineItem | ItemTimelineItem)[]): ChatTimelineItem[] {
  const out: ChatTimelineItem[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (it.kind !== 'item') out.push(it);
    else if (last?.kind === 'items') last.items.push(it.item);
    else out.push({ kind: 'items', key: it.key, items: [it.item] });
  }
  return out;
}

/** How many of these items were added after the chat opened and are not
 *  counted yet; it counts them (`counted` keeps their numbers). The "N new"
 *  pill adds them as it adds new cards. */
export function countNewItems(items: readonly WorkItemView[], counted: Set<number>, openedAt: number): number {
  let added = 0;
  for (const i of items) {
    if (counted.has(i.n)) continue;
    counted.add(i.n);
    if (i.createdAt > openedAt) added++;
  }
  return added;
}
