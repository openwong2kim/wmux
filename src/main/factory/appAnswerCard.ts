// The card that brings the owner an answer from one of their apps (appAsks.ts):
// main writes it, and its marks name a conversation that is no bot's.

import type { CardMarks, RoomCard } from '../../shared/room';

const CONVERSATION = 'app:';

export function appAnswerMarks(botId: string, readId: string): CardMarks {
  return { botId, conversation: `${CONVERSATION}${readId}`, tainted: true, signedIn: true };
}

/** By what only main writes: a bot can set a card's refs. Pure. */
export function isAppAnswer(card: Pick<RoomCard, 'actor' | 'marks'>): boolean {
  return card.actor.kind === 'system' && card.marks?.conversation.startsWith(CONVERSATION) === true;
}
