// ─── Rooms — a workspace's timeline of typed cards ─────────────────────────
//
// A room is one workspace's timeline (`getWmuxDir()/factory/rooms/<ws>.jsonl`,
// main-owned). A thread is the room's sub-timeline for one PR, issue, task,
// handoff, plan or report, a bot's 1:1 with the owner (`dm:<botId>`), or a
// group chat the owner made (`group:<groupId>`, shared/botGroup.ts);
// `general` is the room itself. Bots write cards
// with `room.post`; facts become compact `fact` cards; an `ask_person` lands
// as a `question` card backed by a WorkspaceDecision in the same thread.

import type { FactRef } from './facts';
import type { Party } from './handoff';
import type { RoomAttachment } from './roomAttachments';
import type { RoomFile } from './roomFiles';
import { normalizeRepoKey } from './repoKey';
import { BOT_ID_RE } from './bot';
import type { CardReaction } from './botGroupProtocol';
import type { WorkItemStatus } from './botWorkItem';

export type ThreadId =
  | `pr:${string}#${number}`
  | `issue:${string}#${number}`
  | `task:${string}`
  | `handoff:${string}`
  | `plan:${string}`
  | `report:${string}`
  /** A bot's 1:1 with the owner (`dm:<botId>`), in the bot's own room. */
  | `dm:${string}`
  /** A group chat the owner made (`group:<groupId>`), in its bots' room. */
  | `group:${string}`
  | 'general';

export const GENERAL_THREAD: ThreadId = 'general';

const OPAQUE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** A group chat's id (shared/botGroup.ts). */
export const GROUP_ID_RE = /^grp-[0-9a-f]{8}$/;

/** A thread id from disk or the wire, or null when it is not one. A PR or
 *  issue thread comes back in its canonical spelling (the repo key
 *  normalized: `pr:Acme/App#12` is `pr:github.com/acme/app#12`), so every
 *  spelling of one PR names one thread. */
export function parseThreadId(value: unknown): ThreadId | null {
  if (value === 'general') return 'general';
  if (typeof value !== 'string' || value.length > 240) return null;
  const numbered = /^(pr|issue):(.+)#([1-9][0-9]{0,9})$/.exec(value);
  if (numbered) {
    const key = normalizeRepoKey(numbered[2]);
    const id = key ? `${numbered[1]}:${key}#${numbered[3]}` : '';
    return id && id.length <= 240 ? (id as ThreadId) : null;
  }
  const opaque = /^(task|handoff|plan|report):(.+)$/.exec(value);
  if (opaque) return OPAQUE_RE.test(opaque[2]) ? (value as ThreadId) : null;
  const dm = /^dm:(.+)$/.exec(value);
  if (dm) return BOT_ID_RE.test(dm[1]) ? (value as ThreadId) : null;
  const group = /^group:(.+)$/.exec(value);
  if (group) return GROUP_ID_RE.test(group[1]) ? (value as ThreadId) : null;
  return null;
}

/** A bot's 1:1 thread: what the owner and that bot say to each other, apart
 *  from the room's General. */
export function dmThreadId(botId: string): ThreadId {
  return `dm:${botId}`;
}

/** The bot whose 1:1 a thread is, or null when it is no 1:1 thread. */
export function dmThreadBot(threadId: unknown): string | null {
  if (typeof threadId !== 'string' || !threadId.startsWith('dm:')) return null;
  const botId = threadId.slice(3);
  return BOT_ID_RE.test(botId) ? botId : null;
}

/** Whether `threadId` is another bot's 1:1 with the owner than `botId`'s:
 *  what the owner says there reaches no other bot (its room reads, its
 *  facts, its wake prompts). */
export function inAnotherBotsDm(threadId: unknown, botId: string): boolean {
  const owner = dmThreadBot(threadId);
  return owner !== null && owner !== botId;
}

/** A group chat's own thread (an owner-made group; a group migrated from
 *  a workspace room keeps `general`, shared/botGroup.ts). */
