// ─── Conversation marks — what a bot's live conversation has taken in ──────
//
// A bot's engine conversation outlives its wakes: the runtime resumes it for
// the next one (BotRuntime session()), so text a tainted turn brought in is
// still in context when a later, clean turn runs. Its mark follows the
// conversation, not the wake:
//
//   tainted      a wake run in it was started from outside text, or could
//                not be told clean (wakeTaint.ts wakeTainted)
//   signedIn     a wake run in it carried a fact of a task that used a
//                signed-in connection (wakeTaint.ts wakeSignedIn): what the
//                worker read with the owner's sign-in is in this
//                conversation. Always tainted too.
//
// Readers: memory.update (nothing is saved from a tainted conversation but
// on the owner's approval card, ownerAsked.ts), the
// handoff marks (wakeTaint.ts markSent / markForward: what a bot sends from
// one is tainted), the standing instructions (routine.set, job_set and
// workflow.create are refused from a tainted one; a new routine the owner
// asked for goes to their approval card), the attended check of a
// bot's commands and file edits (wakeTaint.ts runningWakeAttended), and the
// ways out of a signed-in one (signedInRefusal: fan-outs, worker messages
// and resumes but to its signed-in tasks, handoffs, mentions, and posts
// outside the bot's own 1:1; the cards a bot addresses to the owner,
// ask_person, approval_request, secret_request and login_request, land in
// that 1:1 and are refused anywhere else it names; a ledger_update's words
// on a task that used no signed-in connection). A wake sets the signed-in
// mark, and so does a bot reading a signed-in task's pane its owner handed
// it; a bot reads no other signed-in task's pane (input.rpc.ts refuses
// it). The runtime starts a conversation's mark when it
// spawns one (clean when fresh, from the saved session record when resumed,
// set for a guest's conversation of its own) and ends it when it ends the
// session. A mark is only ever set, never cleared, until the conversation
// starts afresh. A bot with no live conversation has no marks: a reader
// treats that as unknown. A wake that cannot be told clean of a signed-in
// task's data is held as signed-in for that wake only (holdSignedInForWake):
// readers see it, the saved record never does.

import { randomUUID } from 'node:crypto';
import { CONVERSATION_FOLDERS_MAX, NO_SEARCH_ORIGIN, UNKNOWN_FOLDER, parseSavedTextOrigin, sanitizeConversationFolders, type CardMarks } from '../../shared/room';
import type { RunNote } from '../../shared/wake';

export interface ConversationMarks {
  tainted: boolean;
  signedIn: boolean;
}

const marks = new Map<string, ConversationMarks>();
/** Bots whose running wake cannot be told clean of a signed-in task's data:
 *  read as signed-in for that wake only, never saved (holdSignedInForWake). */
const heldForWake = new Set<string>();
/** Each live conversation's id, and the bots whose live one is a wake's own
 *  (thrown away with it). */
const ids = new Map<string, string>();
const ofWake = new Set<string>();
/** Of those, a routine's own: it starts clean, with a hand-read record of its
 *  own. The bot's own conversation is shown the titles of its cards and marked
 *  when it reads them (routineWords). */
const routineOwn = new Set<string>();
/** maybeSignedIn of a wake's own conversation, gone with it. */
const maybeOfWake = new Set<string>();
/** Bots whose own conversation ran such a wake, or was shown a card of one
 *  (noteMaybeSignedIn): read by the web gate only (conversationMaybeSignedIn). */
const maybeSignedIn = new Set<string>();
/** What a bot's own conversation did, besides its marks: `connectedRead`, it
 *  read in a folder the owner connected (connectedFolders.ts); `noSearch`, in
 *  one after which it searches the web no more. Saved with it. */
export type ConversationNote = RunNote;
const notes = new Map<string, Set<ConversationNote>>();
/** The same of a wake's own conversation: gone with it, never saved. */
const wakeNotes = new Map<string, Set<ConversationNote>>();
const notesOf = (botId: string): Map<string, Set<ConversationNote>> => (ofWake.has(botId) ? wakeNotes : notes);
/** The connected folders a bot's own conversation has read, as `notes`; and a
 *  wake's own. An older record names none. */
