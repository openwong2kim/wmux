// ─── Unsent words of a bot's 1:1 while its chat is closed ───────────────────
//
// Opening a bot's settings page, or another chat, unmounts the composer. Its
// text is kept here, in memory only, until the chat opens again, so Teach a
// skill (BotSkills.tsx) can add its starting sentence to what the owner had
// typed. Only a 1:1's own thread is kept: a group's thread ids are not unique
// to one chat.
import { dmThreadBot } from '../../../shared/room';

/** A post main did not take: sent again unchanged (`key`), it carries the
 *  same id, so a message already in the room is not posted twice. */
export interface FailedPost { key: string; clientPostId: string }

const drafts = new Map<string, string>();
const failed = new Map<string, FailedPost>();
/** The open chats' boxes, which take back a message that did not go. */
const open = new Map<string, (text: string, post: FailedPost | null) => void>();
let focusNext: string | null = null;

export function keptDraft(threadId: string): string {
  return drafts.get(threadId) ?? '';
}

export function keptFailedPost(threadId: string): FailedPost | null {
  return failed.get(threadId) ?? null;
}

/** The chat closed with `text` in its box (empty: nothing to keep), and
 *  `post`, its last send when that failed. */
export function keepDraft(threadId: string, text: string, post: FailedPost | null = null): void {
  const kept = !!text.trim() && !!dmThreadBot(threadId);
  if (kept) drafts.set(threadId, text);
  else drafts.delete(threadId);
  if (kept && post) failed.set(threadId, post);
  else failed.delete(threadId);
}

/** An open chat's box; returns what closes it. */
export function openDraftBox(threadId: string, take: (text: string, post: FailedPost | null) => void): () => void {
  open.set(threadId, take);
  return () => { if (open.get(threadId) === take) open.delete(threadId); };
}

/** A message whose chat closed while it was sending did not go: its words
 *  come back, to the box when the chat is open again, else before any kept
 *  since. */
export function restoreDraft(threadId: string, text: string, post: FailedPost | null = null): void {
  if (!text.trim() || !dmThreadBot(threadId)) return;
  const box = open.get(threadId);
  if (box) {
    box(text, post);
    return;
  }
  const now = keptDraft(threadId);
  keepDraft(threadId, now ? `${text.trimEnd()}\n\n${now}` : text, post);
}

/** Put a starting sentence in a closed chat's box, after the words already
 *  there, once; the chat takes focus when it opens. */
export function startDraft(threadId: string, sentence: string): void {
  const now = keptDraft(threadId);
  if (!now.includes(sentence.trim())) keepDraft(threadId, now ? `${now.trimEnd()}\n\n${sentence}` : sentence, keptFailedPost(threadId));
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
  failed.clear();
  open.clear();
  focusNext = null;
}