export function groupThreadId(groupId: string): ThreadId {
  return `group:${groupId}`;
}

/** The group whose own thread this is, or null when it is no group thread. */
export function groupThreadGroup(threadId: unknown): string | null {
  if (typeof threadId !== 'string' || !threadId.startsWith('group:')) return null;
  const groupId = threadId.slice(6);
  return GROUP_ID_RE.test(groupId) ? groupId : null;
}

/** A repo key as a thread names it (shared/repoKey.ts normalizeRepoKey) —
 *  so one PR is one thread however the key was spelled. A value that is no
 *  repo key comes back lowercased, and its thread id does not parse. */
export function threadRepoKey(repoKey: string): string {
  return normalizeRepoKey(repoKey) ?? repoKey.trim().toLowerCase();
}

export function prThreadId(repoKey: string, prNumber: number): ThreadId {
  return `pr:${threadRepoKey(repoKey)}#${prNumber}`;
}

export function issueThreadId(repoKey: string, issueNumber: number): ThreadId {
  return `issue:${threadRepoKey(repoKey)}#${issueNumber}`;
}

/** The thread a bot's wake ran in, as a task it starts records it: none for
 *  `general` (the room itself is no conversation to follow), none when it
 *  does not parse. */
export function taskOriginThread(wakeThread: unknown): ThreadId | undefined {
  const t = parseThreadId(wakeThread);
  return t && t !== GENERAL_THREAD ? t : undefined;
}

/** A fan-out task's room thread: the thread of the bot wake that started it
 *  (its ledger row's `dispatch.threadId`, written by main), else the task's
 *  own `task:<id>`. One rule for its wakes and its cards. */
export function taskThreadOf(entry: { id: string; dispatch?: { threadId?: string } }): ThreadId {
  return taskOriginThread(entry.dispatch?.threadId) ?? (`task:${entry.id}` as ThreadId);
}

/** The thread of a task worker's lifecycle cards (paused, resumed, done,
 *  slot freed): the task's own `task:<id>` when the task was started from a
 *  1:1 or a group chat — that conversation reads the task's result, not its
 *  worker's comings and goings — else the task's thread (taskThreadOf: a PR,
 *  issue or handoff thread, or `task:<id>` already). `dispatch.threadId` may
 *  also be a thread taskThreadOf already gave (a reclaim record's). */
export function taskLifecycleThreadOf(entry: { id: string; dispatch?: { threadId?: string } }): ThreadId {
  return taskLifecycleLinkOf(entry) ? (`task:${entry.id}` as ThreadId) : taskThreadOf(entry);
}

/** The 1:1 or group chat a task's lifecycle cards were moved out of
 *  (taskLifecycleThreadOf), or undefined. The cards link it
 *  (`refs.threadId`), so the task's own thread reads as work that
 *  conversation started: one folded work card there (shared/botsWork.ts). */
export function taskLifecycleLinkOf(entry: { id: string; dispatch?: { threadId?: string } }): ThreadId | undefined {
  const thread = taskThreadOf(entry);
  return dmThreadBot(thread) || groupThreadGroup(thread) ? thread : undefined;
}

export type CardKind =
  | 'fact'            // system-written from a Fact (compact)
  | 'dispatch' | 'status' | 'triage' | 'verdict' | 'report' | 'plan' | 'proposal' | 'opinion'   // bot outputs (typed)
  | 'question'        // ask_person; carries decision options; resolved inline
  | 'human'           // owner message
  | 'refusal' | 'budget'
  // Main-written, shared bot surface:
  | 'approval'        // an approval request (refs.approvalId) with Approve / Deny / Always allow
  | 'routine'         // a bot created or changed a routine (refs.routineId)
  | 'secret_request'  // a bot asks for a named secret (refs.secretName); [Enter] opens the modal
  | 'login_request'   // a bot asks the owner to log in (refs.url for a website)
  | 'job_changed'     // a bot's job changed (RoomCard.jobChange) with Undo
  | 'guest'           // an outside agent's message (shared/guestBots.ts), always external
  // Main-written, the owner's only (OWNER_ONLY_CARD_KINDS):
  | 'access_request' // people a bot did not let ask it (refs.accessRequestId) with Allow / Deny / Not now
  | 'folder_change'; // what a bot proposes to change in connected folders (refs.folderChangeId)

