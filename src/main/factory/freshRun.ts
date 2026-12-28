// "Run it in a new conversation": after a turn in which a bot was refused
// something because of what its conversation holds (conversationMarks.ts
// noteMarkRefusal), one card in that thread offers the owner's message again.
// Pressed, once, the same message (its photos with it) is queued with
// `fresh`, and BotRuntime starts a new conversation right before that turn.

import { RERUN_NOTICE, isRerunCard } from '../../shared/room';
import type { BotProfile } from '../../shared/bot';
import type { WakeItem } from '../../shared/wake';
import { humanCardIdOfRun } from './humanMessage';
import type { RoomWriter } from './roomWriter';
import type { WakeSinkApi } from './wakeQueue';

const CARD_KEY = 'rerun:';

/** Whether the wake runs on the owner's own stored message: main also words
 *  wakes as the owner's (an approved proposal), with a bot's text in them. */
function onOwnerCard(writer: Pick<RoomWriter, 'get'>, item: Pick<WakeItem, 'reason' | 'workspaceId'>): boolean {
  const id = item.reason.kind === 'human' ? humanCardIdOfRun(item.reason.runId) : null;
  const card = id ? writer.get(item.workspaceId, id) : null;
  return card?.kind === 'human' && card.actor.kind === 'human';
}

/** The card that offers `item`'s message again; `conversation`: the one that
 *  refused (conversationMarks.ts conversationId). */
export function offerFreshRun(writer: Pick<RoomWriter, 'get' | 'post'> | null, profile: Pick<BotProfile, 'id' | 'name' | 'workspaceId'>, item: Pick<WakeItem, 'id' | 'threadId' | 'reason' | 'workspaceId'>, conversation: string): void {
  if (!writer || !onOwnerCard(writer, item)) return;
  writer.post({
    workspaceId: profile.workspaceId,
    ...(item.threadId ? { threadId: item.threadId } : {}),
    kind: 'fact',
    actor: { kind: 'system' },
    title: `${profile.name} could not do all of this here`,
    body: 'It has read outside text, signed-in data or a folder you keep out of searches here, so it holds some things back. In a new conversation it gets your message again without what it read. This chat stays.',
    refs: { botId: profile.id },
    notice: { code: RERUN_NOTICE, args: { bot: profile.name } },
    clientPostId: `${CARD_KEY}${item.id}:${conversation}`,
  });
}

export type FreshRunResult = { ok: true } | { ok: false; code: 'not_found' | 'already_done' | 'not_started'; message: string };

const NOT_QUEUED = 'The message could not be sent again just now (the bot may be off, or its queue full); try again later.';

/** The owner pressed the card. It is marked used before anything is queued,
 *  so a card whose mark could not be written starts nothing. */
export async function runFromCard(
  writer: Pick<RoomWriter, 'get' | 'setState'> | null,
  queue: WakeSinkApi | null,
  workspaceId: string,
  cardId: string,
): Promise<FreshRunResult> {
  if (!writer || !queue) return { ok: false, code: 'not_started', message: 'The factory is not running.' };
  const card = writer.get(workspaceId, cardId);
  if (!card || !isRerunCard(card)) return { ok: false, code: 'not_found', message: 'That card offers no message to send again.' };
  if (card.state === 'resolved') return { ok: false, code: 'already_done', message: 'This message was sent again already.' };
  const [wakeId, conversation] = card.clientPostId?.startsWith(CARD_KEY) ? card.clientPostId.slice(CARD_KEY.length).split(':') : [];
  const item = wakeId ? queue.get?.(wakeId) : null;
  if (!item || !conversation || item.reason.kind !== 'human' || item.botId !== card.refs?.botId || !onOwnerCard(writer, item)) {
    return { ok: false, code: 'not_found', message: 'This message is too old to be sent again from here; send it once more yourself.' };
  }
  if (!writer.setState(workspaceId, cardId, 'resolved')) return { ok: false, code: 'not_started', message: NOT_QUEUED };
  const queued = queue.enqueue({
    botId: item.botId,
    workspaceId: item.workspaceId,
    reason: { ...item.reason, fresh: conversation },
    priority: 0,
    overCap: true,
    ...(item.threadId ? { threadId: item.threadId } : {}),
  });
  if (!queued || queued.state === 'dropped') {
    writer.setState(workspaceId, cardId, card.state);
    return { ok: false, code: 'not_started', message: NOT_QUEUED };
  }
  // "Sent" once it is on disk; pressed again, the wake already queued is the one.
  try {
    await queue.flush?.();
  } catch (err) {
    console.warn(`[factory] a message sent again is not on disk: ${String(err)}`);
    writer.setState(workspaceId, cardId, card.state);
    return { ok: false, code: 'not_started', message: 'The message could not be saved; try again.' };
  }
  return { ok: true };
}
