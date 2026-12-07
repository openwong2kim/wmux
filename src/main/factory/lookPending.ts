// ─── A suggestion the owner started, waiting for their message ───────────
//
// Start (a look's suggestion, shared/botLookAround.ts) drafts its ask into
// the bot's message box and records it here. The owner's next message to
// that bot takes it: its `human` wake carries the suggestion id
// (shared/wake.ts), which makes it outside-tainted (wakeTaint.ts), since its
// words came from what the bot read. Main decides; the renderer can only
// clear it (the owner cleared or retyped the box). Missing that costs an
// approval prompt, never a clean turn. In memory only: a restart forgets it.

/** How long a started suggestion waits for the owner's message. */
export const LOOK_PENDING_MS = 24 * 3_600_000;

const pending = new Map<string, { suggestionId: string; at: number }>();

/** The owner started `suggestionId` of `botId`. */
export function setPendingSuggestion(botId: string, suggestionId: string, now = Date.now()): void {
  pending.set(botId, { suggestionId, at: now });
}

/** The owner cleared or retyped the drafted words. */
export function clearPendingSuggestion(botId: string): void {
  pending.delete(botId);
}

/** Whether a started suggestion waits for `botId`. */
export function hasPendingSuggestion(botId: string, now = Date.now()): boolean {
  const p = pending.get(botId);
  return !!p && now - p.at < LOOK_PENDING_MS;
}

/** The owner's message to `botId` is being queued: the suggestion it
 *  carries, taken once, or undefined. */
export function takePendingSuggestion(botId: string, now = Date.now()): string | undefined {
  const p = pending.get(botId);
  pending.delete(botId);
  return p && now - p.at < LOOK_PENDING_MS ? p.suggestionId : undefined;
}

/** Test-only. */
export function __resetLookPendingForTesting(): void {
  pending.clear();
}