/** Card kinds only the owner reads: no bot reader of a room gets them
 *  (RoomWriter's read, find, search and openCards leave them out unless the
 *  caller is the owner's view). */
export const OWNER_ONLY_CARD_KINDS: ReadonlySet<CardKind> = new Set<CardKind>(['access_request', 'folder_change']);

/** Whether only the owner reads this card. Pure. */
export function isOwnerOnlyCard(card: Pick<RoomCard, 'kind'>): boolean {
  return OWNER_ONLY_CARD_KINDS.has(card.kind);
}

/** The card kinds a bot may post with `room.post` (the rest are written by
 *  main: facts, questions via ask.person, human messages, refusals, budget,
 *  and approval / routine / secret_request / login_request / job_changed,
 *  each from its own RPC). */
export const BOT_POSTABLE_CARD_KINDS: readonly CardKind[] = [
  'dispatch', 'status', 'triage', 'verdict', 'report', 'plan', 'proposal', 'opinion',
];

export interface RoomCard {
  version: 1;
  id: string;
  seq: number;
  workspaceId: string;
  threadId: ThreadId;
  kind: CardKind;
  at: number;
  actor: Party;
  title: string;
  /** markdown ≤ ROOM_LIMITS.CARD_BODY_MAX */
  body?: string;
  refs?: FactRef & {
    factId?: string;
    handoffId?: string;
    decisionId?: string;
    url?: string;
    /** The bots this card is addressed to (an owner message's addressees,
     *  a bot card's mentions), as main validated them. */
    botIds?: string[];
    /** `approval` card: its request (shared/botApproval.ts). */
    approvalId?: string;
    /** The thread of the card's subject when the card sits in another one:
     *  an `approval` card is posted where the bot talks with the owner
     *  (usually `general`) and links its PR's thread here. */
    threadId?: ThreadId;
    /** `routine` card: the routine (shared/botRoutine.ts). */
    routineId?: string;
    /** Main-written, on the hop that opens a coordinator's thread for the
     *  owner's request: that request's own card (in General), whose words
     *  name the thread. */
    requestCardId?: string;
    /** `secret_request` card: the env name asked for (never a value). */
    secretName?: string;
    /** `login_request` card for an app: its id in wmux's list. */
    appId?: string;
    /** `access_request` card: the first request it was written for
     *  (main/factory/accessRequests.ts); later requests of the same bot may
     *  join it, each naming the card. */
    accessRequestId?: string;
    /** `folder_change` card: the change (main/factory/folderChanges.ts). */
    folderChangeId?: string;
    /** Main-written, on a Finished / Stopped pointer card written where the
     *  owner asked for work that ran in a thread no conversation opened
     *  (Handoff.askedIn): the pointer links that thread without tying it to
     *  the conversation it sits in. */
    pointer?: 'askedIn';
  };
  /** question / proposal / plan */
  state?: 'open' | 'resolved';
  /** Another card of the same thread this one answers (main checks it). */
  replyTo?: string;
  /** The poster's idempotency key: a second post with the same key in the
   *  same room returns this card instead of writing another. */
  clientPostId?: string;
  /** Main-written: this card records the end of its thread's subject (PR
   *  merged or closed, issue closed, task done). */
  closes?: true;
  /** Main-written, `question` only: the bot's greeting question (asked in
   *  its first, `intro` wake). It closes once the bot has a job. */
  greeting?: true;
  /** `job_changed` only: whose job changed and from what, so Undo restores
   *  `previous` (null: there was none). */
  jobChange?: { botId: string; previous: string | null; next: string | null };
  /** Main-written, system, approval and question cards only: what the card says as a stable code
   *  and its values, so the reader's language words it (CardNotice). The
   *  title and body stay the English text, shown for a code the reader does
   *  not know. */
  notice?: CardNotice;
  /** Main-written, `human` cards only: the photos the owner sent with the
   *  message (shared/roomAttachments.ts). Never set by a room.post param. */
  attachments?: RoomAttachment[];
  /** Main-written, `human` cards only: present when the message named no
   *  bot (main/factory/humanMessage.ts). `lead`: the room's coordinator it
   *  went to; absent, it went to every bot of a room without one.
   *  `waiting`: the bots that were waiting on the owner in its thread (an
   *  open question or approval request of theirs since the owner last
   *  spoke there), woken as addressed. `answerer`, with no lead: the bot
   *  that answers a greeting or a question to everyone (the first addressee
   *  that takes turns). A retry of its clientPostId wakes the missing
   *  addressees the same way. Never set by a room.post param. */
  routed?: { lead?: string; waiting?: string[]; answerer?: string };
  /** Main-written, bot cards only: the files the bot attached with
   *  room_post `files`, as stored copies (shared/roomFiles.ts). */
  files?: RoomFile[];
  /** Main-written, bot cards only: pages the bot's web searches of the turn
   *  returned (main/factory/botWeb.ts), those the card links first. Their
   *  titles are outside text: never shown to a bot (cardForBot). */
  sources?: RoomSource[];
  /** Main-written, `guest` cards only (actor system): the outside agent that
   *  posted it (shared/guestBots.ts). The card is external whatever it says. */
  guest?: { guestId: string; name: string };
  /** Main-written: a bot card written in a guest-sourced wake (wakeTaint.ts),
   *  or a card derived from a guest-sourced item (a question, its closing
   *  card, a thread's Finished card, a fact's card, the owner's resolution
   *  of such a card). Read like a `guest` card (isGuestSourcedCard). */
  origin?: 'guest';
  /** Main-written, in a group chat: the bots' reactions to this card, one
   *  per bot (shared/botGroupProtocol.ts). A bot woken for this card that
   *  ended its turn with a reaction, or silent (`ack`). UI data only: a
   *  reaction wakes no bot and starts nothing. Never set by a room.post
   *  param. */
  reactions?: CardReaction[];
  /** Main-written: the room seq the card's latest reaction took (a seq no
   *  card has), so a reader that polls by sinceSeq sees the change
   *  (RoomWriter.read `changes`). The card keeps its own seq and place. */
  changedSeq?: number;
  /** Main-written, bot cards only: posted in a group chat's thread by one
   *  of its bots in a turn on the owner's message or another bot's mention
   *  there. These cards make up the group's round (GROUP_ROUND_LIMITS). */
  groupTurn?: true;
  /** Main-written: the marks the bot's conversation held when it wrote the
   *  card (main/factory/conversationMarks.ts), or those of the bot's card a
   *  main-written one repeats. Absent: none, or a card from before marks were
   *  kept, which reads as unmarked. Never set by a room.post param and never
   *  shown to a bot (cardForBot) or a phone. */
  marks?: CardMarks;
  /** Main-written, on a bot's own words, and on the owner's answer to them:
   *  whether wmux held the conversation they come from to be clean (roomWriter.ts
   *  writesCleanIn). Absent on such a card: it is from before this. It means what
   *  it means for a handoff: no turn of that conversation was started by outside
   *  text, and nothing marked it since. room_search goes by it; room_read gives
   *  every card with its words, whatever the stamp. It does not tell of what
   *  marks no conversation: a PR or an issue the bot read with its tools in a
   *  clean turn (main/factory/wakeTaint.ts), another bot's marked words it quotes
   *  (conversationMarks.ts cardMarkNews), a worker's report, text the owner
   *  pasted, and a suggestion the owner sent before there was `drafted`. */
  clean?: boolean;
  /** Main-written, on the owner's message: it was sent from a suggestion, whose
   *  words came from what a bot had read (main/factory/lookPending.ts). */
  drafted?: true;
  /** Main-written, on a card in a work thread (`task:`, `handoff:`), and on
   *  one of a handoff in General: what its store had of that work then, which the store forgets before the card
   *  goes. Never shown to a bot (cardForBot). */
  work?: WorkRecord;
  /** Main-written, on a bot's card and on the report of a routine that reads
   *  apps (appRoutines.ts): written in a routine's run (or on what a
   *  task of that run brought back), with the routine's title then. From the
   *  run itself, never from the bot's words. Not shown to a bot. */
  routineRun?: CardRoutineRun;
}