const folders = new Map<string, Set<string>>();
const wakeFolders = new Map<string, Set<string>>();
const foldersOf = (botId: string): Map<string, Set<string>> => (ofWake.has(botId) ? wakeFolders : folders);
/** Bots with a note that is not known to be on disk, by its latest change. */
const unsavedNotes = new Map<string, number>();
let noteChanges = 0;
let saver: ((botId: string) => Promise<void>) | null = null;
let listener: ((botId: string, marks: ConversationMarks) => void) | null = null;
/** The hand-read record (handGrants.ts HandReads): told when a fresh
 *  conversation starts, and of every taint that is not a handed read's own. */
let handHooks: { otherTaint: (botId: string) => void; fresh: (botId: string) => void; other?: (botId: string) => void; aside?: (botId: string) => void; back?: (botId: string) => void; blocked?: (botId: string) => boolean } | null = null;

/** A conversation starts (or is resumed) for `botId`. `fresh`: a new
 *  conversation of the bot's own (not a resumed one, not a guest's), the
 *  only start that clears what the hand-read record holds: a resumed
 *  conversation still has in it what it read before. `other`: a resumed one
 *  that is not the one the bot had last, so what that record holds is not
 *  what this conversation read. `id`: a resumed one's (conversationId).
 *  `ofWake`: one wake's own, thrown away with it; `routine`: a routine's, with
 *  a hand-read record of its own meanwhile. `maybeSignedIn`: as saved with a
 *  resumed one. */
export function startConversation(botId: string, init: ConversationMarks, opts: { fresh?: boolean; other?: boolean; id?: string; ofWake?: boolean; routine?: boolean; maybeSignedIn?: boolean; notes?: readonly ConversationNote[]; folders?: readonly string[] } = {}): void {
  endOwn(botId);
  marks.set(botId, { tainted: init.tainted || init.signedIn, signedIn: init.signedIn });
  ids.set(botId, opts.id ?? randomUUID());
  if (opts.ofWake) ofWake.add(botId);
  if (opts.ofWake && opts.routine) {
    routineOwn.add(botId);
    handHooks?.aside?.(botId);
  }
  if (!opts.ofWake) {
    maybeSignedIn.delete(botId);
    if (opts.maybeSignedIn) maybeSignedIn.add(botId);
    notes.set(botId, new Set(opts.notes ?? []));
    folders.set(botId, new Set(opts.folders ?? []));
  }
  if (opts.fresh) handHooks?.fresh(botId);
  else if (opts.other) handHooks?.other?.(botId);
}

/** A wake's own conversation is over: nothing of it stays with the bot. */
function endOwn(botId: string): void {
  ofWake.delete(botId);
  maybeOfWake.delete(botId);
  wakeNotes.delete(botId);
  wakeFolders.delete(botId);
  if (routineOwn.delete(botId)) handHooks?.back?.(botId);
}

/** The id of the bot's live conversation, or null: saved with it, so a
 *  resumed one is known as the same. */
export function conversationId(botId: string): string | null {
  return ids.get(botId) ?? null;
}

/** The marks of the bot's live conversation, for what it writes now
 *  (RoomCard.marks, Handoff.marks): undefined when it has none. */
export function cardMarksOf(botId: string): CardMarks | undefined {
  const m = marks.get(botId);
  const conversation = ids.get(botId);
  const signedIn = m?.signedIn === true || heldForWake.has(botId);
  const maybe = maybeSignedInNoted(botId);
  const tainted = signedIn || m?.tainted === true;
  const read = foldersOfWords(botId) ?? undefined;
  if (!conversation || (!tainted && !maybe && !read)) return undefined;
  return { botId, conversation, ...(tainted ? { tainted: true as const } : {}), ...(signedIn ? { signedIn: true as const } : {}), ...(maybe ? { maybeSignedIn: true as const } : {}), ...(read ? { connectedRead: read } : {}), ...(ofWake.has(botId) ? { ofWake: true as const } : {}), ...(routineOwn.has(botId) ? { routine: true as const } : {}) };
}

/** The marks of what a bot asked wmux to write, once the wait before writing
 *  it is over: `asked` is cardMarksOf when it asked. Its conversation may have
 *  ended or taken in more since. */
export function cardMarksAfter(botId: string, asked: CardMarks | undefined): CardMarks | undefined {
  const now = cardMarksOf(botId);
  if (asked && asked.conversation !== now?.conversation) return asked;
  // Held as signed-in for the wake that asked, and that wake is over.
  return now && asked?.signedIn ? { ...now, tainted: true, signedIn: true } : now;
}

