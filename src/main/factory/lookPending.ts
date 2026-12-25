// ─── Suggestions the owner started, and their words ──────────────────────
//
// Start (a look's suggestion, shared/botLookAround.ts) drafts its ask into
// the bot's message box and records it here. An owner message to that bot
// (from any surface) carries a suggestion id on its `human` wake
// (shared/wake.ts), which makes it outside-tainted (wakeTaint.ts), since the
// drafted words came from what the bot read, when:
// - a draft is still in the box (from Start until the renderer says its
//   words left it; no time limit), whatever the message says; a message
//   never uses it up, so a failed send's retry is marked too; or
// - the message holds a run of a started ask's words (sharesDraftWords),
//   for LOOK_PENDING_MS after Start, so words pasted back after a clear
//   are marked too.
// The same words are never read as typed approval (approvals.ts). A message
// marked that did not need it costs an approval prompt, never a clean turn.
// In memory only: a restart forgets it, and the box's line with it.

import { sharesDraftWords } from '../../shared/botLookAround';

/** How long a started suggestion's words mark the owner's messages. */
export const LOOK_PENDING_MS = 24 * 3_600_000;

interface Started { suggestionId: string; ask: string; at: number; noSearch?: true; folders?: readonly string[] }

/** The drafts in the box, per bot (several Starts add up). */
const pending = new Map<string, Started[]>();
/** Started asks, per bot, newest last, kept LOOK_PENDING_MS each. */
const asks = new Map<string, Started[]>();

function live(botId: string, now: number): Started[] {
  const list = (asks.get(botId) ?? []).filter((x) => now - x.at < LOOK_PENDING_MS);
  if (list.length === 0) asks.delete(botId);
  else asks.set(botId, list);
  return list;
}

/** The owner started `suggestionId` of `botId`; `ask` is in the box now.
 *  `noSearch`: as on the suggestion (shared/botLookAround.ts). */
export function setPendingSuggestion(botId: string, suggestionId: string, ask: string, now = Date.now(), noSearch = false, folders?: readonly string[]): void {
  const s: Started = { suggestionId, ask, at: now, ...(noSearch ? { noSearch: true as const } : {}), ...(folders?.length ? { folders } : {}) };
  pending.set(botId, [...(pending.get(botId) ?? []).filter((x) => x.suggestionId !== suggestionId), s]);
  asks.set(botId, [...live(botId, now).filter((x) => x.suggestionId !== suggestionId), s]);
}

/** The drafted words left the box (sent, cleared or retyped). Returns the
 *  suggestions that were drafted. */
export function clearPendingSuggestion(botId: string): string[] {
  const p = pending.get(botId) ?? [];
  pending.delete(botId);
  return p.map((x) => x.suggestionId);
}

/** Whether a draft waits in `botId`'s box. */
export function hasPendingSuggestion(botId: string): boolean {
  return (pending.get(botId)?.length ?? 0) > 0;
}

/** The suggestion the owner's message `text` to `botId` carries, or
 *  undefined (see above). Nothing is used up. */
export function suggestionOfMessage(botId: string, text: string, now = Date.now()): string | undefined {
  const p = pending.get(botId);
  if (p && p.length > 0) return p[p.length - 1].suggestionId;
  return [...live(botId, now)].reverse().find((x) => sharesDraftWords(x.ask, text))?.suggestionId;
}

/** What the owner's message `text` to `botId` puts on its `human` wake: the
 *  suggestion it carries, and `noSearch` when any it may carry has it. */
export function suggestionOnWake(botId: string, text: string, now = Date.now()): { suggestion?: string; noSearch?: true; readFolders?: string[] } {
  const suggestion = suggestionOfMessage(botId, text, now);
  if (!suggestion) return {};
  const noSearch = pending.get(botId)?.some((x) => x.noSearch) || live(botId, now).some((x) => x.noSearch && sharesDraftWords(x.ask, text));
  return { suggestion, ...(noSearch ? { noSearch: true as const } : {}), ...draftFolders(text, [botId], now) };
}

/** Whether an owner message came from a started suggestion: a draft waits
 *  for one of `botIds`, or the text holds a started ask's words (any bot). */
export function messageFromSuggestion(text: string, botIds: readonly string[], now = Date.now()): boolean {
  if (botIds.some((id) => hasPendingSuggestion(id))) return true;
  return [...asks.keys()].some((id) => live(id, now).some((x) => sharesDraftWords(x.ask, text)));
}

/** The connected folders the suggestions in an owner message came from: those
 *  drafted for one of `botIds`, or whose words it holds (any bot's). */
export function draftFolders(text: string, botIds: readonly string[], now = Date.now()): { readFolders?: string[] } {
  const from = [...botIds.flatMap((id) => pending.get(id) ?? []), ...[...asks.keys()].flatMap((id) => live(id, now).filter((x) => sharesDraftWords(x.ask, text)))].filter((x) => x.folders);
  return from.length > 0 ? { readFolders: [...new Set(from.flatMap((x) => x.folders ?? []))] } : {};
}

/** Test-only. */
export function __resetLookPendingForTesting(): void {
  pending.clear();
  asks.clear();
}