/** `dueAt`: of a run that a changed page started (RoutineRun.dueAt). */
export interface CardRoutineRun { routineId: string; wakeId: string; title: string; dueAt?: number }

export interface RoomSource { url: string; title: string }

export const ROOM_SOURCES = { MAX: 8, URL_MAX: 2048, TITLE_MAX: 200 } as const;

/** Stored or found sources, cut to ROOM_SOURCES, or undefined. Pure. */
export function sanitizeRoomSources(raw: unknown, max: number = ROOM_SOURCES.MAX): RoomSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = new Map<string, RoomSource>();
  for (const v of raw as Array<Partial<RoomSource> | null>) {
    if (typeof v?.url !== 'string' || v.url.length > ROOM_SOURCES.URL_MAX || !/^https?:\/\/[^\s\p{Cc}]+$/iu.test(v.url) || out.has(v.url)) continue;
    const title = typeof v.title === 'string' ? v.title.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, ROOM_SOURCES.TITLE_MAX) : '';
    out.set(v.url, { url: v.url, title: title || v.url });
    if (out.size >= max) break;
  }
  return out.size > 0 ? [...out.values()] : undefined;
}

export const CONVERSATION_FOLDERS_MAX = 20;
/** One of them, where it is not known which. */
export const UNKNOWN_FOLDER = '?';
/** Beside the folders of a text or a file that a bot saved: one of them is kept
 *  out of web searches (ConnectedFolder.noSearch). A conversation takes it as
 *  its note and never names it among its own (conversationMarks.ts). */