/** The owner's answer as a conversation without the question's marks gets it:
 *  their own words, or which option they picked. */
export function answerWithoutQuestion(body: string, marks: CardMarks | undefined): string {
  return marks?.option ? `Option ${marks.option} of that question (room_read shows it).` : body;
}

/** The mark that reading words with these marks would add to the bot's
 *  conversation, or null. A signed-in task's data counts whoever wrote it;
 *  outside text only in the bot's own words. Its own words from an earlier
 *  conversation count even when this one is marked by now, but for outside
 *  text in a wake's own conversation, which is marked from its start. What
 *  the bot wrote in a wake's own conversation counts for nothing here: its
 *  owner answers those cards ("answer that mail"). Not so in a routine's own
 *  conversation, which nobody answers in: yesterday's run would come back
 *  into today's as if it were clean. Nor for what a routine wrote after it
 *  went to the web (routineWords), or from a signed-in worker's report. */
export function cardMarkNews(botId: string, s: CardMarks | undefined): keyof ConversationMarks | null {
  if (!s) return null;
  // Such words never reach this bot, whichever conversation it is in.
  if ((s.signedIn || s.maybeSignedIn) && signedInStaysOut(botId)) return 'signedIn';
  const m = marks.get(botId);
  if (s.botId !== botId) return s.signedIn && !m?.signedIn ? 'signedIn' : null;
  if (s.conversation === ids.get(botId)) return null;
  if (s.ofWake && s.routine && s.signedIn) return 'signedIn';
  if (s.ofWake) return (s.routine || routineOwn.has(botId)) && s.tainted && !m?.tainted ? 'tainted' : null;
  if (s.signedIn) return 'signedIn';
  return s.tainted && !(ofWake.has(botId) && m?.tainted) ? 'tainted' : null;
}

/** Whether these are the bot's own words from a routine's conversation that
 *  had read the web, and this is not that one: a prompt shows only their
 *  title, and reading them (room_read, room_search) marks. Not for a bot kept
 *  from signed-in data when they may hold some: it gets not even the title. */
export function routineWords(botId: string, s: CardMarks | undefined): boolean {
  // What a signed-in worker of its reported is not even titled.
  if (s?.signedIn || (s?.maybeSignedIn && signedInStaysOut(botId))) return false;
  return s?.routine === true && s.tainted === true && s.botId === botId && s.conversation !== ids.get(botId);
}

/** Whether the bot's live conversation is a routine's own. */
export function inRoutineOwn(botId: string): boolean {
  return routineOwn.has(botId);
}

/** The bot's conversation ended. */
export function endConversation(botId: string): void {
  marks.delete(botId);
  ids.delete(botId);
  endOwn(botId);
  heldForWake.delete(botId);
}

/** The bot's running wake may carry a signed-in task's data but cannot be
 *  told (wakeTaint.ts wakeSignedIn 'unknown'): its conversation reads as
 *  signed-in until the wake ends (releaseWakeHold). The saved marks, and
 *  conversationMarks, do not change; the bot's own conversation stays unknown
 *  to conversationMaybeSignedIn. */
export function holdSignedInForWake(botId: string): void {
  if (!marks.has(botId)) return;
  heldForWake.add(botId);
  noteMaybeSignedIn(botId);
}

/** The bot's live conversation may hold a signed-in task's data: it searches
 *  nothing from now on (botWeb.ts), and everything else goes on. Saved with
 *  the bot's own. */
function noteMaybeSignedIn(botId: string): void {
  const m = marks.get(botId);
  if (m && ofWake.has(botId)) maybeOfWake.add(botId);
  if (!m || ofWake.has(botId) || maybeSignedIn.has(botId)) return;
  maybeSignedIn.add(botId);
  tellListener(botId, m);
}

/** Whether words with these marks may hold a signed-in task's data with no
 *  mark that says so (cardMarkNews): what the bot wrote of it in a wake's own
 *  conversation, or anyone's words from another that may have held some. */
export function maybeSignedInWords(botId: string, s: CardMarks | undefined): boolean {
  if (!s || s.conversation === ids.get(botId)) return false;
  return s.maybeSignedIn === true || (s.ofWake === true && s.signedIn === true && s.botId === botId);
}

/** Whether a listing keeps the words with these marks from the bot: they
 *  would mark its conversation, or keep it off the web. room_read shows them. */
