// ─── A suggestion the owner started, and its words ───────────────────────
//
// Start (a look's suggestion, shared/botLookAround.ts) drafts its ask into
// the bot's message box and records it here. An owner message to that bot
// (from any surface) carries the suggestion id on its `human` wake
// (shared/wake.ts), which makes it outside-tainted (wakeTaint.ts), since the
// drafted words came from what the bot read, when:
// - the draft is still in the box (pending: from Start until the renderer
//   says the words left it), whatever the message says; a message never
//   uses it up, so a failed send's retry is marked too; or
// - the message holds a run of a started ask's words (sharesDraftWords),
//   for LOOK_PENDING_MS after Start, so words pasted back after a clear
//   are marked too.
// A message marked that did not need it costs an approval prompt, never a
// clean turn. In memory only: a restart forgets it, and the box's line too.

import { sharesDraftWords } from '../../shared/botLookAround';

/** How long a started suggestion's words mark the owner's messages. */
export const LOOK_PENDING_MS = 24 * 3_600_000;
/** Started asks kept per bot. */
const ASKS_MAX = 10;

interface Started { suggestionId: string; ask: string; at: number }

/** The draft in the box, per bot. */
const pending = new Map<string, Started>();
/** Started asks, per bot, newest last. */
const asks = new Map<string, Started[]>();

/** The owner started `suggestionId` of `botId`; `ask` is in the box now. */
export function setPendingSuggestion(botId: string, suggestionId: string, ask: string, now = Date.now()): void {
  const s = { suggestionId, ask, at: now };
  pending.set(botId, s);
  asks.set(botId, [...(asks.get(botId) ?? []).filter((x) => now - x.at < LOOK_PENDING_MS && x.suggestionId !== suggestionId), s].slice(-ASKS_MAX));
}

/** The drafted words left the box (sent, cleared or retyped). Returns the
 *  suggestion that was drafted, if any. */
export function clearPendingSuggestion(botId: string): string | undefined {
  const p = pending.get(botId);
  pending.delete(botId);
  return p?.suggestionId;
}

/** Whether a draft waits in `botId`'s box. */
export function hasPendingSuggestion(botId: string, now = Date.now()): boolean {
  const p = pending.get(botId);
  return !!p && now - p.at < LOOK_PENDING_MS;
}

/** The suggestion the owner's message `text` to `botId` carries, or
 *  undefined (see above). Nothing is used up. */
export function suggestionOfMessage(botId: string, text: string, now = Date.now()): string | undefined {
  const p = pending.get(botId);
  if (p && now - p.at < LOOK_PENDING_MS) return p.suggestionId;
  if (p) pending.delete(botId);
  const live = (asks.get(botId) ?? []).filter((x) => now - x.at < LOOK_PENDING_MS);
  if (live.length === 0) asks.delete(botId);
  else asks.set(botId, live);
  return [...live].reverse().find((x) => sharesDraftWords(x.ask, text))?.suggestionId;
}

/** Test-only. */
export function __resetLookPendingForTesting(): void {
  pending.clear();
  asks.clear();
}