export const NO_SEARCH_ORIGIN = '!no-search';
const SAVED_TEXT_RE = /^saved:(bot-[0-9a-f]{8}):([0-9a-f]{64})$/;

/** Where words come from that a bot saved after it read a folder: that text,
 *  by its hash, in place of the folder, so that what the owner says of it holds
 *  wherever the words went (main/factory/savedFrom.ts). Pure. */
export const savedTextOrigin = (botId: string, hash: string): string => `saved:${botId}:${hash}`;
export function parseSavedTextOrigin(origin: string): { botId: string; hash: string } | null {
  const m = SAVED_TEXT_RE.exec(origin);
  return m ? { botId: m[1], hash: m[2] } : null;
}

/** The connected folders a conversation read (a path, a saved text's origin, or
 *  UNKNOWN_FOLDER), as a record holds them; undefined: none is recorded. What
 *  does not fit counts as one that is not known. Pure. */
export function sanitizeConversationFolders(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const all = [...new Set((raw as unknown[]).filter((f): f is string => typeof f === 'string' && f.length > 0 && f.length <= 4096))];
  if (!all.some((f) => f !== NO_SEARCH_ORIGIN)) return [UNKNOWN_FOLDER, ...all];
  if (all.length <= CONVERSATION_FOLDERS_MAX) return all;
  const kept = [UNKNOWN_FOLDER, ...(all.includes(NO_SEARCH_ORIGIN) ? [NO_SEARCH_ORIGIN] : [])];
  return [...kept, ...all.filter((f) => !kept.includes(f)).slice(0, CONVERSATION_FOLDERS_MAX - kept.length)];
}