export function wordsHeldBack(botId: string, s: CardMarks | undefined): boolean {
  return cardMarkNews(botId, s) !== null || (maybeSignedInWords(botId, s) && !maybeSignedInNoted(botId));
}

let staysOut: ((botId: string) => boolean) | null = null;

/** Which bots are kept from a signed-in task's data altogether: those whose
 *  engine searches the web by itself (shared/bot.ts botWebApart). */
export function setSignedInStaysOut(fn: ((botId: string) => boolean) | null): void {
  staysOut = fn;
}

export function signedInStaysOut(botId: string): boolean {
  try {
    return staysOut?.(botId) === true;
  } catch {
    return false;
  }
}

/** The bot was shown words with these marks: every way one conversation's
 *  words reach another comes by here (room_read and room_search, the cards and
 *  handoffs a wake's prompt holds). What a connected folder's text became
 *  there goes on being that here, whoever wrote it. */
export function noteWordsShown(botId: string, s: CardMarks | undefined): void {
  if (s?.connectedRead && s.conversation !== ids.get(botId)) noteFoldersShown(botId, s.connectedRead);
  // Left out wherever words are shown to it (cardMarkNews).
  if (signedInStaysOut(botId)) return;
  if (maybeSignedInWords(botId, s)) noteMaybeSignedIn(botId);
}

/** Whether words with these marks would bring the bot's live conversation a
 *  folder it does not have from there. */
export function bringsFolders(botId: string, s: CardMarks | undefined): boolean {
  return s?.connectedRead?.some((o) => !originsOf(botId).includes(o) && foldersOfOrigins([o]).length > 0) === true;
}

/** Whether noteMaybeSignedIn holds for the live conversation, for its saved
 *  record. */
export function maybeSignedInNoted(botId: string): boolean {
  return (ofWake.has(botId) ? maybeOfWake : maybeSignedIn).has(botId);
}

/** Whether the bot's live conversation has the note. */
export function conversationNoted(botId: string, note: ConversationNote): boolean {
  const has = notesOf(botId).get(botId)?.has(note) === true;
  if (note === 'noSearch') return has || searchesNot(originsOf(botId));
  return has && foldersOfOrigins(originsOf(botId)).length > 0;
}

/** Whether the owner keeps what one of these saved texts comes from out of web
 *  searches, as things stand now. */
const searchesNot = (origins: readonly string[]): boolean => origins.some((o) => parseSavedTextOrigin(o) !== null && savedText(o)?.includes(NO_SEARCH_ORIGIN) === true);

/** The same of its own, whatever is said of the texts it was given: for a
 *  record that names those as well. */
export function readNoSearch(botId: string): boolean {
  return notesOf(botId).get(botId)?.has('noSearch') === true;
}

/** All of them, for its saved record. */
export function conversationNotes(botId: string): ConversationNote[] {
  return ofWake.has(botId) ? [] : [...(notes.get(botId) ?? [])];
}

const originsOf = (botId: string): string[] => [...(foldersOf(botId).get(botId) ?? [])];

let savedText: (origin: string) => string[] | null = () => [UNKNOWN_FOLDER];
/** Reads the folders of a saved text's origin (savedFrom.ts); null: the owner
 *  said that text is not private. */
export function setSavedTextFolders(fn: ((origin: string) => string[] | null) | null): void {
  savedText = fn ?? (() => [UNKNOWN_FOLDER]);
}

/** The folders behind them, as things stand now: none for a saved text the
 *  owner has said is not private. An empty list is of an older record, which
 *  named none. */
export function foldersOfOrigins(origins: readonly string[]): string[] {
  if (origins.length === 0) return [UNKNOWN_FOLDER];
  return [...new Set(origins.flatMap((o) => (parseSavedTextOrigin(o) ? savedText(o) ?? [] : [o])))].filter((o) => o !== NO_SEARCH_ORIGIN);
}

/** The connected folders the bot's live conversation has read
 *  (UNKNOWN_FOLDER among them: one that is not known). */
export function conversationFolders(botId: string): string[] {
  return notesOf(botId).get(botId)?.has('connectedRead') ? foldersOfOrigins(originsOf(botId)) : [];
}

/** Where its words come from, for a record that goes with them
 *  (LedgerDispatch.readFolders); null: from no folder. A saved text is named
 *  also while the owner says it is not private: they may take that back. What
 *  decides something asks conversationNoted. */
