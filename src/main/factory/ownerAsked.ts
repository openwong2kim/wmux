// ─── Owner-asked cards — the owner's own request in a tainted conversation ──
//
// A conversation that took in outside text saves nothing that runs later on
// its own (conversationMarks.ts): its text could steer what is saved. When
// the owner's own message asks for it (a routine, a note in the bot's notes,
// a change to their profile), the write becomes an approval card instead
// (approvals.ts proposeOwnerAsked) that shows the owner's message and the
// whole change, and only the owner's Approve on that desktop card saves it.
//
// This module holds the proof that the running turn is on the owner's own
// words: the `human` card the room store holds as the owner's, named by the
// running wake (its clientMessageId, or its run). Never the wake's text: main
// builds `human` wakes from bot-written text too (a gardener's or a plan's
// answer), and those name no owner card. A message to several bots or to the
// whole room is no instruction to this bot alone, so it proves nothing.

import { dmThreadId, type RoomCard, type ThreadId } from '../../shared/room';
import type { Handoff } from '../../shared/handoff';
import type { WakeItem } from '../../shared/wake';
import { getBotRuntime } from './BotRuntime';
import { DISMISSED_ANSWER, getHandoffRouter, isSameAnswer, summarizeHandoff } from './handoffRouter';
import { humanCardIdOfRun } from './humanMessage';
import { getRoomWriter, type RoomWriter } from './roomWriter';
import { currentWakeItem, getWakeQueue } from './wakeQueue';
import { cardWakes, cardWords, ownerAddresses } from './webAddresses';

/** The longest piece of the owner's message a card quotes. */
export const OWNER_EXCERPT_MAX = 200;

export interface OwnerCardProof {
  /** The wake that runs on the owner's card. */
  wakeId: string;
  cardId: string;
  /** The card's thread, which the wake runs in. */
  threadId: ThreadId;
  /** The start of the owner's message, as the card stores it, on one line. */
  excerpt: string;
}

/** The start of an owner card's words, on one line. Pure. */
export function ownerExcerpt(card: Pick<RoomCard, 'title' | 'body'>): string {
  const text = (card.body?.trim() ? card.body : card.title).replace(/\s+/g, ' ').trim();
  return text.length > OWNER_EXCERPT_MAX ? `${text.slice(0, OWNER_EXCERPT_MAX - 1)}…` : text;
}

/** The start of a long message and the words around the address `url` in it, on
 *  one line; null: it is not in it, or the message is short enough to be quoted
 *  whole. Pure. */
export function excerptAround(words: string, url: string): string | null {
  const text = words.replace(/\s+/g, ' ').trim();
  if (text.length <= OWNER_EXCERPT_MAX) return null;
  const word = [...text.matchAll(/\S+/g)].find((m) => ownerAddresses(m[0]).urls.includes(url));
  if (!word) return null;
  const from = Math.max(0, Math.min(word.index - Math.max(0, Math.floor((OWNER_EXCERPT_MAX - word[0].length) / 2)), text.length - OWNER_EXCERPT_MAX));
  const end = from + OWNER_EXCERPT_MAX;
  return `${from > 0 ? `${text.slice(0, Math.min(from, OWNER_EXCERPT_MAX / 4))}… ` : ''}${text.slice(from, end)}${end < text.length ? '…' : ''}`;
}

/** The owner's `human` card wake `item` runs on, or null: none named, not
 *  stored as the owner's, in another thread, or a message to several bots.
 *  Never throws. */