/** RoomCard.marks: whose conversation, and what it had taken in. */
export interface CardMarks {
  botId: string;
  /** conversationMarks.ts conversationId. */
  conversation: string;
  tainted?: true;
  signedIn?: true;
  /** It may have held a signed-in task's data (conversationMarks.ts
   *  conversationMaybeSignedIn). */
  maybeSignedIn?: true;
  /** It had read in the owner's connected folders: which, as far as they are
   *  known (conversationMarks.ts conversationFolders). */
  connectedRead?: string[];
  /** One wake's own conversation (a mail, a mention, a look around), thrown
   *  away with it. */
  ofWake?: true;
  /** That conversation was a web bot's routine's (conversationMarks.ts
   *  routineWords). */
  routine?: true;
  /** An answer that repeats an option of the question: which one (from 1). */
  option?: number;
}

/** A piece of work: the bots it is between and, where that is known, the
 *  thread it was asked for in, whose room that is, and when. */
export interface WorkRecord extends WorkOrigin {
  bots: string[];
  /** `from` is work itself: where that came from, where it is known. */
  root?: WorkOrigin;
}
/** `unsure`: `from` is where the work was started, and what it was started on
 *  is gone: it counts only where nothing else says where the work came from. */
export interface WorkOrigin { from?: ThreadId; ws?: string; at?: number; unsure?: true }

/** RoomCard.notice code of the card that offers the owner's message again in
 *  a new conversation (main/factory/freshRun.ts); `resolved` once used. */
export const RERUN_NOTICE = 'conversation.refused';

export function isRerunCard(c: Pick<RoomCard, 'actor' | 'notice' | 'refs'>): boolean {
  return c.actor.kind === 'system' && c.notice?.code === RERUN_NOTICE && typeof c.refs?.botId === 'string';
}

/** The notice of a change on a watched page in which the bot found nothing for
 *  the owner (main/factory/pageCards.ts). It is quiet: no unread, no "New", and
 *  the chat folds it with the ones before it. */
export const PAGE_NOTHING = 'page.nothing';
/** The notice of the words a page's run ended with, under its report. */
export const PAGE_ADDED = 'page.added';
export function isNothingNotice(card: Pick<RoomCard, 'actor' | 'notice'>): boolean {
  return card.actor.kind === 'system' && card.notice?.code === PAGE_NOTHING;
}
/** Such a notice's body up to what changed on the page: the bot's own line. */
export function nothingWords(card: Pick<RoomCard, 'body'>): string {
  return (card.body ?? '').split('\n\n', 1)[0];
}
/** Either of them. Pure. */
/** Words the bot added to a run of a page: quiet, and always a line of its own. */
export function isAddedNotice(card: Pick<RoomCard, 'actor' | 'notice'>): boolean {
  return card.actor.kind === 'system' && card.notice?.code === PAGE_ADDED;
}
export function isQuietNotice(card: Pick<RoomCard, 'actor' | 'notice'>): boolean {
  return isNothingNotice(card) || isAddedNotice(card);
}

/** A card as a bot's tool returns it: without main's marks. Pure. */
export function cardForBot(card: RoomCard): RoomCard {
  const out = { ...card };
  delete out.marks;
  delete out.clean;
  delete out.drafted;
  delete out.work;
  delete out.sources;
  delete out.routineRun;
  return out;
}

/** Where a card stands for a reader polling by sinceSeq with `changes`: its
 *  seq, or the seq its latest change took. Pure. */
export function roomCardMark(card: Pick<RoomCard, 'seq' | 'changedSeq'>): number {
  return Math.max(card.seq, card.changedSeq ?? 0);
}

/** Whether a card is an external guest's words or a bot's card from a turn
 *  that started from or read them: what a reader sees only when it asks
 *  for guest cards (RoomWriter.read `guests`). Pure. */
export function isGuestSourcedCard(c: Pick<RoomCard, 'kind' | 'origin'>): boolean {
  return c.kind === 'guest' || c.origin === 'guest';
}

/** A factory system card's stable code: the task gate's and the worker
 *  lifecycle's cards. `args` are the values the words need (a status, an
 *  exit code, a task title); evidence a card carries (a command, an error)
 *  stays in its body. */
export interface CardNotice {
  code: string;
  args?: Record<string, string | number>;
}