export function foldersOfWords(botId: string): string[] | null {
  return notesOf(botId).get(botId)?.has('connectedRead') ? sanitizeConversationFolders(originsOf(botId)) ?? null : null;
}

/** The same for a text or a file it saves, which has no notes beside it. */
export function originsToSave(botId: string): string[] | null {
  const from = foldersOfWords(botId);
  // Of a full list a saved text may be dropped, and what it says with it.
  const noSearch = readNoSearch(botId) || ((from?.length ?? 0) >= CONVERSATION_FOLDERS_MAX && conversationNoted(botId, 'noSearch'));
  return noSearch ? [NO_SEARCH_ORIGIN, ...(from ?? [UNKNOWN_FOLDER])] : from;
}

/** The same for its saved record. */
export function savedConversationFolders(botId: string): string[] {
  return ofWake.has(botId) ? [] : originsOf(botId);
}

/** Words that came from connected folders are in the bot's live conversation
 *  from now on. In memory at once; on disk by saveConversationNotes, which the
 *  caller awaits before the words reach the bot. */
export function noteFoldersShown(botId: string, read: readonly string[]): void {
  if (!marks.has(botId)) return;
  if (addNotes(botId, ['connectedRead'], read) && !ofWake.has(botId)) unsavedNotes.set(botId, ++noteChanges);
}

/** Whether all the live conversation has of connected folders is what the bot
 *  itself saved of them earlier. */
export function conversationRemembers(botId: string): boolean {
  return conversationNoted(botId, 'connectedRead') && originsOf(botId).every((o) => parseSavedTextOrigin(o)?.botId === botId);
}

/** At most as many of these origins as a record holds. Past that, those the
 *  owner said are not private go first, the oldest of them; then each saved
 *  text gives way to its folders, whatever is said of it later. `foldersOf`:
 *  reads a saved text's. */
export function fitOrigins(origins: readonly string[], foldersOf: (origin: string) => string[] | null = savedText): string[] {
  const all = [...new Set(origins)];
  if (all.length <= CONVERSATION_FOLDERS_MAX) return all;
  const rule = all.filter((o) => o === NO_SEARCH_ORIGIN);
  const isLifted = (o: string): boolean => parseSavedTextOrigin(o) !== null && foldersOf(o) === null;
  const lifted = all.filter(isLifted);
  const live = all.filter((o) => o !== NO_SEARCH_ORIGIN && !isLifted(o));
  const room = CONVERSATION_FOLDERS_MAX - rule.length - live.length;
  if (room >= 0) return [...rule, ...live, ...lifted.slice(lifted.length - room)];
  return sanitizeConversationFolders([...rule, ...live.flatMap((o) => (parseSavedTextOrigin(o) ? foldersOf(o) ?? [] : [o]))]) ?? [];
}

/** Add them; whether anything is new. */
function addNotes(botId: string, add: readonly ConversationNote[], read: readonly string[]): boolean {
  const had = notesOf(botId).get(botId) ?? new Set<ConversationNote>();
  notesOf(botId).set(botId, had);
  const before = [...had, ...originsOf(botId)].join('\n');
  // An older record names none: that one stays not known.
  const known = had.has('connectedRead') && originsOf(botId).length === 0 ? [UNKNOWN_FOLDER] : originsOf(botId);
  if (add.includes('connectedRead')) {
    const all = fitOrigins([...known, ...(read.length === 0 && known.length === 0 ? [UNKNOWN_FOLDER] : read)]);
    if (all.includes(NO_SEARCH_ORIGIN)) had.add('noSearch');
    foldersOf(botId).set(botId, new Set(all.filter((o) => o !== NO_SEARCH_ORIGIN)));
  }
  for (const n of add) had.add(n);
  return [...had, ...originsOf(botId)].join('\n') !== before;
}

/** Whether a note of the bot's conversation is not known to be on disk. */
export function conversationNotesUnsaved(botId: string): boolean {
  return unsavedNotes.has(botId) && !ofWake.has(botId);
}

/** Resolves once every note of the bot's conversation is on disk (at once when
 *  they are); rejects when that failed. */
export async function saveConversationNotes(botId: string): Promise<void> {
  const change = unsavedNotes.get(botId);
  if (change === undefined || ofWake.has(botId)) return;
  if (!saver) throw new Error('nothing saves conversations');
  await saver(botId);
  // A later change is still on its way: its own save says so.
  if (unsavedNotes.get(botId) === change) unsavedNotes.delete(botId);
}