export function ownerCardProof(
  item: Pick<WakeItem, 'id' | 'workspaceId' | 'threadId' | 'reason'> | null,
  writer: Pick<RoomWriter, 'get'> | null,
): OwnerCardProof | null {
  try {
    if (!item || !writer || item.reason.kind !== 'human' || !item.threadId) return null;
    const r = item.reason;
    if (r.room || r.roomWide || r.roomAnswerer) return null;
    for (const id of new Set([r.clientMessageId, humanCardIdOfRun(r.runId)])) {
      if (typeof id !== 'string' || !id) continue;
      const card = writer.get(item.workspaceId, id);
      if (card && card.kind === 'human' && card.actor.kind === 'human' && card.threadId === item.threadId) {
        return { wakeId: item.id, cardId: card.id, threadId: card.threadId, excerpt: ownerExcerpt(card) };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** The message the running wake `item` works on now (BotRuntime.ts currentMessage). */
function messageOf(botId: string, item: WakeItem): WakeItem {
  return getBotRuntime()?.currentMessage(botId) ?? item;
}

/** ownerCardProof for the wake `botId` runs now, when the queue and the
 *  runtime agree on which wake that is: of the message it took in last
 *  (Add now), else its own. `wakeId` is the running wake's. Never throws. */
export function runningOwnerCardProof(botId: string): OwnerCardProof | null {
  try {
    const item = currentWakeItem(botId);
    if (!item || getBotRuntime()?.currentTurn(botId)?.wakeId !== item.id) return null;
    const proof = ownerCardProof(messageOf(botId, item), getRoomWriter());
    return proof && { ...proof, wakeId: item.id };
  } catch {
    return null;
  }
}

/** What the owner themselves wrote in the message or the answer wake `item`
 *  runs on, or '': the card the room store holds as theirs, or an answer in
 *  their own words. Not a message drafted from a look's suggestion, a picked
 *  option or a closed question: those are the bot's words. Never throws. */
export function ownerWordsOf(
  item: Pick<WakeItem, 'workspaceId' | 'reason'> | null,
  writer: Pick<RoomWriter, 'get'> | null,
  handoff: (id: string) => Handoff | null | undefined,
  /** Every wake on record: another bot's of the same message may tell that
   *  it was a suggestion's. */
  wakes: readonly Pick<WakeItem, 'reason'>[] = [],
): string {
  try {
    const r = item?.reason;
    if (item && r?.kind === 'human' && !r.suggestion && !r.drafted) {
      for (const id of new Set([r.clientMessageId, humanCardIdOfRun(r.runId)])) {
        const card = typeof id === 'string' && id ? writer?.get(item.workspaceId, id) : null;
        if (card && card.kind === 'human' && card.actor.kind === 'human') return cardWakes(card.id, wakes) === 'suggestion' ? '' : cardWords(card);
      }
    }
    if (r?.kind === 'handoff') {
      const h = handoff(r.handoffId);
      if (h?.kind !== 'answer' || h.from.kind !== 'human' || h.guestSourced === true || h.payload.body === DISMISSED_ANSWER) return '';
      const ask = h.replyTo ? handoff(h.replyTo) : null;
      return ask && !ask.payload.options?.some((o) => isSameAnswer(h.payload.body, o)) ? h.payload.body : '';
    }
    return '';
  } catch {
    return '';
  }
}

/** Whether `item` is the owner's own in `botId`'s 1:1, for Add now: a run
 *  they started by hand, or a message of theirs to that bot alone, in their
 *  words. `message`: its text, when it may be added to a turn: not one with
 *  photos, nor one sent again for a new conversation or taken in before by a
 *  turn that failed (its own turn is told what that one started). Never throws. */
export function addNowOf(
  item: Pick<WakeItem, 'id' | 'workspaceId' | 'threadId' | 'reason'>,
  botId: string,
  writer: Pick<RoomWriter, 'get'> | null,
  wakes: readonly Pick<WakeItem, 'reason'>[] = [],
): { message: string | null } | null {
  const r = item.reason;
  const dm = dmThreadId(botId);
  if (r.kind === 'manual') return item.threadId === undefined || item.threadId === dm ? { message: null } : null;
  if (r.kind !== 'human' || r.suggestion || item.threadId !== dm) return null;
  const proof = ownerCardProof(item, writer);
  if (!proof || cardWakes(proof.cardId, wakes) === 'suggestion') return null;
  return { message: r.fresh || r.takenBy || writer?.get(item.workspaceId, proof.cardId)?.attachments?.length ? null : r.text };
}

/** ownerWordsOf the wake `botId` runs now and each message it took in (Add
 *  now), one after another: all are the owner's. */
export function runningOwnerWords(botId: string): string {
  const item = currentWakeItem(botId);
  const all = getBotRuntime()?.ownerMessagesOf(botId) ?? [];
  const wakes = getWakeQueue()?.list?.() ?? [];
  return (all.length > 0 ? all : [item]).map((i) => ownerWordsOf(i, getRoomWriter(), (id) => getHandoffRouter()?.get(id), wakes)).filter(Boolean).join('\n');
}

/** The running turn of a bot is on the owner's words: their message, or an
 *  answer to the bot's question (not one closed without an answer). Never
 *  throws. */
export function turnOnOwnerWords(botId: string, deps: { wake?: typeof currentWakeItem; handoff?: typeof summarizeHandoff } = {}): boolean {
  try {
    const item = (deps.wake ?? currentWakeItem)(botId);
    if (!item) return false;
    if (item.reason.kind === 'human') return true;
    if (item.reason.kind !== 'handoff') return false;
    const h = (deps.handoff ?? summarizeHandoff)(item.reason.handoffId);
    // A question the owner closed without an answer gave no instruction.
    return h?.ownerWords === true && h.dismissed !== true;
  } catch {
    return false;
  }
}