/** Derived, never stored: `closed` once a closing card is the latest word
 *  and nothing is left open, `quiet` after ROOM_LIMITS.QUIET_DAYS without a
 *  card, else `open`. */
export type ThreadStatus = 'open' | 'quiet' | 'closed';

export interface ThreadSummary {
  threadId: ThreadId;
  title: string;
  lastAt: number;
  /** The newest card's seq (arrival order). */
  lastSeq: number;
  cardCount: number;
  openQuestions: number;
  lastKind: CardKind;
  status: ThreadStatus;
  /** Cards after the reader's read position; null when no position is
   *  known for this thread (unknown, not zero). */
  unread: number | null;
  /** The first card's time (absent: no card). */
  firstAt?: number;
  /** The bot whose 1:1 this thread is (`dm:<botId>`), or whose 1:1 started
   *  it (a coordinator's request thread: main's card links the 1:1 or sits
   *  in it pointing here). Absent: the room's own thread. */
  dmBotId?: string;
  /** The group whose own thread this is (`group:<groupId>`), or whose
   *  thread started it (a coordinator's request thread opened there). */
  groupId?: string;
}

export const ROOM_RPC = { post: 'room.post', read: 'room.read', search: 'room.search', threads: 'room.threads', resolve: 'room.resolve' } as const;

/** main → renderer push: {card} | {threadSummary}. */
export const ROOM_EVENT = 'room.event';

export const ROOM_LIMITS = { CARD_BODY_MAX: 8192, TITLE_MAX: 200, PAGE: 100, RETAIN_DAYS: 90, QUIET_DAYS: 3, CLIENT_ID_MAX: 200, MENTIONS_MAX: 16, SEARCH_DEFAULT: 10, SEARCH_MAX: 50, SEARCH_QUERY_MAX: 200, SEARCH_TERMS_MAX: 8 } as const;

/** `room.post` — a bot posts into its own workspace's room (the workspace and
 *  actor come from the caller's binding, never from params). Without a
 *  threadId the card lands in the thread of the wake the bot is running
 *  (main pins it), else `general`. Text never addresses anyone: `@name` in a
 *  body wakes nobody. Only `mentions`, a handoff, a directed fact or a
 *  trigger wakes a bot. */
export interface RoomPostParams {
  threadId?: ThreadId;
  kind: CardKind;
  title: string;
  body?: string;
  refs?: RoomCard['refs'];
  /** A card id of the same thread this card answers. */
  replyTo?: string;
  /** Idempotency key; default `wake:<wakeId>:<n>` from the running wake. */
  clientPostId?: string;
  /** Bot ids this card speaks to, in any workspace. Main validates each
   *  (an existing, enabled bot; never the poster itself), stores them as
   *  `refs.botIds`, and wakes each once as a handoff `to:{kind:'bot', botId}`
   *  in the poster's run (wake reason `mention`), so the hop / per-run caps
   *  and dedupe apply. At most ROOM_LIMITS.MENTIONS_MAX. */
  mentions?: string[];
  /** A bot only: this card says the owner's instruction back before the work.
   *  Main takes it once a turn, in the thread of a turn on the owner's message
   *  to that bot alone, and refuses it anywhere else. */
  readBack?: boolean;
  /** A bot only, in a run that a changed page started: none of it is for the
   *  owner. Main writes its own quiet notice with the title as the bot's line. */
  nothing?: boolean;
}

/** `room.read` — cards in arrival (seq) order. threadId omitted: every card
 *  of the room; `general`: the general thread only; else that thread. */
export interface RoomReadParams {
  threadId?: ThreadId;
  /** Cards with seq > sinceSeq. Omitted: the newest page. */
  sinceSeq?: number;
  limit?: number;
  /** A Coordinator-template bot only (botSurface.ts
   *  COORDINATOR_READ_EXTENSION): another workspace's room. */
  workspaceId?: string;
  /** Operator only: record that the owner has read this thread (threadId
   *  required) through this seq. Opening a view is not reading. */
  markThroughSeq?: number;
  /** A bot only: also return external guests' cards (and cards written in
   *  a guest-sourced wake). Left out by default; refused outside a wake an
   *  external guest's message started (wakeTaint.ts). The operator always
   *  sees them. */
  includeGuest?: boolean;
}