/** Note it on the bot's live conversation and resolve once that is on disk;
 *  rejects as markConversationSaved does. A wake's own conversation is never
 *  resumed, so there is nothing to save. `read`: the folders it reads in. */
export async function noteConversationSaved(botId: string, add: readonly ConversationNote[], read: readonly string[] = []): Promise<void> {
  if (!marks.has(botId)) throw new Error('no live conversation');
  if (addNotes(botId, add, read) && !ofWake.has(botId)) unsavedNotes.set(botId, ++noteChanges);
  await saveConversationNotes(botId);
}

function tellListener(botId: string, m: ConversationMarks): void {
  try {
    listener?.(botId, { ...m });
  } catch (err) {
    console.warn(`[factory] conversation mark of ${botId} not saved: ${String(err)}`);
  }
}

/** The wake that held the mark ended. */
export function releaseWakeHold(botId: string): void {
  heldForWake.delete(botId);
}

/** Set one mark on the bot's live conversation (none: nothing to mark). A
 *  signed-in one is tainted as well. `handRead`: the mark comes from the
 *  bot reading a pane handed to it, which the hand-read record tracks
 *  itself; any other mark is told to that record even when the
 *  conversation was marked already. */
export function markConversation(botId: string, mark: keyof ConversationMarks, opts: { handRead?: true } = {}): void {
  if (!opts.handRead) handHooks?.otherTaint(botId);
  const m = marks.get(botId);
  if (!m || m[mark]) return;
  m[mark] = true;
  if (mark === 'signedIn') m.tainted = true;
  tellListener(botId, m);
}

/** Set one mark and resolve once the saved conversation carries it on disk;
 *  rejects when that failed or cannot be told. For a call that may go out only
 *  after the mark: a restart must not bring the conversation back unmarked. */
export async function markConversationSaved(botId: string, mark: keyof ConversationMarks): Promise<void> {
  if (!marks.has(botId)) throw new Error('no live conversation');
  markConversation(botId, mark);
  if (!saver) throw new Error('nothing saves conversations');
  await saver(botId);
}

/** The bot's live conversation's marks, or null when it has none. */
export function conversationMarks(botId: string): ConversationMarks | null {
  const m = marks.get(botId);
  return m ? { ...m } : null;
}

/** Whether the bot's live conversation holds data from a signed-in task;
 *  a bot with no live conversation reads as yes (a bot's call runs inside
 *  its turn, which always has one). */
export function conversationSignedIn(botId: string): boolean {
  return heldForWake.has(botId) || marks.get(botId)?.signedIn !== false;
}

/** conversationSignedIn, or an earlier wake of this conversation could not be
 *  told clean of a signed-in task's data: for what leaves this computer. */
export function conversationMaybeSignedIn(botId: string): boolean {
  return maybeSignedInNoted(botId) || conversationSignedIn(botId);
}

/** Whether the bot's running wake holds its conversation as signed-in
 *  (holdSignedInForWake): the wake may carry a signed-in task's data. */
export function signedInHeldForWake(botId: string): boolean {
  return heldForWake.has(botId);
}

/** Whether the bot's live conversation has taken in outside text; a bot
 *  with no live conversation reads as yes. */
export function conversationTainted(botId: string): boolean {
  return heldForWake.has(botId) || marks.get(botId)?.tainted !== false;
}

/** Whether the bot's live conversation is known to have taken in nothing from
 *  outside: what it writes now is its own and the owner's (RoomCard.clean). */
export function conversationClean(botId: string): boolean {
  return savesHeldBy(botId) === null;
}

/** Why the bot's conversation saves nothing for a later one (or for a worker)
 *  without the owner's yes, or null: it took in outside text, or it may hold
 *  something from a signed-in app, which a later one would not know of. Every
 *  place that saves such words asks this. `tainted`: conversationTainted, or
 *  the caller's own answer to it. */
export function savesHeldBy(botId: string, tainted: (botId: string) => boolean = conversationTainted): 'tainted' | 'maybeSignedIn' | null {
  if (tainted(botId) !== false) return 'tainted';
  return maybeSignedInNoted(botId) ? 'maybeSignedIn' : null;
}

export const FOLDERS_NOT_WRITTEN = 'wmux could not save that these words come from a conversation that read the owner\'s connected folders, so they were not sent; try again';

