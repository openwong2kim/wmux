// ─── Unsent words of a bot's 1:1 while its chat is closed ───────────────────
//
// Opening a bot's settings page, or another chat, unmounts the composer. Its
// text is kept here, in memory only, until the chat opens again, so Teach a
// skill (BotSkills.tsx) can add its starting sentence to what the owner had
// typed. Only a 1:1's own thread is kept: a group's thread ids are not unique
// to one chat.
import { dmThreadBot } from '../../../shared/room';

const drafts = new Map<string, string>();
let focusNext: string | null = null;

export function keptDraft(threadId: string): string {
  return drafts.get(threadId) ?? '';
}

/** The chat closed with `text` in its box (empty: nothing to keep). */
export function keepDraft(threadId: string, text: string): void {
  if (text.trim() && dmThreadBot(threadId)) drafts.set(threadId, text);
  else drafts.delete(threadId);
}

/** `text` was sent: a chat closed while it was sending does not bring it back. */
export function draftSent(threadId: string, text: string): void {
  if (drafts.get(threadId) === text) drafts.delete(threadId);
}

/** Put a starting sentence in a closed chat's box, after the words already
 *  there, once; the chat takes focus when it opens. */
export function startDraft(threadId: string, sentence: string): void {
  const now = keptDraft(threadId);
  if (!now.includes(sentence.trim())) keepDraft(threadId, now ? `${now.trimEnd()}\n\n${sentence}` : sentence);
  focusNext = threadId;
}

/** Whether the chat now opening was opened by startDraft (asked once). */
export function takeDraftFocus(threadId: string): boolean {
  const mine = focusNext === threadId;
  focusNext = null;
  return mine;
}

/** Tests only. */
export function __resetDraftsForTesting(): void {
  drafts.clear();
  focusNext = null;
}
