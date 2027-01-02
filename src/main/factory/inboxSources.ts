// ─── The owner's inbox: its items, gathered from their stores ──────────────
//
// shared/inbox.ts holds the contract. Pure but for the ports: each read
// gathers what waits on the owner now, so an item leaves the moment its own
// store closes it, and nothing here is kept.
//
// - To-dos: a bot's cards that wait on the owner (`waitsOnOwner`, the Bots
//   badge's predicate: an open question, the bot's live plan, an open
//   proposal, approval, key or login request), of a bot that still exists.
//   Also an open access request (people a bot did not let ask it), which
//   main writes in that bot's 1:1, and a long skill of its to read.
// - News: a routine's "Couldn't start" card; a bot's look around
//   suggestions (outside text, as a look's words are). Neither older than
//   INBOX_LIMITS.NEWS_MAX_AGE_MS. A "Couldn't start" card leaves when the
//   owner archives it or it ages out: a later slot of the routine being
//   queued says nothing of whether that run started.
// - News: a bot's open work items that wait on something else or have gone
//   stale (shared/botWorkItem.ts), keyed `item:<botId>:<n>`. One that waits
//   on the owner (`needs_you`) is not listed here: it labels the to-do row
//   of the question card its `ask` link raised. A listed item's row ages
//   out once its time is older than INBOX_LIMITS.MARK_TTL_MS, as long as an
//   owner's mark on it lasts, so an archived or snoozed item never comes
//   back unchanged; a change gives it a new time and it comes back as new.
//
// While Bots is off nothing is listed: nothing on the Bots page can be
// answered then, and its badge counts nothing either.
//
// `complete` names the kinds whose stores were read in full this time (the
// room writer for cards and routine cards, the look around store for
// suggestions, every bot's work items file). Only for those does a missing
// key mean the item is gone, so Bots being off or a store still starting
// never costs the owner a mark.

import { withoutMessageLinks } from '../../shared/messageLink';
import type { BotProfile } from '../../shared/bot';
import type { LookSuggestion } from '../../shared/botLookAround';
import { isNotStartedCard } from '../../shared/botRoutine';
import { WORK_ITEM_STALE_DAYS, workItemStale, type WorkItem } from '../../shared/botWorkItem';
import { livePlanIds, skillToReadBot, waitsOnOwner } from '../../shared/botsWork';
import { INBOX_LIMITS, inboxKey, type InboxItem, type InboxItemKind } from '../../shared/inbox';
import { isGuestSourcedCard, isOwnerOnlyCard, type RoomCard } from '../../shared/room';

export interface InboxSourcePorts {
  factoryOn(): boolean;
  /** Every bot, on or off; null while the bot store is not running. */
  bots(): readonly BotProfile[] | null;
  /** The owner's view of a room's cards that match (RoomWriter.ownerCards):
   *  `whole` false when the room's file could not be read; null while the
   *  room writer is not running. */
  cards(workspaceId: string, match: (c: RoomCard) => boolean): { cards: RoomCard[]; whole: boolean } | null;
  /** Null while the look around store is not running. */
  suggestions(botId: string): readonly LookSuggestion[] | null;
  /** The bot's work items; null while the store is not running or its file
   *  cannot be read. */
  workItems(botId: string): readonly WorkItem[] | null;
  now(): number;
}

export { isNotStartedCard };

const clip = (title: string): string => {
  const s = withoutMessageLinks(title);
  return s.length > INBOX_LIMITS.TITLE_MAX ? `${s.slice(0, INBOX_LIMITS.TITLE_MAX - 1)}…` : s;
};

/** A work item as inbox news: waiting, or stale; never `needs_you`. Its
 *  time is when it last changed, or, once stale, when it went stale, so
 *  going stale reads as new. Pure. */
export function workItemNews(item: WorkItem, now: number): { at: number } | null {
  if (item.status === 'needs_you') return null;
  if (workItemStale(item, now)) {
    const days = item.status === 'planned' ? WORK_ITEM_STALE_DAYS.planned : WORK_ITEM_STALE_DAYS.other;
    return { at: item.updatedAt + days * 86_400_000 };
  }
  return item.status === 'waiting' ? { at: item.updatedAt } : null;
}

/** A question card's label: the first of its bot's items that waits on
 *  the owner (`needs_you`) through this question's `ask` link. The row's
 *  sig does not carry it: a label is not a change the owner answers. Pure. */
export function workItemLabel(c: RoomCard, items: readonly WorkItem[] | null): { workItem?: { n: number; title: string } } {
  const handoffId = c.kind === 'question' ? c.refs?.handoffId : undefined;
  if (typeof handoffId !== 'string' || !items) return {};
  const item = items.find((i) => i.status === 'needs_you' && i.links.some((l) => l.kind === 'ask' && l.id === handoffId));
  return item ? { workItem: { n: item.n, title: clip(item.title) } } : {};
}

export interface InboxGathered {
  items: InboxItem[];
  /** The kinds read in full: a key of such a kind not listed is gone. */
  complete: ReadonlySet<InboxItemKind>;
}