/** Write the folders words come from to their task's row (TaskLedger.
 *  recordReadFolders); false when that is not there or failed. */
export async function wroteFolders(ports: { noteFolders?: (taskId: string, folders: readonly string[]) => Promise<boolean> }, taskId: string, folders: readonly string[]): Promise<boolean> {
  try {
    return (await ports.noteFolders?.(taskId, folders)) === true;
  } catch {
    return false;
  }
}

/** What a conversation may hold that refuses something: its marks, the web
 *  gate's note (conversationMaybeSignedIn), or panes it read (handGrants.ts). */
export type HeldBack = keyof ConversationMarks | 'maybeSignedIn' | 'reads' | 'noSearch';

/** What refused each bot something in its running turn, when it was what its
 *  conversation holds and nothing else: a new conversation offered for a
 *  refusal that would come again helps nobody (freshRun.ts). */
const refusedBy = new Map<string, Set<HeldBack>>();

export function noteMarkRefusal(botId: string, by: HeldBack): void {
  refusedBy.set(botId, (refusedBy.get(botId) ?? new Set()).add(by));
}

/** What noteMarkRefusal was told since this was last asked. */
export function takeMarkRefusals(botId: string): ReadonlySet<HeldBack> {
  const out = refusedBy.get(botId) ?? new Set<HeldBack>();
  refusedBy.delete(botId);
  return out;
}

/** What the bot's own live conversation holds now; nothing for a wake's own. */
export function heldBack(botId: string): ReadonlySet<HeldBack> {
  const out = new Set<HeldBack>();
  const m = marks.get(botId);
  if (!m || ofWake.has(botId)) return out;
  if (m.tainted) out.add('tainted');
  if (m.signedIn) out.add('signedIn');
  if (maybeSignedIn.has(botId)) out.add('maybeSignedIn');
  if (conversationNoted(botId, 'noSearch')) out.add('noSearch');
  if (handHooks?.blocked?.(botId) !== false) out.add('reads');
  return out;
}

/** What bot `botId` is told when its conversation, holding data from a
 *  signed-in task, asks to move it somewhere: `what` names the refused act.
 *  "may hold" only where its live conversation is unmarked but possibly so. */
export function signedInRefusal(what: string, botId: string, note = true): string {
  // Of the two notes, the one this conversation has (heldBack): it is
  // compared with what the turn started with.
  if (note) noteMarkRefusal(botId, conversationSignedIn(botId) ? 'signedIn' : 'maybeSignedIn');
  const may = marks.get(botId)?.signedIn === false && (heldForWake.has(botId) || maybeSignedInNoted(botId));
  return `this conversation ${may ? 'may hold' : 'holds'} data from a signed-in task, so it can't ${what}; reply to the owner in your 1:1 instead (room_post with thread_id "dm:${botId}")`;
}

/** What a bot is told when such a conversation (savesHeldBy) asks to save work
 *  that runs later (a routine, a job, a workflow). */
export const TAINTED_CONVERSATION_SAVES_NOTHING = 'this conversation has taken in outside text, or may hold something from a signed-in app, so it saves nothing that runs later, even on the owner\'s words; ask the owner to start a new conversation with you (New conversation, on your profile in the Bots page) and to ask for it again there';

/** The hand-read record's hooks (handGrants.ts). */
export function setHandReadHooks(hooks: typeof handHooks): void {
  handHooks = hooks;
}

/** Told when a mark is set (the runtime saves it with the session record). */
export function setConversationMarkListener(fn: ((botId: string, marks: ConversationMarks) => void) | null): void {
  listener = fn;
}

/** Saves a live conversation's marks and resolves once they are on disk (the
 *  runtime's, markConversationSaved). */
export function setConversationMarkSaver(fn: ((botId: string) => Promise<void>) | null): void {
  saver = fn;
}

/** Test-only. */
export function __resetConversationMarksForTesting(): void {
  saver = null;
  marks.clear();
  heldForWake.clear();
  ids.clear();
  ofWake.clear();
  maybeSignedIn.clear();
  notes.clear();
  wakeNotes.clear();
  folders.clear();
  wakeFolders.clear();
  unsavedNotes.clear();
  refusedBy.clear();
  staysOut = null;
  routineOwn.clear();
  maybeOfWake.clear();
  listener = null;
}