export interface RoomReadResult {
  ok: true;
  workspaceId: string;
  threadId: ThreadId | null;
  cards: RoomCard[];
  /** Pass back as sinceSeq. */
  nextSinceSeq: number;
  /** More cards follow this page. */
  hasMore: boolean;
}

/** `room.search` — a bot finds earlier cards of its own room by words:
 *  every term must appear (case-insensitive) in a card's title or body.
 *  Hits come newest first (by seq); pass `nextBefore` back as `before` for
 *  older ones. A hit's seq and threadId read its context with room.read. */
export interface RoomSearchParams {
  /** Space-separated terms, at most ROOM_LIMITS.SEARCH_QUERY_MAX chars. */
  query: string;
  /** Only cards with seq < before. */
  before?: number;
  /** Default ROOM_LIMITS.SEARCH_DEFAULT, at most ROOM_LIMITS.SEARCH_MAX. */
  limit?: number;
  /** A bot only: also the words of hits marked `outside`. They then count as
   *  outside text its conversation took in. */
  outside?: boolean;
  /** The operator only: the room to search (a bot searches its own). */
  workspaceId?: string;
}

export interface RoomSearchHit {
  seq: number;
  cardId: string;
  threadId: ThreadId;
  kind: CardKind;
  at: number;
  actor: Party;
  title: string;
  /** A short one-line excerpt around the first match. */
  snippet: string;
  /** RoomCard.marks; taken off before a bot gets the hit. */
  marks?: CardMarks;
  /** To a bot: wmux does not hold it to be without outside text (roomWriter.ts
   *  knownClean). */
  outside?: true;
  /** To a bot: written before wmux kept track of that (fromBeforeStamp). */
  unverified?: true;
}

/** A hit as a caller gets it: to a bot, one marked `outside` has its words
 *  only when it asked for them (RoomSearchParams.outside) or its conversation
 *  holds outside text already. */
export type RoomSearchAnswerHit = Omit<RoomSearchHit, 'marks' | 'title' | 'snippet'> & Partial<Pick<RoomSearchHit, 'title' | 'snippet'>> & {
  /** To a bot: opens the message for the owner (shared/messageLink.ts). */
  link?: string;
};

/** What a bot's search finds besides the chats (main/factory/savedSearch.ts):
 *  a work item of its own. `title` and `snippet` are absent where `outside`
 *  leaves the words out, as with a hit. */
export interface RoomSearchSaved {
  from: 'work_item';
  /** The item's number. */
  n: number;
  status: WorkItemStatus;
  /** When it was closed, else last changed. */
  at: number;
  title?: string;
  snippet?: string;
  /** Opens its question card for the owner. */
  link?: string;
  /** In a check-back turn: wmux does not know where its words came from. */
  outside?: true;
  /** In any other: they are from before wmux kept track of that. */
  unverified?: true;
}

export interface RoomSearchResult {
  ok: true;
  workspaceId: string;
  hits: RoomSearchAnswerHit[];
  /** To a bot, with the first page alone; absent: none. */
  saved?: RoomSearchSaved[];
  /** More of them hold the words. */
  moreSaved?: true;
  /** Pass back as `before` for older hits. */
  nextBefore: number;
  /** More hits are older than this page. */
  hasMore: boolean;
  /** The chat file could not be read, or not all of it: cards of up to then
   *  (absent: of any time) may be missing. Absent: nothing is known missing. */
  incomplete?: { upTo?: number };
  /** To a bot: which words were left out, and what the hits did. */
  note?: string;
}

export interface RoomThreadsParams { workspaceId?: string; }

/** `room.resolve` — operator only: close a question / proposal / plan card. */
export interface RoomResolveParams { workspaceId: string; cardId: string; resolution: string; }