/** What waits on the owner now. Pure but for the ports. */
export function inboxItems(p: InboxSourcePorts): InboxGathered {
  const complete = new Set<InboxItemKind>(['card', 'routine', 'look', 'item']);
  const bots = p.factoryOn() ? p.bots() : null;
  if (!bots) return { items: [], complete: new Set() };
  const now = p.now();
  const botIds = new Set(bots.map((b) => b.id));
  const out: InboxItem[] = [];
  const workItemsOf = new Map(bots.map((b) => [b.id, p.workItems(b.id)] as const));
  const workspaces = [...new Set(bots.map((b) => b.workspaceId))];
  for (const ws of workspaces) {
    // Every plan card too: a bot's live plan is its newest one.
    const read = p.cards(ws, (c) => c.state === 'open' || c.kind === 'plan' || isNotStartedCard(c));
    if (!read || !read.whole) {
      complete.delete('card');
      complete.delete('routine');
    }
    if (!read) continue;
    const cards = read.cards;
    const live = livePlanIds(cards);
    for (const c of cards) {
      // An access request (people the bot did not let ask it) and a proposed
      // folder change, which main writes in the bot's 1:1, wait on the owner
      // too. So does a skill to read.
      const accessBot = isOwnerOnlyCard(c) && c.state === 'open' && c.threadId.startsWith('dm:') ? c.threadId.slice(3) : skillToReadBot(c);
      if (accessBot && botIds.has(accessBot)) {
        out.push({
          key: inboxKey.card(c.workspaceId, c.id),
          kind: 'card',
          todo: true,
          at: c.at,
          sig: `${c.state ?? ''}:${c.seq}`,
          title: clip(c.title),
          botId: accessBot,
          workspaceId: c.workspaceId,
          cardKind: skillToReadBot(c) ? 'approval' : c.kind,
          target: { kind: 'card', workspaceId: c.workspaceId, threadId: c.threadId, cardId: c.id },
        });
        continue;
      }
      if (waitsOnOwner(c, live)) {
        if (c.actor.kind !== 'bot' || !botIds.has(c.actor.botId)) continue;
        out.push({
          key: inboxKey.card(c.workspaceId, c.id),
          kind: 'card',
          todo: true,
          at: c.at,
          // Not changedSeq: a bot's reaction is not a change the owner answers.
          sig: `${c.state ?? ''}:${c.seq}`,
          title: clip(c.title),
          botId: c.actor.botId,
          workspaceId: c.workspaceId,
          cardKind: c.kind,
          ...(c.kind === 'question' && c.notice ? { notice: c.notice } : {}),
          ...(isGuestSourcedCard(c) ? { outside: true as const } : {}),
          ...workItemLabel(c, workItemsOf.get(c.actor.botId) ?? null),
          target: { kind: 'card', workspaceId: c.workspaceId, threadId: c.threadId, cardId: c.id },
        });
        continue;
      }
      // Run again on the card resolves it: the owner has answered it.
      if (!isNotStartedCard(c) || c.state === 'resolved' || now - c.at > INBOX_LIMITS.NEWS_MAX_AGE_MS) continue;
      const botId = c.refs?.botId;
      if (typeof botId !== 'string' || !botIds.has(botId)) continue;
      out.push({
        key: inboxKey.routine(c.workspaceId, c.id),
        kind: 'routine',
        todo: false,
        at: c.at,
        sig: String(c.seq),
        title: clip(c.title),
        botId,
        workspaceId: c.workspaceId,
        cardKind: c.kind,
        target: { kind: 'card', workspaceId: c.workspaceId, threadId: c.threadId, cardId: c.id },
      });
    }
  }
  for (const bot of bots) {
    const suggestions = p.suggestions(bot.id);
    if (!suggestions) {
      complete.delete('look');
      continue;
    }
    for (const s of suggestions) {
      if (now - s.createdAt > INBOX_LIMITS.NEWS_MAX_AGE_MS) continue;
      out.push({
        key: inboxKey.look(bot.id, s.id),
        kind: 'look',
        todo: false,
        at: s.createdAt,
        sig: s.id,
        title: clip(s.title),
        botId: bot.id,
        workspaceId: bot.workspaceId,
        // A look reads the repository's PRs, issues and runs: outside text.
        outside: true,
        target: { kind: 'look', botId: bot.id, suggestionId: s.id },
      });
    }
  }
  for (const bot of bots) {
    const workItems = workItemsOf.get(bot.id) ?? null;
    if (!workItems) {
      complete.delete('item');
      continue;
    }
    for (const item of workItems) {
      const news = workItemNews(item, now);
      if (!news || now - news.at > INBOX_LIMITS.MARK_TTL_MS) continue;
      out.push({
        key: inboxKey.item(bot.id, item.n),
        kind: 'item',
        todo: false,
        at: news.at,
        sig: `${item.status}:${item.revision}`,
        title: clip(item.title),
        botId: bot.id,
        workspaceId: bot.workspaceId,
        itemState: workItemStale(item, now)
          ? { staleDays: Math.floor((now - item.updatedAt) / 86_400_000) }
          : { ...(item.waitingOn ? { waitingOn: clip(item.waitingOn) } : {}) },
        target: { kind: 'item', botId: bot.id, n: item.n },
      });
    }
  }
  return { items: out, complete };
}
