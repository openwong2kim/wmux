// ─── Unsent words of a bot's 1:1 while its chat is closed ───────────────────
//
// Opening a bot's settings page, or another chat, unmounts the composer. Its
// text is kept here, in memory only, until the chat opens again, so Teach a
// skill (BotSkills.tsx) can add its starting sentence to what the owner had
// typed. Only a 1:1's own thread is kept: a group's thread ids are not unique
// to one chat.
import { dmThreadBot } from '../../../shared/room';
import type { ChatAttachment } from '../Chat/chatAttachments';

/** A post main did not take: sent again unchanged (`key`), it carries the
 *  same id, so a message already in the room is not posted twice. */
export interface FailedPost { key: string; clientPostId: string }

/** A message that came back: its words, its photos, and its last send. */
export interface ReturnedMessage { text: string; photos: ChatAttachment[]; post: FailedPost | null }

const drafts = new Map<string, { text: string; photos: readonly ChatAttachment[] }>();
const failed = new Map<string, FailedPost>();
/** Messages whose chat closed while they were sending and that did not go.
 *  Never joined to other words: each comes back alone, to an empty box, so
 *  sent again unchanged it is the same message. */
const returned = new Map<string, ReturnedMessage[]>();
/** Photos on their way into the bot's folder: in no message meanwhile. */
const moving = new Map<string, readonly string[]>();
/** The open chats, told when a message of theirs came back, or when photos
 *  set out for the folder or arrived there (`gone`: those leave the box). */
const open = new Map<string, (gone?: readonly string[]) => void>();
let focusNext: string | null = null;

export function keptDraft(threadId: string): string {
  return drafts.get(threadId)?.text ?? '';
}

export function keptPhotos(threadId: string): ChatAttachment[] {
  return [...(drafts.get(threadId)?.photos ?? [])];
}

export function keptFailedPost(threadId: string): FailedPost | null {
  return failed.get(threadId) ?? null;
}

/** The chat closed with `text` and `photos` in its box (neither: nothing to
 *  keep), and `post`, its last send when that failed. */
export function keepDraft(threadId: string, text: string, post: FailedPost | null = null, photos: readonly ChatAttachment[] = []): void {
  const kept = (!!text.trim() || photos.length > 0) && !!dmThreadBot(threadId);
  if (kept) drafts.set(threadId, { text, photos });
  else drafts.delete(threadId);
  if (kept && post) failed.set(threadId, post);
  else failed.delete(threadId);
}

/** The bot was removed: nothing of its chat is kept. */
export function dropDraft(threadId: string): void {
  keepDraft(threadId, '');
  returned.delete(threadId);
}

export function movingPhotos(threadId: string): readonly string[] {
  return moving.get(threadId) ?? [];
}

export function photosSetOut(threadId: string, paths: readonly string[]): void {
  moving.set(threadId, paths);
  open.get(threadId)?.();
}

/** They arrived, but for those not in `gone`: these leave the draft, in the
 *  open chat or in the kept one. */
export function photosArrived(threadId: string, gone: readonly string[]): void {
  moving.delete(threadId);
  if (drafts.has(threadId)) keepDraft(threadId, keptDraft(threadId), keptFailedPost(threadId), keptPhotos(threadId).filter((p) => !gone.includes(p.path)));
  open.get(threadId)?.(gone);
}

/** A chat is open; returns what closes it. */
export function openDraftBox(threadId: string, cameBack: (gone?: readonly string[]) => void): () => void {
  open.set(threadId, cameBack);
  return () => { if (open.get(threadId) === cameBack) open.delete(threadId); };
}

export function returnMessage(threadId: string, message: ReturnedMessage): void {
  if ((!message.text.trim() && message.photos.length === 0) || !dmThreadBot(threadId)) return;
  returned.set(threadId, [...(returned.get(threadId) ?? []), message]);
  open.get(threadId)?.();
}

/** The oldest message that came back, handed over once. */
export function takeReturned(threadId: string): ReturnedMessage | null {
  const [first, ...rest] = returned.get(threadId) ?? [];
  if (rest.length > 0) returned.set(threadId, rest);
  else returned.delete(threadId);
  return first ?? null;
}

/** Put a starting sentence in a closed chat's box, after the words already
 *  there, once; the chat takes focus when it opens. */
export function startDraft(threadId: string, sentence: string): void {
  const now = keptDraft(threadId);
  if (!now.includes(sentence.trim())) keepDraft(threadId, now ? `${now.trimEnd()}\n\n${sentence}` : sentence, keptFailedPost(threadId), keptPhotos(threadId));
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
  returned.clear();
  moving.clear();
  open.clear();
  focusNext = null;
}
