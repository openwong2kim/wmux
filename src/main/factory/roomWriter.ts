// ─── Room writer — per-workspace timelines of typed cards ──────────────────
//
// One room per workspace, `<wmuxDir>/factory/rooms/<workspaceId>.jsonl`, one
// RoomCard per line (shared/room.ts). Main is the only writer:
//
// - bots post their typed outputs (BOT_POSTABLE_CARD_KINDS) through room.post;
// - the owner posts `human` cards through the operator lane (renderer, later
//   the phone), which also become a `human.message` fact addressed to one bot;
// - main writes system cards from facts (handoff sent / refused / answered,
//   task done / failed / input_required, verdict recorded, merge done /
//   refused, bot refused / budget exhausted / error) and from interrupted
//   wakes, and the handoff router writes `question` cards for ask_person.
//
// A card is appended once; a state change (a question answered, a proposal
// resolved) appends the same card again with the same id and seq and the new
// state, and the last line of an id wins on load. Readers that page by seq see
// the change through the system card that comes with it (the answer fact).
//
// Retention: on load, cards older than ROOM_LIMITS.RETAIN_DAYS are dropped
// unless they are still open, and a room keeps at most
// ROOM_STORE_LIMITS.MAX_CARDS cards (oldest closed ones go first). The file is
// rewritten (atomically) when it holds that many superseded or expired lines.
//
// Every new or changed card is pushed to the renderer as ROOM_EVENT with its
// thread's summary.

import { withoutMessageLinks } from '../../shared/messageLink';
import { isGuestId, sanitizeGuestName } from '../../shared/guestBots';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicReadJSONSync, atomicWriteJSONSync, atomicWriteTextSync } from '../../daemon/util/atomicWrite';
import { BOT_ID_RE, botTemplate, botWebSeen, isCoordinatorBot, normalizeBotJob, type BotProfile } from '../../shared/bot';
import { isBotSecretName } from '../../shared/botSecret';
import type { Fact, FactDraft, FactRef } from '../../shared/facts';
import type { Handoff, Party } from '../../shared/handoff';
import type { WakeReason } from '../../shared/wake';
import {
  GENERAL_THREAD,
  ROOM_LIMITS,
  dmThreadBot,
  inAnotherBotsDm,
  dmThreadId,
  groupThreadGroup,
  parseThreadId,
  issueThreadId,
  isGuestSourcedCard,
  isOwnerOnlyCard,
  prThreadId,
  isQuietNotice,
  roomCardMark,
  taskOriginThread,
  type CardKind,
  type CardNotice,
  type CardRoutineRun,
  type RoomCard,
  type RoomSearchHit,
  type ThreadId,
  type ThreadSummary,
  type CardMarks,
  sanitizeConversationFolders,
  sanitizeRoomSources,
  type RoomSource,
  type WorkOrigin,
  type WorkRecord,
} from '../../shared/room';
import { normalizeRepoKey } from './repoWatch';
import { isGitlabRepoKey } from '../github/hostLane';
import { formatLaneRefusal } from './laneRefusalText';
import type { LedgerEntry } from '../../shared/ledger';
import { fitOrigins, cardMarkNews, cardMarksOf, conversationClean, conversationId, signedInStaysOut } from './conversationMarks';
import { redactStoredSecrets, redactStoredSecretsDeep } from './secretRedaction';
import type { SearchWord } from './roomSearchWords';
import type { BotDirectoryApi, FactLogApi, WakeSinkApi } from './triggerEngine';
import type { BotGroup } from '../../shared/botGroup';
import { parseRoomAttachments } from '../../shared/roomAttachments';
import { parseRoomFiles } from './roomFiles';
import { guestSide } from './guestWorkspaces';
import { REACTIONS_PER_CARD_MAX, isReactionEmoji, sanitizeReactions, type CardReaction } from '../../shared/botGroupProtocol';
import { AGENT_ROWS, agentSlugToDisplay, type AgentIdentityRow, type AgentSlug } from '../../shared/agentIdentity';

export const ROOMS_DIRNAME = 'rooms';

export const ROOM_STORE_LIMITS = {
  /** Cards one room keeps (open cards are kept first). */
  MAX_CARDS: 5000,
  /** Superseded / expired lines tolerated before the file is rewritten. */
  COMPACT_SLACK: 1000,
  /** Fact ids remembered per room to drop a re-delivered fact. */
  SEEN_FACTS: 2000,
} as const;

const DAY_MS = 24 * 3600_000;
const WORKSPACE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const SHORT_STRING_MAX = 200;
const URL_MAX = 500;

export const CARD_KINDS: readonly CardKind[] = [
  'fact', 'dispatch', 'status', 'triage', 'verdict', 'report', 'plan', 'proposal', 'opinion',
  'question', 'human', 'refusal', 'budget',
  'approval', 'routine', 'secret_request', 'login_request', 'job_changed', 'guest', 'access_request', 'folder_change',
];

// ── Ports (design §14; resolved at module start, wired by the factory host) ─

/** The bot runtime's hook events this module reads (shape of BotRuntime's
 *  botHooks.ts `BotHookEvent`; `wake.interrupted` and `wake.held` are used here). */
export type RoomBotHookEvent =
  | { type: 'wake.interrupted'; botId: string; workspaceId: string; wakeId: string; threadId?: ThreadId; at: number }
  | { type: 'wake.held'; botId: string; workspaceId: string; wakeId: string; threadId?: ThreadId; until: number | null; at: number }
  | { type: string; botId?: string; workspaceId?: string; at?: number };

export interface FactoryRoomPorts {
  factLog: FactLogApi;
  wakes: WakeSinkApi;
  bots: BotDirectoryApi;
  /** BotRuntime's `onBotHook`. Missing: interrupted wakes write no card. */
  botHooks?: { subscribe(fn: (ev: RoomBotHookEvent) => void): () => void };
  /** The thread of the wake the bot is running now (WakeItem.threadId), or
   *  null. A post, handoff or question without a threadId lands there: main
   *  pins where a bot answers, not the model. Missing: `general` /
   *  the handoff's own thread. */
  currentWakeThread?: (botId: string) => ThreadId | null;
  /** The wake the bot is running now, or null: its id and attempt
   *  (1-based) derive the default idempotency keys, so a retried turn
   *  re-posts the same keys and writes nothing twice; `handoffId` is the
   *  handoff the wake delivers (WakeReason handoff), which a handoff sent
   *  from that turn continues (run, depth) even without a replyTo. */
  currentWake?: (botId: string) => RunningWake | null;
  /** The owner's group chats (groupStore.ts): the live group a thread of a
   *  room is. Missing: no group thread takes a post. */
  groups?: { byThread(workspaceId: string, threadId: ThreadId | null | undefined): BotGroup | null; roomGroupUntil?(workspaceId: string): number | null; chatGone?(workspaceId: string, threadId: ThreadId): { until: number; sure: boolean } | null };
}

/** `handoffId`: the handoff the wake delivers (a handoff or a mention), or
 *  for a task wake the one its tasks were started for (every task of the
 *  wake, LedgerDispatch.handoffId); `runId`: the owner message's run (a human wake), so the handoffs the bot
 *  sends in that turn join it. */
export interface RunningWake {
  wakeId: string; attempt: number; handoffId?: string; runId?: string;
  /** The wake's reason kind (a question asked in an `intro` wake is the
   *  bot's greeting question). */
  reasonKind?: WakeReason['kind'];
  /** The one fan-out task the wake is about (its facts name that task
   *  only): a question asked in it is about that task. */
  taskId?: string;
  /** Every task the wake's facts name. */
  taskIds?: string[];
  /** An owner-message wake: the owner's `human` card that started it, which
   *  the cards the bot writes in its turn answer (wakeReplyTo). */
  ownerCardId?: string;
  /** The owner's message sent again (freshRun.ts): when. */
  sentAgainAt?: number;
  /** When what the wake answers was said: when it was queued, a held
   *  request's when it was held. */
  askedAt?: number;
  /** The owner's message to this bot alone that the turn works on now (its
   *  own, or one added to it), and when the run began: its instruction may be
   *  said back (RoomPostParams.readBack). */
  readBack?: { wakeId: string; threadId: ThreadId; since: number };
}

type RoomPortsResolver = () => Partial<FactoryRoomPorts> | null;

let resolveRoomPortsImpl: RoomPortsResolver = () => null;

/** Point the room and handoff modules at the real ports (the factory host,
 *  at wiring time: getFactLog / getWakeQueue / getBotDirectory / onBotHook). */
export function setFactoryRoomPorts(resolver: RoomPortsResolver): void {
  resolveRoomPortsImpl = resolver;
}

/** Whatever ports are wired right now (each may be missing). */
export function resolveRoomPorts(): Partial<FactoryRoomPorts> {
  try {
    return resolveRoomPortsImpl() ?? {};
  } catch {
    return {};
  }
}

// ── The owner's corrections (gardener input) ──────────────────────────────

/** What the owner corrected: a plan or proposal declined or rewritten, or a
 *  question answered with none of the options the bot offered. */
export type HumanCorrectionCategory =
  | 'plan-declined' | 'plan-edited' | 'proposal-declined' | 'proposal-edited' | 'question-override';

export interface HumanCorrection {
  workspaceId: string;
  /** The bot whose output was corrected. */
  botId: string;
  /** The corrected card's id (the fact's dedupe key: one correction per card). */
  messageId: string;
  category: HumanCorrectionCategory;
  cardKind?: CardKind;
  threadId?: ThreadId;
  /** One line about the correction (the owner's answer or revision). */
  note?: string;
}

const CORRECTION_NOTE_MAX = 200;

/** The `human.correction` fact draft for one correction (gardener.ts reads
 *  ref.botId, ref.messageId and payload.category / cardKind / note). Pure. */
export function humanCorrectionDraft(c: HumanCorrection, at: number, bots?: BotDirectoryApi): FactDraft<'human.correction'> {
  let role: string | undefined;
  try {
    role = bots?.get(c.botId)?.role;
  } catch {
    role = undefined;
  }
  const note = oneLine(c.note, CORRECTION_NOTE_MAX);
  return {
    kind: 'human.correction',
    at,
    workspaceId: c.workspaceId,
    ref: { botId: c.botId, messageId: c.messageId },
    actor: { kind: 'human' },
    payload: {
      category: c.category,
      ...(c.cardKind ? { cardKind: c.cardKind } : {}),
      ...(role ? { botRole: role } : {}),
      ...(c.threadId ? { threadId: c.threadId } : {}),
      ...(note ? { note } : {}),
    },
  };
}

/** Append one correction to the fact log. Never throws: without a fact log
 *  (or when it refuses the fact) the correction is not recorded and the
 *  owner's answer stands as given. */
export function emitHumanCorrection(
  ports: Partial<Pick<FactoryRoomPorts, 'factLog' | 'bots'>>,
  c: HumanCorrection,
  now: number = Date.now(),
): Fact | null {
  try {
    return ports.factLog?.append(humanCorrectionDraft(c, now, ports.bots)) ?? null;
  } catch (err) {
    console.warn('[factory] rooms: correction fact not written', err);
    return null;
  }
}

// ── Default idempotency keys ───────────────────────────────────────────────

/** Counts a bot's posts, handoffs and routines inside one attempt of one
 *  wake: the n-th post of a turn gets `wake:<wakeId>:<n>`, the n-th handoff
 *  `wake:<wakeId>:h<n>` and the n-th routine `wake:<wakeId>:r<n>`, the same
 *  keys on a retried attempt. */
export class WakeOrdinals {
  private readonly counts = new Map<string, number>();

  next(wake: { wakeId: string; attempt: number } | null | undefined, kind: 'post' | 'handoff' | 'routine'): string | undefined {
    if (!wake || typeof wake.wakeId !== 'string' || !wake.wakeId) return undefined;
    const slot = `${wake.wakeId}#${wake.attempt}#${kind}`;
    const n = (this.counts.get(slot) ?? 0) + 1;
    this.counts.delete(slot);
    this.counts.set(slot, n);
    if (this.counts.size > 2000) {
      const oldest = this.counts.keys().next().value;
      if (oldest !== undefined) this.counts.delete(oldest);
    }
    const key = `wake:${wake.wakeId}:${kind === 'handoff' ? 'h' : kind === 'routine' ? 'r' : ''}${n}`;
    return key.length <= ROOM_LIMITS.CLIENT_ID_MAX ? key : undefined;
  }
}

export const wakeOrdinals = new WakeOrdinals();

/** The key of the card that says the owner's instruction back: one per wake,
 *  outside the ordinals, so a rerun finds the same card and the turn's other
 *  posts keep their keys. */
export const readBackKey = (wakeId: string): string => `wake:${wakeId}:back`;

/** Whether a card is a read-back: a promise, never the turn's answer. */
export const isReadBack = (c: Pick<RoomCard, 'clientPostId'>): boolean => /^wake:.+:back$/.test(c.clientPostId ?? '');

/** The running wake of a bot through the ports, or null. Never throws. */
/** Whether the wake bot `botId` is running now is not known clean of a
 *  guest's words (wakeTaint.ts wakeGuest); set by the taint module. A bot
 *  card written while it says so carries `origin: 'guest'`. */
let guestTurnProbe: ((botId: string) => boolean) | null = null;

export function setGuestTurnProbe(probe: ((botId: string) => boolean) | null): void {
  guestTurnProbe = probe;
}

/** Whether bot `botId`'s running turn is guest-sourced, as the probe says
 *  (false without one). */
export function isGuestSourcedTurn(botId: string): boolean {
  return guestSourcedTurn({ kind: 'bot', workspaceId: '', botId });
}

/** The routine's run a bot's running turn belongs to; set by the taint module.
 *  Its cards then say so (RoomCard.routineRun). */
let routineRunProbe: ((botId: string) => CardRoutineRun | null) | null = null;

export function setRoutineRunProbe(probe: ((botId: string) => CardRoutineRun | null) | null): void {
  routineRunProbe = probe;
}

/** The routine's run bot `botId`'s turn belongs to now, as the probe says. */
export function routineRunNow(botId: string): CardRoutineRun | undefined {
  try {
    return sanitizeRoutineRun(redactStoredSecretsDeep(routineRunProbe?.(botId)));
  } catch {
    return undefined;
  }
}

/** RoomCard.routineRun, or undefined. */
function sanitizeRoutineRun(value: unknown): CardRoutineRun | undefined {
  const v = value && typeof value === 'object' ? (value as Partial<CardRoutineRun>) : {};
  const title = oneLine(v.title, ROOM_LIMITS.TITLE_MAX);
  if (typeof v.routineId !== 'string' || !v.routineId || v.routineId.length > 80 || typeof v.wakeId !== 'string' || !v.wakeId || v.wakeId.length > 200 || !title) return undefined;
  return { routineId: v.routineId, wakeId: v.wakeId, title, ...(Number.isSafeInteger(v.dueAt) ? { dueAt: v.dueAt } : {}) };
}

/** Whether a fact is not known clean of a guest's words (wakeTaint.ts
 *  factGuest); set by the taint module. Its system cards carry
 *  `origin: 'guest'`. */
let factGuestProbe: ((fact: Fact) => boolean) | null = null;

/** Set when the taint module is part of the app (wakeTaintModule.ts): from
 *  then on a missing probe (the module not started, or failed) stamps a
 *  bot's cards and a fact's cards guest-sourced rather than clean. */
let probeExpected = false;

export function expectGuestProbes(on = true): void {
  probeExpected = on;
}

export function setFactGuestProbe(probe: ((fact: Fact) => boolean) | null): void {
  factGuestProbe = probe;
}

/** Whether a fact's cards are guest-sourced, as the probe says (false
 *  without one; true when it throws). */
function guestSourcedFact(fact: Fact): boolean {
  if (!factGuestProbe) return probeExpected;
  try {
    return factGuestProbe(fact) === true;
  } catch {
    return true;
  }
}

function guestSourcedTurn(actor: Party): boolean {
  if (actor.kind !== 'bot') return false;
  if (!guestTurnProbe) return probeExpected;
  try {
    return guestTurnProbe(actor.botId) === true;
  } catch {
    return false;
  }
}

export function runningWake(ports: Partial<FactoryRoomPorts>, botId: string): RunningWake | null {
  try {
    const w = ports.currentWake?.(botId) ?? null;
    return w && typeof w.wakeId === 'string' && w.wakeId ? w : null;
  } catch {
    return null;
  }
}

/** The card a bot's card answers by default: the owner card that started
 *  the bot's running wake, when that `human` card is in the room and thread
 *  the bot's card lands in (a reply stays in its card's thread). Undefined
 *  otherwise, and for any wake no owner message started. Never throws. */
export function wakeReplyTo(
  writer: Pick<RoomWriter, 'get'>,
  wake: Pick<RunningWake, 'ownerCardId'> | null | undefined,
  workspaceId: string,
  threadId: ThreadId,
): string | undefined {
  const id = wake?.ownerCardId;
  if (!id) return undefined;
  try {
    const card = writer.get(workspaceId, id);
    return card && card.kind === 'human' && card.actor.kind === 'human' && card.threadId === threadId ? card.id : undefined;
  } catch {
    return undefined;
  }
}

/** The running wake's thread of a bot through the ports, or null. */
export function runningWakeThread(ports: Partial<FactoryRoomPorts>, botId: string): ThreadId | null {
  try {
    return parseThreadId(ports.currentWakeThread?.(botId) ?? null);
  } catch {
    return null;
  }
}

/** A thread the bot may not name, besides another bot's 1:1: a live group it
 *  is not in, or work another conversation started that it has no part in
 *  (RoomWriter.workOfOthers), unless its running wake is in that thread (a
 *  bot asked there answers there). */
export function namesOthersThread(ports: Partial<FactoryRoomPorts>, bot: { workspaceId: string; botId: string }, threadId: ThreadId | null | undefined, writer: RoomWriter | null = getRoomWriter()): boolean {
  if (!threadId || threadId === runningWakeThread(ports, bot.botId)) return false;
  if (!groupThreadGroup(threadId)) return writer?.workOfOthers(bot.workspaceId, threadId, bot.botId) === true;
  try {
    return ports.groups?.byThread(bot.workspaceId, threadId)?.memberIds.includes(bot.botId) !== true;
  } catch {
    return true;
  }
}

export const OTHERS_THREAD_REFUSAL = 'a bot posts in a group chat it is in and in work it takes part in';

/** The bot reads other workspaces' rooms: its live profile is a
 *  Coordinator's (never the role tag). Unknown bot or no directory: no. */
export function botReadsEveryRoom(ports: Partial<FactoryRoomPorts>, botId: string): boolean {
  try {
    return isCoordinatorBot(ports.bots?.get(botId));
  } catch {
    return false;
  }
}

/** Whether a bot reads the group chat living in a thread of a room: one of
 *  its members now, or a Coordinator, which reads every room; one that a
 *  repair left without bots is read by none. A group chat that was
 *  deleted is read by none, in `general` what was said up to then
 *  (`at`, default now); a `general` that never was one by every bot. */
export function readsGroupChat(ports: Partial<FactoryRoomPorts>, workspaceId: string, threadId: ThreadId, botId: string, at = Infinity): boolean {
  const group = ports.groups?.byThread(workspaceId, threadId);
  if (!group) return threadId === GENERAL_THREAD && at > (ports.groups?.roomGroupUntil?.(workspaceId) ?? -Infinity);
  return group.memberIds.includes(botId) || (!group.repaired && botReadsEveryRoom(ports, botId));
}

/** Why a bot may not name this thread for what it posts, the routines it sets
 *  or the workers it starts, or null: another bot's 1:1 is named only from
 *  the wake running in it; so is a group chat's thread by a bot that is no
 *  member, and work another conversation started by one with no part in it. */
export function botThreadRefusal(ports: Partial<FactoryRoomPorts>, bot: { workspaceId: string; botId: string }, threadId: ThreadId | undefined, writer: RoomWriter | null = getRoomWriter()): string | null {
  const dmOf = dmThreadBot(threadId);
  if (dmOf && dmOf !== bot.botId && threadId !== runningWakeThread(ports, bot.botId)) return 'a bot posts in its own 1:1 thread only';
  if (namesOthersThread(ports, bot, threadId, writer)) return OTHERS_THREAD_REFUSAL;
  return null;
}

// ── JSONL files ────────────────────────────────────────────────────────────

/** Whether appending to `file` needs a newline first: its last byte is not
 *  one (a torn write left a fragment), so the next record would join it. */
export function needsLeadingNewline(file: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, size - 1);
    return buf[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Append lines to a JSONL file, after a newline when its tail is torn.
 *  Throws when the write fails. */
export function appendJsonLines(file: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lead = needsLeadingNewline(file) ? '\n' : '';
  fs.appendFileSync(file, `${lead}${lines.join('\n')}\n`, { mode: 0o600 });
}

// ── Validation (pure) ──────────────────────────────────────────────────────

export function isRoomWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && WORKSPACE_ID_RE.test(value);
}

function isCardKind(value: unknown): value is CardKind {
  return typeof value === 'string' && (CARD_KINDS as readonly string[]).includes(value);
}

/** One line of text: control characters and runs of whitespace become one
 *  space; capped. */
export function oneLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, max);
}

/** Markdown body: NULs dropped, capped. */
export function capBody(value: unknown, max: number = ROOM_LIMITS.CARD_BODY_MAX): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u0000/g, '').slice(0, max);
}

/** A room.search query as its terms: lowercased, split on whitespace,
 *  repeats dropped. Empty for no words; the caller refuses more than
 *  SEARCH_TERMS_MAX rather than matching a silently shortened query. Pure. */
export function searchTerms(query: unknown): string[] {
  if (typeof query !== 'string') return [];
  return [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
}

/** How long a bot's search works at most, how long it takes with what others do
 *  in between, and how long it works in one go; the clock is looked at after so
 *  many cards. */
const SEARCH_MAX_MS = 80;
const SEARCH_WHOLE_MS = 1000;
const SEARCH_SLICE_MS = 5;
const SEARCH_LOOK = 8;
/** Cards that hold the words as typed, from beyond a page that has none. */
const TYPED_MAX = 3;

/** A page of a search. `reached`: it ended for its time limit at a card of then;
 *  null where the bot read none so far. `further`: how many of the hits, the
 *  last ones, are from beyond the page. */
export interface RoomSearchPage { hits: RoomSearchHit[]; nextBefore: number; hasMore: boolean; reached?: number | null; further?: number; incomplete?: { upTo?: number } }

const searchLimit = (limit: number | undefined): number => Math.max(1, Math.min(ROOM_LIMITS.SEARCH_MAX, Math.floor(limit ?? ROOM_LIMITS.SEARCH_DEFAULT)));

/** `forBot`: with what wmux knows of its words. */
const searchHit = (c: RoomCard, title: string, snippet: string, forBot = false): RoomSearchHit => ({ seq: c.seq, cardId: c.id, threadId: c.threadId, kind: c.kind, at: c.at, actor: c.actor, title, snippet, ...(c.marks ? { marks: c.marks } : {}), ...(!forBot || knownClean(c) ? {} : fromBeforeStamp(c) ? { unverified: true as const } : { outside: true as const }) });

/** What a search reads of a card: its words with stored secrets masked, and the
 *  label of a link to a message in the link's place. */
function searchText(c: RoomCard, title: string): string {
  const text = c.body ? `${title}\n${redactStoredSecrets(c.body)}` : title;
  return text.includes('wmux:') ? withoutMessageLinks(text) : text;
}

/** The card as a hit of a bot's search, and whether it holds the words as typed;
 *  null where one of them is missing. */
function wordsHit(c: RoomCard, words: readonly SearchWord[]): { hit: RoomSearchHit; typed: boolean } | null {
  const title = redactStoredSecrets(c.title);
  const text = searchText(c, title);
  const lower = text.toLowerCase();
  let first = Infinity;
  for (const w of words) {
    const at = w.near(lower);
    if (at < 0) return null;
    first = Math.min(first, at);
  }
  return { hit: searchHit(c, title, snippetAt(text, first), true), typed: words.every((w) => w.typed(lower) >= 0) };
}

const SNIPPET_LEAD = 60;
const SNIPPET_CHARS = 160;

/** A one-line excerpt of `text` around its first match when every term
 *  (lowercase) appears in it, else null. Pure. */
export function matchSnippet(text: string, terms: readonly string[]): string | null {
  const lower = text.toLowerCase();
  let first = Infinity;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at < 0) return null;
    first = Math.min(first, at);
  }
  return snippetAt(text, first);
}

/** A one-line excerpt of `text` around a place in it. Pure. */
function snippetAt(text: string, at: number): string {
  const start = Math.max(0, at - SNIPPET_LEAD);
  const end = Math.min(text.length, start + SNIPPET_CHARS);
  return `${start > 0 ? '…' : ''}${oneLine(text.slice(start, end), SNIPPET_CHARS)}${end < text.length ? '…' : ''}`;
}

function shortString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length <= SHORT_STRING_MAX ? v : undefined;
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 1e10 ? v : undefined;
}

export function sanitizeParty(value: unknown): Party | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Record<string, unknown>;
  if (p.kind === 'human') return { kind: 'human' };
  if (p.kind === 'system') return { kind: 'system' };
  if (p.kind === 'bot' && isRoomWorkspaceId(p.workspaceId) && shortString(p.botId)) {
    return { kind: 'bot', workspaceId: p.workspaceId, botId: p.botId as string };
  }
  return null;
}

const sameParty = (a: Party, b: Party | null): boolean => a.kind === b?.kind
  && (a.kind !== 'bot' || (b.kind === 'bot' && a.botId === b.botId && a.workspaceId === b.workspaceId));

const REF_STRING_KEYS = [
  'taskId', 'botId', 'handoffId', 'check', 'ptyId', 'label', 'scheduleId', 'method', 'messageId', 'factId', 'decisionId',
  'approvalId', 'routineId', 'requestCardId',
] as const;

/** The refs a card may carry: known keys with the right types only. */
export function sanitizeRefs(value: unknown): RoomCard['refs'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const out: NonNullable<RoomCard['refs']> = {};
  const pr = positiveInt(r.pr);
  if (pr !== undefined) out.pr = pr;
  const issue = positiveInt(r.issue);
  if (issue !== undefined) out.issue = issue;
  if (typeof r.headSha === 'string' && /^[0-9a-f]{7,64}$/i.test(r.headSha)) out.headSha = r.headSha;
  for (const key of REF_STRING_KEYS) {
    const v = shortString(r[key]);
    if (v !== undefined) (out as Record<string, unknown>)[key] = v;
  }
  if (typeof r.url === 'string' && r.url.length <= URL_MAX && /^https?:\/\/\S+$/.test(r.url)) out.url = r.url;
  // The bots a card is addressed to (main settles them; shared/room.ts).
  if (Array.isArray(r.botIds)) {
    const ids = [...new Set(r.botIds.filter((id): id is string => typeof id === 'string' && BOT_ID_RE.test(id)))].slice(0, ROOM_LIMITS.MENTIONS_MAX);
    if (ids.length > 0) out.botIds = ids;
  }
  if (isBotSecretName(r.secretName)) out.secretName = r.secretName;
  if (typeof r.appId === 'string' && /^[a-z0-9-]{1,40}$/.test(r.appId)) out.appId = r.appId;
  if (typeof r.accessRequestId === 'string' && ACCESS_REQUEST_ID_RE.test(r.accessRequestId)) out.accessRequestId = r.accessRequestId;
  if (typeof r.folderChangeId === 'string' && /^chg-[0-9a-f]{16}$/.test(r.folderChangeId)) out.folderChangeId = r.folderChangeId;
  if (r.pointer === 'askedIn') out.pointer = 'askedIn';
  // The subject thread a card links (an approval card's PR thread).
  const linked = parseThreadId(r.threadId);
  if (linked) out.threadId = linked;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A `job_changed` card's record (RoomCard.jobChange), or undefined. */
export function sanitizeJobChange(value: unknown): RoomCard['jobChange'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const j = value as Record<string, unknown>;
  if (typeof j.botId !== 'string' || !BOT_ID_RE.test(j.botId)) return undefined;
  const side = (v: unknown): string | null | undefined => (v === null ? null : normalizeBotJob(v));
  const previous = side(j.previous);
  const next = side(j.next);
  if (previous === undefined || next === undefined) return undefined;
  return { botId: j.botId, previous, next };
}

const NOTICE_CODE_RE = /^[a-z][a-zA-Z0-9.]{0,63}$/;
const NOTICE_ARG_KEY_RE = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
const NOTICE_ARGS_MAX = 8;

/** A system card's notice (RoomCard.notice), or undefined. */
export function sanitizeNotice(value: unknown): CardNotice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const n = value as Record<string, unknown>;
  if (typeof n.code !== 'string' || !NOTICE_CODE_RE.test(n.code)) return undefined;
  const args: Record<string, string | number> = {};
  if (n.args && typeof n.args === 'object' && !Array.isArray(n.args)) {
    for (const [k, v] of Object.entries(n.args as Record<string, unknown>).slice(0, NOTICE_ARGS_MAX)) {
      if (!NOTICE_ARG_KEY_RE.test(k)) continue;
      if (typeof v === 'number' && Number.isFinite(v)) args[k] = v;
      else if (typeof v === 'string') args[k] = capBody(v);
    }
  }
  return Object.keys(args).length > 0 ? { code: n.code, args } : { code: n.code };
}

/** A card read from disk, or null when it is not one of this room's. */
export function parseCardLine(raw: unknown, workspaceId: string): RoomCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (c.version !== 1 || c.workspaceId !== workspaceId) return null;
  if (typeof c.id !== 'string' || c.id.length === 0 || c.id.length > 64) return null;
  if (typeof c.seq !== 'number' || !Number.isInteger(c.seq) || c.seq < 1) return null;
  if (typeof c.at !== 'number' || !Number.isFinite(c.at)) return null;
  const threadId = parseThreadId(c.threadId);
  const actor = sanitizeParty(c.actor);
  if (!threadId || !actor || !isCardKind(c.kind)) return null;
  const title = oneLine(c.title, ROOM_LIMITS.TITLE_MAX);
  if (!title) return null;
  const body = typeof c.body === 'string' ? capBody(c.body) : undefined;
  const refs = sanitizeRefs(c.refs);
  const jobChange = c.kind === 'job_changed' ? sanitizeJobChange(c.jobChange) : undefined;
  const notice = actor.kind === 'system' || c.kind === 'approval' || c.kind === 'question' ? sanitizeNotice(c.notice) : undefined;
  const attachments = c.kind === 'human' && actor.kind === 'human' ? parseRoomAttachments(c.attachments) : undefined;
  const routed = c.kind === 'human' && actor.kind === 'human' ? sanitizeRouted(c.routed) : undefined;
  const files = actor.kind === 'bot' ? parseRoomFiles(c.files) : undefined;
  const sources = actor.kind === 'bot' ? sanitizeRoomSources(c.sources) : undefined;
  const guest = c.kind === 'guest' && actor.kind === 'system' ? sanitizeGuestRef(c.guest) : undefined;
  // A guest card that does not say whose it is is not a card of this room.
  if (c.kind === 'guest' && !guest) return null;
  const reactions = sanitizeReactions(c.reactions, (id) => BOT_ID_RE.test(id));
  const marks = sanitizeCardMarks(c.marks);
  const work = workIdOf({ threadId, actor, refs }) ? sanitizeWork(c.work) : undefined;
  const routineRun = actor.kind === 'bot' || actor.kind === 'system' ? sanitizeRoutineRun(c.routineRun) : undefined;
  return {
    version: 1,
    id: c.id,
    seq: c.seq,
    workspaceId,
    threadId,
    kind: c.kind,
    at: c.at,
    actor,
    title,
    ...(body ? { body } : {}),
    ...(refs ? { refs } : {}),
    ...(c.state === 'open' || c.state === 'resolved' ? { state: c.state } : {}),
    ...(typeof c.replyTo === 'string' && c.replyTo.length > 0 && c.replyTo.length <= 64 ? { replyTo: c.replyTo } : {}),
    ...(isClientId(c.clientPostId) ? { clientPostId: c.clientPostId } : {}),
    ...(c.closes === true ? { closes: true as const } : {}),
    ...(jobChange ? { jobChange } : {}),
    ...(c.greeting === true && c.kind === 'question' ? { greeting: true as const } : {}),
    ...(notice ? { notice } : {}),
    ...(attachments ? { attachments } : {}),
    ...(routed ? { routed } : {}),
    ...(files ? { files } : {}),
    ...(sources ? { sources } : {}),
    ...(guest ? { guest } : {}),
    ...(c.origin === 'guest' ? { origin: 'guest' as const } : {}),
    ...(reactions ? { reactions } : {}),
    ...(typeof c.changedSeq === 'number' && Number.isSafeInteger(c.changedSeq) && c.changedSeq > c.seq ? { changedSeq: c.changedSeq } : {}),
    ...(c.groupTurn === true && actor.kind === 'bot' ? { groupTurn: true as const } : {}),
    ...(marks ? { marks } : {}),
    ...(typeof c.clean === 'boolean' ? { clean: c.clean } : {}),
    ...(c.drafted === true && actor.kind === 'human' ? { drafted: true as const } : {}),
    ...(work ? { work } : {}),
    ...(routineRun ? { routineRun } : {}),
  };
}

/** RoomCard.marks, or undefined. */
export function sanitizeCardMarks(value: unknown): CardMarks | undefined {
  const v = value && typeof value === 'object' ? (value as Partial<CardMarks>) : {};
  const read = sanitizeConversationFolders(v.connectedRead);
  if (typeof v.botId !== 'string' || !v.botId || typeof v.conversation !== 'string' || !v.conversation || (v.tainted !== true && v.signedIn !== true && v.maybeSignedIn !== true && !read)) return undefined;
  return { botId: v.botId, conversation: v.conversation, ...(v.tainted === true ? { tainted: true as const } : {}), ...(v.signedIn === true ? { signedIn: true as const } : {}), ...(v.maybeSignedIn === true ? { maybeSignedIn: true as const } : {}), ...(read ? { connectedRead: read } : {}), ...(v.ofWake === true ? { ofWake: true as const } : {}), ...(v.routine === true ? { routine: true as const } : {}), ...(Number.isSafeInteger(v.option) && (v.option as number) > 0 ? { option: v.option } : {}) };
}

/** A `guest` card's author (RoomCard.guest), or undefined. */
export function sanitizeGuestRef(value: unknown): RoomCard['guest'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const g = value as Record<string, unknown>;
  const name = sanitizeGuestName(g.name);
  return isGuestId(g.guestId) && name ? { guestId: g.guestId, name } : undefined;
}

/** The seq high-water mark line a compaction writes, or null. */
function seqMark(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = (raw as { seqMark?: unknown }).seqMark;
  return typeof m === 'number' && Number.isInteger(m) && m >= 0 ? m : null;
}

export function isClientId(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.length > 0 && value.length <= ROOM_LIMITS.CLIENT_ID_MAX && !/[\u0000-\u001f]/.test(value);
}

// ── Store ──────────────────────────────────────────────────────────────────

/** What a writer appends; id, seq and workspace stamping are the store's. */
export interface RoomCardInput {
  workspaceId: string;
  threadId?: ThreadId;
  kind: CardKind;
  actor: Party;
  title: string;
  body?: string;
  refs?: RoomCard['refs'];
  state?: 'open' | 'resolved';
  at?: number;
  /** Main-written closing card (see RoomCard.closes). */
  closes?: true;
  /** A plan's opening card (RoomCard.work); other work's is on record. */
  work?: WorkRecord;
  /** `job_changed` cards only (RoomCard.jobChange). */
  jobChange?: RoomCard['jobChange'];
  /** `question` cards only (RoomCard.greeting). */
  greeting?: true;
  /** System, approval and question cards only (RoomCard.notice). */
  notice?: CardNotice;
  /** The owner's `human` cards only (RoomCard.attachments): photos already
   *  in the room's store. */
  attachments?: RoomCard['attachments'];
  /** The owner's `human` cards only (RoomCard.routed). */
  routed?: RoomCard['routed'];
  /** Bot cards only (RoomCard.files): files already in the room's file
   *  store (roomFiles.ts). */
  files?: RoomCard['files'];
  /** Bot cards only (RoomCard.sources). */
  sources?: RoomCard['sources'];
  /** `guest` cards only, actor system (RoomCard.guest). */
  guest?: RoomCard['guest'];
  /** RoomCard.origin, from the item the card comes from: a bot card the
   *  caller decided at its call's start (written after an await, or after
   *  its wake ended), a system card derived from a guest-sourced item. A bot
   *  card written in a wake that is not known clean is stamped anyway,
   *  unless the caller says `'clean'`: it decided the card is clean at its
   *  call's start (never stored). */
  origin?: 'guest' | 'clean';
  /** Bot cards only (RoomCard.groupTurn). */
  groupTurn?: true;
  /** RoomCard.marks of the bot's words this card repeats, or null when they
   *  had none. Absent on a bot's card: its live conversation's. */
  marks?: CardMarks | null;
  /** RoomCard.clean: the caller decided it. Only for a bot's own words, and the
   *  owner's answer to a card or a question. Absent: false; null: an answer to
   *  a card from before the stamp, which is as old as that (handleRoomResolve
   *  alone). */
  clean?: boolean | null;
  /** RoomCard.drafted. */
  drafted?: boolean;
  /** RoomCard.routineRun as it was when the post began, or null when there
   *  was none. Absent on a bot's card: its running turn's. */
  routineRun?: CardRoutineRun | null;
}

/** A post from a bot or the owner: idempotent by clientPostId, and a replyTo
 *  must name a card of the same thread. */
export interface RoomPostInput extends RoomCardInput {
  replyTo?: string;
  clientPostId?: string;
}

export type RoomPostResult =
  | { ok: true; card: RoomCard; duplicate?: true }
  | { ok: false; code: 'invalid' | 'reply_to'; message: string };

/** main → renderer push on ROOM_EVENT. */
export interface RoomEventPayload {
  workspaceId: string;
  card: RoomCard;
  threadSummary: ThreadSummary;
}

interface RoomState {
  cards: RoomCard[];
  byId: Map<string, RoomCard>;
  nextSeq: number;
  /** Lines in the file (for compaction). */
  lines: number;
  seenFacts: Set<string>;
  /** clientPostId → card id. */
  byClientId: Map<string, string>;
  /** threadId → the owner's read position (seq). */
  readThrough: Record<string, number>;
  /** The room's file was there but could not be read: it started empty. */
  unreadable?: true;
  /** Cards of up to then may be missing: dropped past the cap, or a line
   *  that could not be read. Kept in the seq mark's line. */
  lostUpTo: number;
  /** The same for lines that could not be read alone. */
  tornUpTo: number;
}

export interface RoomWriterOptions {
  /** `<wmuxDir>/factory/rooms` */
  dir: string;
  now?: () => number;
  emit?: (payload: RoomEventPayload) => void;
  log?: (msg: string, err?: unknown) => void;
  /** Whether the bot reads the group chat living in this thread (`group:<id>`,
   *  or `general` when a group lives there), as it was at that time (now:
   *  Infinity): a `general` that is no group's is read but for what was said
   *  while it was one. Missing: no group chat is read, `general` is. */
  readsGroup?: (workspaceId: string, threadId: ThreadId, botId: string, at: number) => boolean;
  /** Whether the bot reads every room (a Coordinator). Missing: no. */
  readsEveryRoom?: (botId: string) => boolean;
  /** What is on record of a piece of work, by its thread (`task:`, `handoff:`),
   *  null when nothing is. */
  workOf?: (threadId: ThreadId) => WorkRecord | null;
  /** Until when what stands in this thread was said in a group chat the owner
   *  deleted since (Infinity: all of it), null when none was there
   *  (GroupStore.chatGone). Missing: none. */
  chatGone?: (workspaceId: string, threadId: ThreadId) => { until: number; sure: boolean } | null;
  /** Whether a piece of work, or a task started in its thread, still goes on.
   *  Missing: no. */
  workOpen?: (threadId: ThreadId) => boolean;
  /** The work the bot's running turn is about: the thread it runs in, its
   *  handoff and the one that answers, the tasks it was woken for. Missing: none. */
  turnWork?: (botId: string) => ThreadId[];
  /** Tests: smaller ROOM_STORE_LIMITS. */
  limits?: { maxCards?: number; compactSlack?: number };
}

/** Whose thread it is, when a bot does not read it: another bot's 1:1, a
 *  group chat it is not in, or work those started without it. */
export type HiddenThread = 'dm' | 'group' | 'work';

/** A thread opened for one piece of work. A PR's or an issue's is the room's,
 *  whoever started work in it. */
const WORK_THREAD_RE = /^(?:task|handoff|plan|report):/;

export function isWorkThread(threadId: ThreadId): boolean {
  return WORK_THREAD_RE.test(threadId);
}

/** The conversation a bot writes in now when its words count as clean
 *  (RoomCard.clean), else null. A Researcher's never do, as with what it hands on
 *  (wakeTaint.ts), nor those of a bot nobody knows, or of one whose engine goes
 *  to the web without wmux seeing it. */
export function writesCleanIn(bot: BotProfile | null | undefined): string | null {
  return bot && botTemplate(bot) !== 'researcher' && botWebSeen(bot) && conversationClean(bot.id) ? conversationId(bot.id) : null;
}

/** Whether wmux holds a card to have no outside text: the owner's own message, a
 *  card stamped so (RoomCard.clean), or a line of wmux's with nobody's words in
 *  it. A card that carries a mark is never one, whatever its stamp says. */
export function knownClean(c: Pick<RoomCard, 'kind' | 'actor' | 'notice' | 'body' | 'clean' | 'drafted' | 'origin' | 'marks'>): boolean {
  if (isGuestSourcedCard(c) || c.drafted || c.marks?.tainted || c.marks?.signedIn || c.marks?.maybeSignedIn) return false;
  if (c.clean) return true;
  if (c.actor.kind === 'system') return WORDLESS_NOTICES.has(c.notice?.code ?? '') && !(ENGINE_NOTICES.has(c.notice?.code ?? '') && c.body);
  return c.actor.kind === 'human' && c.kind === 'human' && !c.marks;
}

/** Whether a card is from before wmux stamped them, and nothing on it says more:
 *  a bot's words, or the owner's answer to them, which main writes down where it
 *  was to a question. Every one written since has a stamp, true or false. */
export function fromBeforeStamp(c: Pick<RoomCard, 'kind' | 'actor' | 'notice' | 'clean' | 'drafted' | 'origin' | 'marks'>): boolean {
  if (c.clean !== undefined || isGuestSourcedCard(c) || c.drafted || c.marks?.tainted || c.marks?.signedIn || c.marks?.maybeSignedIn) return false;
  if (c.actor.kind === 'system') return c.notice?.code === 'handoff.sent' && c.notice.args?.hop === 'answer';
  return c.actor.kind === 'bot' || (c.actor.kind === 'human' && c.kind !== 'human');
}

function cardId(): string {
  return `c-${Date.now().toString(36)}${randomBytes(5).toString('hex')}`;
}

/** When a card with such an id was made; NaN where the id does not tell. */
function cardMadeAt(id: string): number {
  return /^c-[0-9a-z]{8}[0-9a-f]{10}$/.test(id) ? parseInt(id.slice(2, 10), 36) : NaN;
}

const STATUS_RANK: Readonly<Record<ThreadSummary['status'], number>> = { open: 0, quiet: 1, closed: 2 };

function factCardKey(c: Pick<RoomCard, 'refs' | 'threadId' | 'kind'>): string {
  return `${c.refs?.factId ?? ''}:${c.threadId}:${c.kind}`;
}

function threadTitle(threadId: ThreadId): string {
  return threadId === GENERAL_THREAD ? 'General' : threadId;
}

/** A card of another bot's 1:1 than `reader`'s (none: no reader, nothing
 *  hidden). What one bot says with the owner there is not another bot's to
 *  read. */
const ACCESS_REQUEST_ID_RE = /^areq-[0-9a-f]{16}$/;

/** A card the reader may not get: an owner-only kind for any reader that is
 *  not the owner's view (`owner`). Fails closed: a caller that does not say
 *  it is the owner's view never gets one. */
function ownerOnlyHidden(card: Pick<RoomCard, 'kind'>, owner: boolean | undefined): boolean {
  return owner !== true && isOwnerOnlyCard(card);
}

/** The bot wrote the card, or the card names it. A refusal makes nobody part
 *  of what was refused. Pure. */
function cardInvolves(c: Pick<RoomCard, 'actor' | 'refs' | 'kind'>, botId: string): boolean {
  if (c.kind === 'refusal') return false;
  return (c.actor.kind === 'bot' && c.actor.botId === botId) || c.refs?.botId === botId || c.refs?.botIds?.includes(botId) === true;
}

/** Main's notices that hold nobody's words: a bot's name, a number, a time. */
const WORDLESS_NOTICES: ReadonlySet<string> = new Set(['bot.signedOut', 'bot.usageLimit', 'budget.exhausted', 'budget.held', 'workers.full', 'workers.off']);
/** Those whose body is the engine's own error text. */
const ENGINE_NOTICES: ReadonlySet<string> = new Set(['bot.signedOut', 'bot.usageLimit']);

/** The work a card is of, by its thread: that thread's, or the handoff a card
 *  of main's tells of in General. Null: none. */
function workIdOf(c: Pick<RoomCard, 'threadId' | 'actor' | 'refs'>): ThreadId | null {
  if (WORK_THREAD_RE.test(c.threadId)) return c.threadId;
  return c.threadId === GENERAL_THREAD && c.actor.kind === 'system' && c.refs?.handoffId ? `handoff:${c.refs.handoffId}` as ThreadId : null;
}

function sanitizeOrigin(v: Partial<WorkOrigin>): WorkOrigin {
  const from = parseThreadId(v.from);
  return {
    ...(from ? { from } : {}),
    ...(isRoomWorkspaceId(v.ws) ? { ws: v.ws } : {}),
    ...(typeof v.at === 'number' && Number.isFinite(v.at) ? { at: v.at } : {}),
    ...(v.unsure === true ? { unsure: true as const } : {}),
  };
}

/** RoomCard.work, or undefined. */
function sanitizeWork(value: unknown): WorkRecord | undefined {
  const v = value && typeof value === 'object' ? (value as Partial<WorkRecord>) : {};
  if (!Array.isArray(v.bots)) return undefined;
  const root = v.root && typeof v.root === 'object' ? sanitizeOrigin(v.root) : {};
  return { bots: v.bots.filter((id) => typeof id === 'string' && BOT_ID_RE.test(id)).slice(0, 2), ...sanitizeOrigin(v), ...(root.from ? { root } : {}) };
}

export class RoomWriter {
  private readonly rooms = new Map<string, RoomState>();
  private readonly now: () => number;
  private readonly log: (msg: string, err?: unknown) => void;
  private readonly maxCards: number;
  private readonly compactSlack: number;

  constructor(private readonly opts: RoomWriterOptions) {
    this.now = opts.now ?? Date.now;
    this.maxCards = opts.limits?.maxCards ?? ROOM_STORE_LIMITS.MAX_CARDS;
    this.compactSlack = opts.limits?.compactSlack ?? ROOM_STORE_LIMITS.COMPACT_SLACK;
    this.log = opts.log ?? ((m, e) => console.warn(`[factory] rooms: ${m}`, e ?? ''));
  }

  private file(workspaceId: string): string {
    return path.join(this.opts.dir, `${workspaceId}.jsonl`);
  }

  private readFile(workspaceId: string): string {
    return path.join(this.opts.dir, `${workspaceId}.read.json`);
  }

  private loadReadThrough(workspaceId: string): Record<string, number> {
    try {
      const raw = atomicReadJSONSync<unknown>(this.readFile(workspaceId));
      const threads = raw && typeof raw === 'object' ? (raw as { threads?: unknown }).threads : undefined;
      const out: Record<string, number> = {};
      if (threads && typeof threads === 'object') {
        for (const [k, v] of Object.entries(threads as Record<string, unknown>)) {
          const t = parseThreadId(k);
          if (t && typeof v === 'number' && Number.isInteger(v) && v >= 0) out[t] = Math.max(out[t] ?? -1, v);
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  /** The room, loaded on first use. Null for an id that is not filename-safe. */
  private room(workspaceId: string): RoomState | null {
    if (!isRoomWorkspaceId(workspaceId)) return null;
    const hit = this.rooms.get(workspaceId);
    if (hit) return hit;
    const state = this.load(workspaceId);
    this.rooms.set(workspaceId, state);
    return state;
  }

  private load(workspaceId: string): RoomState {
    const byId = new Map<string, RoomCard>();
    let lines = 0;
    let text = '';
    let unreadable = false;
    try {
      text = fs.readFileSync(this.file(workspaceId), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        unreadable = true;
        this.log(`room ${workspaceId} unreadable; starting empty`, err);
      }
    }
    let highWater = 0;
    let lostUpTo = 0;
    let tornUpTo = 0;
    let torn = false;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      lines += 1;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        torn = true;
        continue;
      }
      const mark = seqMark(raw);
      if (mark !== null) {
        highWater = Math.max(highWater, mark);
        const lost = (raw as { lostUpTo?: unknown }).lostUpTo;
        if (typeof lost === 'number' && Number.isFinite(lost)) lostUpTo = Math.max(lostUpTo, lost);
        const gone = (raw as { tornUpTo?: unknown }).tornUpTo;
        if (typeof gone === 'number' && Number.isFinite(gone)) tornUpTo = Math.max(tornUpTo, gone);
        continue;
      }
      const card = parseCardLine(raw, workspaceId);
      if (card) byId.set(card.id, card);
      else torn = true;
    }
    // Of when is not known: the next line may be an old card's newer version.
    if (torn) lostUpTo = tornUpTo = this.now();
    const cutoff = this.now() - ROOM_LIMITS.RETAIN_DAYS * DAY_MS;
    let cards = [...byId.values()].filter((c) => c.at >= cutoff || c.state === 'open');
    cards.sort((a, b) => a.seq - b.seq);
    if (cards.length > this.maxCards) {
      const all = cards;
      cards = capCards(all, this.maxCards);
      lostUpTo = Math.max(lostUpTo, droppedUpTo(all, cards));
    }
    const state: RoomState = {
      cards,
      byId: new Map(cards.map((c) => [c.id, c])),
      nextSeq: Math.max(highWater, ...[...byId.values()].map(roomCardMark)) + 1,
      lines,
      seenFacts: new Set(cards.filter((c) => c.refs?.factId).map(factCardKey).slice(-ROOM_STORE_LIMITS.SEEN_FACTS)),
      byClientId: new Map(cards.filter((c) => c.clientPostId).map((c) => [c.clientPostId as string, c.id])),
      readThrough: this.loadReadThrough(workspaceId),
      lostUpTo,
      tornUpTo,
      ...(unreadable ? { unreadable: true as const } : {}),
    };
    // Once for a damaged line, too: read again, it would count as of then.
    if (torn || state.lines - state.cards.length >= this.compactSlack || state.cards.length < byId.size) {
      this.compact(workspaceId, state);
    }
    return state;
  }

  private compact(workspaceId: string, state: RoomState): void {
    try {
      fs.mkdirSync(this.opts.dir, { recursive: true });
      // The seq high-water mark goes first, so a room emptied by retention
      // never hands out a seq a reader already passed.
      const lines = [JSON.stringify({ version: 1, seqMark: state.nextSeq - 1, ...(state.lostUpTo > 0 ? { lostUpTo: state.lostUpTo } : {}), ...(state.tornUpTo > 0 ? { tornUpTo: state.tornUpTo } : {}) }), ...state.cards.map((c) => JSON.stringify(c))];
      atomicWriteTextSync(this.file(workspaceId), `${lines.join('\n')}\n`);
      state.lines = lines.length;
    } catch (err) {
      this.log(`room ${workspaceId} not compacted`, err);
    }
  }

  /** Persist one card line; false when the write failed (nothing changes
   *  in memory then). */
  private writeLine(workspaceId: string, state: RoomState, card: RoomCard): boolean {
    try {
      appendJsonLines(this.file(workspaceId), [JSON.stringify(card)]);
      state.lines += 1;
    } catch (err) {
      this.log(`card ${card.id} not persisted in ${workspaceId}`, err);
      return false;
    }
    return true;
  }

  /** Cap and compact after a successful write. */
  private afterWrite(workspaceId: string, state: RoomState): void {
    if (state.cards.length > this.maxCards) {
      const all = state.cards;
      state.cards = capCards(all, this.maxCards);
      state.lostUpTo = Math.max(state.lostUpTo, droppedUpTo(all, state.cards));
      state.byId = new Map(state.cards.map((c) => [c.id, c]));
      this.compact(workspaceId, state);
    } else if (state.lines - state.cards.length >= this.compactSlack) {
      this.compact(workspaceId, state);
    }
  }

  private push(workspaceId: string, card: RoomCard): void {
    if (!this.opts.emit) return;
    try {
      this.opts.emit({ workspaceId, card, threadSummary: this.summary(workspaceId, card.threadId) });
    } catch (err) {
      this.log('room event not pushed', err);
    }
  }

  /** Append a card. Null when the workspace id, thread or title is invalid. */
  append(input: RoomCardInput, extra?: { replyTo?: string; clientPostId?: string }): RoomCard | null {
    const state = this.room(input.workspaceId);
    if (!state) return null;
    const threadId = input.threadId === undefined ? GENERAL_THREAD : parseThreadId(input.threadId);
    // A stored bot secret never lands in a room (secretRedaction.ts).
    const title = oneLine(typeof input.title === 'string' ? redactStoredSecrets(input.title) : input.title, ROOM_LIMITS.TITLE_MAX);
    const actor = sanitizeParty(input.actor);
    if (!threadId || !title || !actor || !isCardKind(input.kind)) return null;
    const body = capBody(typeof input.body === 'string' ? redactStoredSecrets(input.body) : input.body);
    const refs = sanitizeRefs(redactStoredSecretsDeep(input.refs));
    const jobChange = input.kind === 'job_changed' ? sanitizeJobChange(redactStoredSecretsDeep(input.jobChange)) : undefined;
    const notice = actor.kind === 'system' || input.kind === 'approval' || input.kind === 'question' ? sanitizeNotice(redactStoredSecretsDeep(input.notice)) : undefined;
    const attachments = input.kind === 'human' && actor.kind === 'human' ? parseRoomAttachments(input.attachments) : undefined;
    const routed = input.kind === 'human' && actor.kind === 'human' ? sanitizeRouted(input.routed) : undefined;
    const files = actor.kind === 'bot' ? parseRoomFiles(input.files) : undefined;
    const sources = actor.kind === 'bot' ? sanitizeRoomSources(input.sources) : undefined;
    const guest = input.kind === 'guest' && actor.kind === 'system' ? sanitizeGuestRef(input.guest) : undefined;
    if (input.kind === 'guest' && !guest) return null;
    // A system card derived from a guest-sourced item passes its origin too.
    const fromGuestTurn = input.origin === 'guest' || (input.origin === undefined && actor.kind === 'bot' && guestSourcedTurn(actor));
    const marks = input.marks !== undefined ? input.marks : actor.kind === 'bot' ? cardMarksOf(actor.botId) : undefined;
    // A system card's only when main names it: the report of a routine that reads apps.
    const routineRun = actor.kind === 'system' ? sanitizeRoutineRun(redactStoredSecretsDeep(input.routineRun)) : actor.kind !== 'bot' ? undefined : input.routineRun !== undefined ? sanitizeRoutineRun(input.routineRun) : routineRunNow(actor.botId);
    // Its record; else what main gives (a plan's), else what an earlier card
    // of it kept, here or in the room it came from.
    const workId = workIdOf({ threadId, actor, refs });
    const onRecord = workId ? this.workOn(workId) : null;
    const work = workId ? sanitizeWork(onRecord?.from && !onRecord.unsure ? onRecord : (input.work && this.rooted(input.work)) ?? this.keptWork(workId) ?? onRecord) : undefined;
    // A fact delivered twice (a re-subscribe, a replay) writes one card.
    const factKey = refs?.factId ? factCardKey({ refs, threadId, kind: input.kind }) : null;
    if (factKey && state.seenFacts.has(factKey)) return null;
    const card: RoomCard = {
      version: 1,
      id: cardId(),
      seq: state.nextSeq,
      workspaceId: input.workspaceId,
      threadId,
      kind: input.kind,
      at: input.at ?? this.now(),
      actor,
      title,
      ...(body ? { body } : {}),
      ...(refs ? { refs } : {}),
      ...(input.state ? { state: input.state } : {}),
      ...(input.closes ? { closes: true as const } : {}),
      ...(jobChange ? { jobChange } : {}),
      ...(input.greeting === true && input.kind === 'question' ? { greeting: true as const } : {}),
      ...(notice ? { notice } : {}),
      ...(attachments ? { attachments } : {}),
      ...(routed ? { routed } : {}),
      ...(files ? { files } : {}),
      ...(sources ? { sources } : {}),
      ...(guest ? { guest } : {}),
      ...(fromGuestTurn ? { origin: 'guest' as const } : {}),
      ...(input.groupTurn === true && actor.kind === 'bot' ? { groupTurn: true as const } : {}),
      ...(marks ? { marks } : {}),
      ...(typeof input.clean === 'boolean' ? { clean: input.clean } : input.clean !== null && (actor.kind === 'bot' || (actor.kind === 'human' && input.kind !== 'human')) ? { clean: false } : {}),
      ...(input.drafted === true && actor.kind === 'human' ? { drafted: true as const } : {}),
      ...(work ? { work } : {}),
      ...(routineRun ? { routineRun } : {}),
      ...(extra?.replyTo ? { replyTo: extra.replyTo } : {}),
      ...(extra?.clientPostId ? { clientPostId: extra.clientPostId } : {}),
    };
    // Durable first: a card that did not reach the file does not exist.
    if (!this.writeLine(input.workspaceId, state, card)) return null;
    state.nextSeq = card.seq + 1;
    if (factKey) {
      state.seenFacts.add(factKey);
      if (state.seenFacts.size > ROOM_STORE_LIMITS.SEEN_FACTS) {
        const first = state.seenFacts.values().next().value;
        if (first !== undefined) state.seenFacts.delete(first);
      }
    }
    state.cards.push(card);
    state.byId.set(card.id, card);
    if (card.clientPostId) state.byClientId.set(card.clientPostId, card.id);
    this.afterWrite(input.workspaceId, state);
    this.push(input.workspaceId, card);
    return card;
  }

  /** A bot's or the owner's post. A clientPostId already used in this room
   *  returns that card (duplicate) instead of writing a second one. */
  post(input: RoomPostInput): RoomPostResult {
    const state = this.room(input.workspaceId);
    if (!state) return { ok: false, code: 'invalid', message: 'not a workspace id' };
    const clientPostId = isClientId(input.clientPostId) ? input.clientPostId : undefined;
    if (clientPostId) {
      const prior = state.byId.get(state.byClientId.get(clientPostId) ?? '');
      const used = { ok: false, code: 'invalid', message: 'that clientPostId is already used in this room' } as const;
      // Another's card is no duplicate of this post, and its text not an answer to it.
      if (prior && !sameParty(prior.actor, sanitizeParty(input.actor))) return used;
      // A guest-sourced card is returned only to a post of the same kind
      // (a guest's, or a bot's in a guest-sourced turn): any other reader
      // gets it only by asking (read's `guests`).
      if (prior && isGuestSourcedCard(prior)) {
        const actor = sanitizeParty(input.actor);
        const sameSource = prior.kind === 'guest' ? input.kind === 'guest' : input.origin === 'guest' || (input.origin === undefined && !!actor && guestSourcedTurn(actor));
        if (!sameSource) return used;
      }
      if (prior) return { ok: true, card: prior, duplicate: true };
    }
    const threadId = input.threadId === undefined ? GENERAL_THREAD : parseThreadId(input.threadId);
    if (input.replyTo !== undefined) {
      const parent = typeof input.replyTo === 'string' ? state.byId.get(input.replyTo) : undefined;
      if (!parent) return { ok: false, code: 'reply_to', message: `no card ${String(input.replyTo)} in this room` };
      if (parent.threadId !== threadId) return { ok: false, code: 'reply_to', message: 'a reply stays in the thread of the card it answers' };
    }
    const card = this.append(input, {
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(clientPostId ? { clientPostId } : {}),
    });
    return card ? { ok: true, card } : { ok: false, code: 'invalid', message: 'the card is not valid' };
  }

  /** Record that the owner read a thread through `seq` (only moves forward). */
  markRead(workspaceId: string, threadId: ThreadId, seq: number): boolean {
    const state = this.room(workspaceId);
    const thread = parseThreadId(threadId);
    if (!state || !thread || !Number.isInteger(seq) || seq < 0) return false;
    const through = Math.min(seq, state.nextSeq - 1);
    if ((state.readThrough[thread] ?? -1) >= through) return false;
    state.readThrough[thread] = through;
    try {
      fs.mkdirSync(this.opts.dir, { recursive: true });
      atomicWriteJSONSync(this.readFile(workspaceId), { version: 1, threads: state.readThrough });
    } catch (err) {
      this.log(`read position of ${workspaceId} not persisted`, err);
    }
    return true;
  }

  /** Change an open card's state (same id and seq); `undefined` takes the
   *  state off again (a card written with none). Null when there is no such
   *  card, it already has that state, or the write failed. */
  setState(workspaceId: string, id: string, next: 'open' | 'resolved' | undefined): RoomCard | null {
    const state = this.room(workspaceId);
    const cur = state?.byId.get(id);
    if (!state || !cur || cur.state === next) return null;
    const { state: _was, ...rest } = cur;
    const card: RoomCard = next ? { ...rest, state: next } : rest;
    if (!this.writeLine(workspaceId, state, card)) return null;
    state.byId.set(id, card);
    const idx = state.cards.findIndex((c) => c.id === id);
    if (idx >= 0) state.cards[idx] = card;
    this.afterWrite(workspaceId, state);
    this.push(workspaceId, card);
    return card;
  }

  /** Put a bot card's web sources on it once its turn is done (same id and
   *  seq; botWeb.ts placeSources). */
  setSources(workspaceId: string, id: string, raw: RoomSource[]): RoomCard | null {
    const state = this.room(workspaceId);
    const cur = state?.byId.get(id);
    const sources = sanitizeRoomSources(raw);
    if (!state || !cur || cur.actor.kind !== 'bot' || !sources) return null;
    const card: RoomCard = { ...cur, sources };
    if (!this.writeLine(workspaceId, state, card)) return null;
    state.byId.set(id, card);
    const idx = state.cards.findIndex((c) => c.id === id);
    if (idx >= 0) state.cards[idx] = card;
    this.afterWrite(workspaceId, state);
    this.push(workspaceId, card);
    return card;
  }

  /** Mark a card changed (same id and seq; the next seq as its
   *  changedSeq), with `state` when given: an access request card whose rows
   *  changed, opened or closed, so every view that polls by sinceSeq with
   *  changes (the owner's phone) reads it again. Null when there is no such
   *  card or it was not written. */
  touch(workspaceId: string, id: string, opts: { state?: 'open' | 'resolved' } = {}): RoomCard | null {
    const state = this.room(workspaceId);
    const cur = state?.byId.get(id);
    if (!state || !cur) return null;
    const card: RoomCard = { ...cur, ...(opts.state ? { state: opts.state } : {}), changedSeq: state.nextSeq };
    if (!this.writeLine(workspaceId, state, card)) return null;
    state.nextSeq += 1;
    state.byId.set(id, card);
    const idx = state.cards.findIndex((c) => c.id === id);
    if (idx >= 0) state.cards[idx] = card;
    this.afterWrite(workspaceId, state);
    this.push(workspaceId, card);
    return card;
  }

  /** A bot's reaction on a card (same id and seq), replacing its earlier
   *  one there. The change takes the next seq as the card's changedSeq, so
   *  a reader polling by sinceSeq sees it. Null when there is no such card, the reaction is not a
   *  palette emoji, the card already has it, or the card holds
   *  REACTIONS_PER_CARD_MAX other bots' reactions. */
  react(workspaceId: string, id: string, reaction: CardReaction): RoomCard | null {
    const state = this.room(workspaceId);
    const cur = state?.byId.get(id);
    if (!state || !cur || !BOT_ID_RE.test(reaction.botId) || !isReactionEmoji(reaction.emoji)) return null;
    const others = (cur.reactions ?? []).filter((r) => r.botId !== reaction.botId);
    const mine = cur.reactions?.find((r) => r.botId === reaction.botId);
    if (mine && mine.emoji === reaction.emoji && mine.ack === reaction.ack) return null;
    if (others.length >= REACTIONS_PER_CARD_MAX) return null;
    const card: RoomCard = { ...cur, reactions: [...others, { botId: reaction.botId, emoji: reaction.emoji, ...(reaction.ack ? { ack: true as const } : {}) }], changedSeq: state.nextSeq };
    if (!this.writeLine(workspaceId, state, card)) return null;
    state.nextSeq += 1;
    state.byId.set(id, card);
    const idx = state.cards.findIndex((c) => c.id === id);
    if (idx >= 0) state.cards[idx] = card;
    this.afterWrite(workspaceId, state);
    this.push(workspaceId, card);
    return card;
  }

  /** One card as readers see it: a stored bot secret is redacted even in a
   *  card written before that value was stored (secretRedaction.ts). */
  get(workspaceId: string, id: string): RoomCard | null {
    const card = this.room(workspaceId)?.byId.get(id) ?? null;
    return card ? redactStoredSecretsDeep(card) : null;
  }

  /** The file ids the kept bot cards of a room list (the room file store's
   *  sweep); null when the room's file could not be read, so its cards are
   *  not known. */
  fileIds(workspaceId: string): ReadonlySet<string> | null {
    const state = this.room(workspaceId);
    if (!state || state.unreadable) return null;
    const ids = new Set<string>();
    for (const c of state.cards) for (const f of c.files ?? []) ids.add(f.id);
    return ids;
  }

  /** The room's open cards of these kinds, in arrival order (the phone's
   *  push of what bots are waiting on: phone/BotPromptPushFeed.ts). An
   *  external guest's card is left out, as in `find` and `read`. */
  openCards(workspaceId: string, kinds: ReadonlySet<CardKind>): RoomCard[] {
    return (this.room(workspaceId)?.cards ?? []).filter((c) => c.state === 'open' && kinds.has(c.kind) && !isGuestSourcedCard(c) && !isOwnerOnlyCard(c));
  }

  /** The owner's view of the room's cards that match, in arrival order:
   *  guest-sourced ones included, stored bot secrets redacted (the owner's
   *  inbox, main/factory/inboxSources.ts). Never handed to a bot. `whole`
   *  is false when the room's file could not be read: the cards written
   *  since are listed, the older ones are unknown, not none. */
  ownerCards(workspaceId: string, match: (c: RoomCard) => boolean): { cards: RoomCard[]; whole: boolean; lostUpTo: number } {
    const state = this.room(workspaceId);
    return { cards: redactStoredSecretsDeep((state?.cards ?? []).filter(match)), whole: state?.unreadable !== true, lostUpTo: state?.lostUpTo ?? 0 };
  }

  /** The first card of the room that matches, newest first. An external
   *  guest's card is skipped unless `guests` is set, and so is one `dmReader`
   *  does not read (see `read`). */
  find(workspaceId: string, match: (c: RoomCard) => boolean, opts: { guests?: boolean; owner?: boolean; dmReader?: string; turnThread?: ThreadId | null } = {}): RoomCard | null {
    const cards = this.room(workspaceId)?.cards ?? [];
    const hidden = this.hiddenFrom(workspaceId, opts.dmReader, opts.turnThread);
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      if (isGuestSourcedCard(cards[i]) && opts.guests !== true) continue;
      if (ownerOnlyHidden(cards[i], opts.owner)) continue;
      if (match(cards[i]) && !hidden(cards[i])) return cards[i];
    }
    return null;
  }

  /** For the owner's window: a kept card with up to `each` before and after it
   *  in its thread, as `read` gives them, and whether there are more. null: it
   *  is not kept; 'unreadable': the file, or part of it, could not be read, so
   *  that is not known. */
  around(workspaceId: string, id: string, each: number): { cards: RoomCard[]; earlier: boolean; later: boolean } | 'unreadable' | null {
    const state = this.room(workspaceId);
    const card = state?.byId.get(id);
    if (!state) return 'unreadable';
    if (!card) {
      const lost = this.searchLost(state).incomplete;
      // One made after the damage was not in it.
      return !lost || (lost.upTo !== undefined && cardMadeAt(id) > lost.upTo) ? null : 'unreadable';
    }
    const thread = state.cards.filter((c) => c.threadId === card.threadId);
    const at = thread.findIndex((c) => c.id === id);
    if (at < 0) return null;
    return { cards: redactStoredSecretsDeep(thread.slice(Math.max(0, at - each), at + each + 1)), earlier: at > each, later: at + each + 1 < thread.length };
  }

  /** Why a bot does not read a thread, or null when it does. `turnThread`:
   *  the thread its running turn is in. */
  threadHidden(workspaceId: string, threadId: ThreadId, botId: string, turnThread?: ThreadId | null): HiddenThread | null {
    return this.threadReader(workspaceId, botId, turnThread)(threadId);
  }

  /** threadHidden for many threads of one room: the room is gone through once. */
  threadReader(workspaceId: string, botId: string, turnThread?: ThreadId | null): (threadId: ThreadId) => HiddenThread | null {
    return this.threadReaders(workspaceId, botId, turnThread).hidden;
  }

  /** Whether a work thread is of a conversation the bot has no part in. Unlike
   *  threadHidden, work it takes part in stays its own once the group chat it
   *  came from was deleted: for what the bot names, not what it reads. */
  workOfOthers(workspaceId: string, threadId: ThreadId, botId: string): boolean {
    return WORK_THREAD_RE.test(threadId) && !this.workReader(workspaceId, botId).owns(threadId);
  }

  /** Whether what was said in a thread then, of a handoff where one is named, is
   *  kept from a bot because the owner deleted the group chat it was said in or
   *  its work came from, as the card of it would be (hiddenFrom). */
  deletedReader(workspaceId: string, botId: string, turnThread?: ThreadId | null): (threadId: ThreadId, at: number, handoffId?: string) => boolean {
    const { hidden, gone } = this.threadReaders(workspaceId, botId, turnThread);
    return (t, at, handoffId) => {
      const chat = this.chatGone(workspaceId, t);
      const inIt = chat !== null && at <= chat.until;
      if (inIt && !chat.sure) return true;
      const work = WORK_THREAD_RE.test(t) ? t : handoffId ? `handoff:${handoffId}` as ThreadId : null;
      return work && gone(work) ? hidden(work) !== null : inIt;
    };
  }

  /** `gone`: whether the work was started from a group chat the owner deleted. */
  private threadReaders(workspaceId: string, botId: string, turnThread?: ThreadId | null): { hidden: (threadId: ThreadId) => HiddenThread | null; gone: (threadId: ThreadId) => boolean } {
    const known = new Map<ThreadId, HiddenThread | null>();
    let reader: ReturnType<RoomWriter['workReader']> | null = null;
    const work = (): ReturnType<RoomWriter['workReader']> => (reader ??= this.workReader(workspaceId, botId));
    const look = (t: ThreadId): HiddenThread | null => {
      const dm = dmThreadBot(t);
      if (dm) return dm === botId ? null : 'dm';
      if (groupThreadGroup(t)) return this.readsGroup(workspaceId, t, botId) ? null : 'group';
      if (!WORK_THREAD_RE.test(t) || t === turnThread) return null;
      return work().reads(t) ? null : 'work';
    };
    return {
      hidden: (t) => {
        let hidden = known.get(t);
        if (hidden === undefined) known.set(t, hidden = look(t));
        return hidden;
      },
      gone: (t) => work().gone(t),
    };
  }

  /** Until when what was said in this thread stood in a group chat the owner
   *  deleted since, or null; not `sure`: may have, which nobody can tell. */
  private chatGone(workspaceId: string, threadId: ThreadId): { until: number; sure: boolean } | null {
    if (threadId !== GENERAL_THREAD && !groupThreadGroup(threadId)) return null;
    try {
      return this.opts.chatGone?.(workspaceId, threadId) ?? null;
    } catch {
      return { until: Infinity, sure: false };
    }
  }

  /** Whether the bot reads what was said in `general` at that time. */
  readsGeneral(workspaceId: string, botId: string, at: number): boolean {
    return this.readsGroup(workspaceId, GENERAL_THREAD, botId, at);
  }

  private readsGroup(workspaceId: string, threadId: ThreadId, botId: string, at = Infinity): boolean {
    try {
      return this.opts.readsGroup?.(workspaceId, threadId, botId, at) ?? threadId === GENERAL_THREAD;
    } catch {
      return false;
    }
  }

  /** Give the cards written before RoomCard.work was kept, or by a version
   *  that does not keep it, what is on record of their work now; none where
   *  nothing is. Once at the start, a room at a time with the loop let go in
   *  between. Each room is written whole in one step, so a stop in the middle
   *  leaves it as it was, and a card that has it is not touched again.
   *  Resolves with how many cards got it. */
  async fillWork(pause: () => Promise<void> = () => new Promise((done) => { setImmediate(done); })): Promise<number> {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.opts.dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      /* no rooms yet */
    }
    let filled = 0;
    for (const file of files) {
      await pause();
      const workspaceId = file.slice(0, -'.jsonl'.length);
      const state = this.room(workspaceId);
      // One that could not be read is not written over.
      if (!state || state.unreadable) continue;
      const known = new Map<ThreadId, WorkRecord | undefined>();
      let here = 0;
      const cards = state.cards.map((c) => {
        const id = c.work ? null : workIdOf(c);
        if (!id) return c;
        if (!known.has(id)) known.set(id, sanitizeWork(this.workOn(id)));
        const work = known.get(id);
        if (!work || work.unsure) return c;
        here += 1;
        return { ...c, work };
      });
      if (here === 0) continue;
      state.cards = cards;
      state.byId = new Map(cards.map((c) => [c.id, c]));
      this.compact(workspaceId, state);
      filled += here;
    }
    return filled;
  }

  /** What a card of this work kept of it: an unsure origin only where no card
   *  has another. `inGeneral`: cards that tell of it in General alone. */
  keptWork(threadId: ThreadId, inGeneral = false): WorkRecord | undefined {
    let unsure: WorkRecord | undefined;
    for (const state of this.rooms.values()) {
      for (let i = state.cards.length - 1; i >= 0; i -= 1) {
        const c = state.cards[i];
        if (!c.work || workIdOf(c) !== threadId || (inGeneral && c.threadId !== GENERAL_THREAD)) continue;
        if (!c.work.unsure) return c.work;
        unsure ??= c.work;
      }
    }
    return unsure;
  }

  /** Whether there is such work: a card of it in this room, or a record. */
  workStands(workspaceId: string, threadId: ThreadId): boolean {
    return this.room(workspaceId)?.cards.some((c) => c.threadId === threadId) === true || this.workOn(threadId) !== null;
  }

  /** Where the work a bot starts in General comes from: with a handoff its turn
   *  is on, the conversation that was said in, by its record or what a card of
   *  it kept; else this General, only as far as nothing else tells. */
  originInGeneral(bot: { botId: string; workspaceId: string }, at: number, handoffId: string | undefined): WorkRecord {
    const hop = handoffId ? `handoff:${handoffId}` as ThreadId : null;
    const said = hop ? this.workOn(hop) ?? this.keptWork(hop, true) : null;
    return { ...(said?.from ? said : { from: GENERAL_THREAD, ws: bot.workspaceId, at, ...(handoffId && !said ? { unsure: true as const } : {}) }), bots: [bot.botId] };
  }

  /** What is on record of a piece of work now, and of the work it is from. */
  private workOn(threadId: ThreadId): WorkRecord | null {
    try {
      const work = this.opts.workOf?.(threadId);
      return work ? this.rooted(work) : null;
    } catch {
      return null;
    }
  }

  /** With where the work it is from came from: that one's record and cards may
   *  go before this one's. What a card kept of it counts before an unsure
   *  record, and a root that is unsure stays so. */
  private rooted(work: WorkRecord): WorkRecord {
    let up: WorkRecord | null = work;
    for (let n = 0; up?.from && WORK_THREAD_RE.test(up.from) && n < 8; n += 1) {
      const next: WorkRecord | null = this.opts.workOf?.(up.from) ?? null;
      up = next?.from && !next.unsure ? next : this.keptWork(up.from) ?? (next?.from ? next : null);
      if (up?.root) return { ...work, root: up.root };
    }
    return up && up !== work && up.from ? { ...work, root: { from: up.from, ws: up.ws, at: up.at, unsure: up.unsure } } : work;
  }

  /** Which work a bot reads: all but what is known to come from another bot's
   *  1:1 or a group chat the bot does not read, and that too where it takes
   *  part (a card of its own or one naming it, or the work is its own). Where
   *  work comes from is told by its cards (RoomCard.work, and those that link
   *  its thread) and its record. A Coordinator reads what any live group chat
   *  started. Work from a group chat the owner deleted (`gone`) is read by those
   *  that take part while it, or work started from it, goes on or the bot's turn
   *  is about it, and then by none; `owns`: without that last rule. */
  private workReader(workspaceId: string, botId: string): { reads: (threadId: ThreadId) => boolean; owns: (threadId: ThreadId) => boolean; gone: (threadId: ThreadId) => boolean } {
    type Origin = WorkOrigin & { from: ThreadId };
    const part = new Set<ThreadId>();
    const open = new Set<ThreadId>();
    /** When the first card kept of a piece of work was made. */
    const firstAt = new Map<ThreadId, number>();
    const origins = new Map<ThreadId, Map<string, Origin>>();
    const unsure = new Map<ThreadId, Origin>();
    const add = (thread: ThreadId, o: Origin): void => {
      let of = origins.get(thread);
      if (!of) origins.set(thread, of = new Map());
      of.set(`${o.from} ${o.ws ?? ''} ${o.at ?? ''}`, o);
    };
    const tie = (thread: ThreadId, to: ThreadId): void => {
      if (WORK_THREAD_RE.test(thread) && (dmThreadBot(to) || groupThreadGroup(to))) add(thread, { from: to });
    };
    const note = (thread: ThreadId, w: WorkRecord | null | undefined): void => {
      if (w?.bots.includes(botId)) part.add(thread);
      const say = (t: ThreadId, from: ThreadId, o: WorkOrigin): void => { if (o.unsure) unsure.set(t, { ...o, from }); else add(t, { ...o, from }); };
      if (w?.from) say(thread, w.from, w);
      // Known of the work it is from too, whose own cards and record may be gone.
      if (w?.from && w.root?.from) say(w.from, w.root.from, w.root);
    };
    for (const c of this.room(workspaceId)?.cards ?? []) {
      if (cardInvolves(c, botId)) part.add(c.threadId);
      // A handoff told of in General keeps it on that card.
      const id = workIdOf(c) ?? c.threadId;
      note(id, c.work);
      if (!firstAt.has(id)) firstAt.set(id, c.at);
      if (c.state === 'open') open.add(c.threadId);
      // As threadLinked ties a thread to a conversation.
      const linked = c.refs?.threadId;
      if (c.actor.kind !== 'system' || !linked || c.refs?.pointer === 'askedIn') continue;
      tie(c.threadId, linked);
      if (linked.startsWith('handoff:')) tie(linked, c.threadId);
    }
    let everyRoom = false;
    try {
      everyRoom = this.opts.readsEveryRoom?.(botId) === true;
    } catch {
      /* not known: no */
    }
    const startedIn = (t: ThreadId): Origin[] => {
      note(t, this.workOn(t));
      const last = unsure.get(t);
      return [...(origins.get(t)?.values() ?? (last ? [last] : []))];
    };
    // Asked for in a chat deleted since; at a time nobody noted: as its first card.
    const fromGone = (t: ThreadId, o: Origin): boolean => {
      const chat = this.chatGone(o.ws ?? workspaceId, o.from);
      return chat?.sure === true && (groupThreadGroup(o.from) !== null || (o.at ?? firstAt.get(t) ?? Infinity) <= chat.until);
    };
    const gone = (t: ThreadId, seen: readonly ThreadId[] = []): boolean => startedIn(t).some((o) => (WORK_THREAD_RE.test(o.from)
      ? o.from !== t && !seen.includes(o.from) && gone(o.from, [...seen, t])
      : fromGone(t, o)));
    let about: ThreadId[] | null = null;
    const turnIsAbout = (t: ThreadId): boolean => {
      if (!about) {
        try {
          about = this.opts.turnWork?.(botId) ?? [];
        } catch {
          about = [];
        }
        // What it was started from, which goes on with it.
        for (const w of about) note(w, this.workOn(w));
      }
      return about.includes(t);
    };
    const goesOn = (t: ThreadId, seen: readonly ThreadId[] = []): boolean => {
      if (open.has(t) || turnIsAbout(t)) return true;
      try {
        if (this.opts.workOpen?.(t)) return true;
      } catch {
        /* not known: as its cards say */
      }
      const next = [...seen, t];
      return [...new Set([...origins.keys(), ...unsure.keys()])].some((of) => !next.includes(of)
        && ([...(origins.get(of)?.values() ?? [])].some((o) => o.from === t) || unsure.get(of)?.from === t) && goesOn(of, next));
    };
    const reads = (t: ThreadId, keeps: boolean, seen: readonly ThreadId[] = []): boolean => {
      const from = startedIn(t);
      if (part.has(t) && (keeps || !gone(t) || goesOn(t))) return true;
      const started = from.map((o) => {
        const f = o.from;
        const dm = dmThreadBot(f);
        if (dm) return { closed: dm !== botId, read: dm === botId };
        // A task started in a piece of work is as that work is.
        if (WORK_THREAD_RE.test(f)) {
          const read = f !== t && !seen.includes(f) && reads(f, keeps, [...seen, t]);
          return { closed: !read, read };
        }
        // A PR's or an issue's thread is the room's.
        if (f !== GENERAL_THREAD && !groupThreadGroup(f)) return { closed: false, read: true };
        // Asked for at a time nobody noted: as if a group chat was there then.
        const read = this.readsGroup(o.ws ?? workspaceId, f, botId, o.at ?? 0);
        // Of a link alone the room is not known, of an older record not when:
        // a Coordinator may read it, but for what is of a deleted chat.
        return { closed: ((o.ws !== undefined && (o.at !== undefined || f !== GENERAL_THREAD)) || (!keeps && fromGone(t, o))) && !read, read };
      });
      return started.length === 0 || started.some((x) => x.read) || (everyRoom && !started.some((x) => x.closed));
    };
    return { reads: (t) => reads(t, false), owns: (t) => reads(t, true), gone: (t) => gone(t) };
  }

  /** Which cards a bot does not read (none: no reader, nothing hidden). Called
   *  into a group chat it is not in, it gets there, while that turn runs, what
   *  called it. Its own cards it reads anywhere, and in General what answers
   *  them. A handoff told of in General is read there by those who read the
   *  conversation it comes from. In a
   *  `general` that is or was a group chat, a bot that does not read it gets
   *  its own cards, those that name it, and main's notices that hold no words.
   *  Of a group chat the owner deleted no bot reads anything, its own cards
   *  there included, but for work that goes on (workReader). */
  private hiddenFrom(workspaceId: string, botId: string | undefined, turnThread: ThreadId | null | undefined): (c: RoomCard) => boolean {
    if (botId === undefined) return () => false;
    const { hidden, gone } = this.threadReaders(workspaceId, botId, turnThread);
    const goneIn = new Map<ThreadId, boolean>();
    const isGone = (t: ThreadId): boolean => {
      let is = goneIn.get(t);
      if (is === undefined) goneIn.set(t, is = gone(t));
      return is;
    };
    const chats = new Map<ThreadId, ReturnType<RoomWriter['chatGone']>>();
    const chatOf = (t: ThreadId): ReturnType<RoomWriter['chatGone']> => {
      let chat = chats.get(t);
      if (chat === undefined) chats.set(t, chat = this.chatGone(workspaceId, t));
      return chat;
    };
    const deleted = (c: RoomCard): boolean => {
      if (WORK_THREAD_RE.test(c.threadId)) return hidden(c.threadId) !== null && isGone(c.threadId);
      const chat = chatOf(c.threadId);
      const inIt = chat !== null && c.at <= chat.until;
      if (inIt && !chat.sure) return true;
      const hop = c.work?.from ? workIdOf(c) : null;
      if (hop && isGone(hop)) return hidden(hop) !== null;
      if (!inIt) return false;
      // What main tells there of work that goes on is of that work.
      const told = workIdOf(c) ?? (c.actor.kind === 'system' && c.refs?.taskId ? `task:${c.refs.taskId}` as ThreadId : null);
      return !told || !isGone(told) || hidden(told) !== null;
    };
    // Read all along, or from some time on, or not.
    const always = this.readsGeneral(workspaceId, botId, 0);
    const since = always || this.readsGeneral(workspaceId, botId, Infinity);
    const own = (c: RoomCard | undefined): boolean => c?.actor.kind === 'bot' && c.actor.botId === botId;
    const byId = this.room(workspaceId)?.byId;
    const named = (c: RoomCard): boolean => cardInvolves(c, botId) || (!!c.replyTo && own(byId?.get(c.replyTo)));
    return (c) => {
      if (deleted(c)) return true;
      if (own(c)) return false;
      if (c.threadId !== GENERAL_THREAD) {
        const why = hidden(c.threadId);
        return why !== null && !(why === 'group' && c.threadId === turnThread && named(c));
      }
      const hop = c.work?.from ? workIdOf(c) : null;
      if (hop && hidden(hop) !== null) return !named(c);
      if (always || (since && this.readsGeneral(workspaceId, botId, c.at))) return false;
      return !named(c) && !(c.actor.kind === 'system' && WORDLESS_NOTICES.has(c.notice?.code ?? ''));
    };
  }

  /** Cards in arrival (seq) order, at most `limit` (≤ PAGE). threadId
   *  omitted: every card; `general`: the general thread only. With sinceSeq:
   *  the cards after it, `hasMore` when the page stopped short; without: the
   *  newest page. Pass `nextSinceSeq` back to continue. `changes`: a
   *  forward read also brings back a card changed since (a reaction), by
   *  roomCardMark; the page holds the earliest changes, in seq order.
   *
   *  An external guest's cards (kind `guest`, outside text) are left out
   *  unless `guests` is set: only the owner's views, the guest's own read and
   *  the guest's own (tainted) wake ask for them, so a bot never reads a
   *  guest's words by accident in a turn whose work may merge. */
  /** `dmReader`: a bot reading; another bot's 1:1, a group chat it is not in
   *  and work those started without it are left out (threadHidden), but for
   *  the work thread its running turn is in (`turnThread`), or what names it
   *  and its own in the group chat that turn is in.
   *  `owner`: the owner's view; owner-only cards (OWNER_ONLY_CARD_KINDS)
   *  are left out of every other read. */
  read(workspaceId: string, opts: { threadId?: ThreadId; sinceSeq?: number; limit?: number; guests?: boolean; dmReader?: string; turnThread?: ThreadId | null; changes?: boolean; owner?: boolean } = {}): { cards: RoomCard[]; nextSinceSeq: number; hasMore: boolean } {
    const state = this.room(workspaceId);
    if (!state) return { cards: [], nextSinceSeq: 0, hasMore: false };
    const limit = Math.max(1, Math.min(ROOM_LIMITS.PAGE, Math.floor(opts.limit ?? ROOM_LIMITS.PAGE)));
    const hidden = this.hiddenFrom(workspaceId, opts.dmReader, opts.turnThread);
    const inThread = opts.threadId === undefined ? state.cards : state.cards.filter((c) => c.threadId === opts.threadId);
    const scoped = inThread.filter((c) => (opts.guests === true || !isGuestSourcedCard(c)) && !hidden(c) && !ownerOnlyHidden(c, opts.owner));
    const since = typeof opts.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq) ? opts.sinceSeq : null;
    // Every reader (bots, the renderer's room.read, the phone's room routes)
    // gets cards with stored bot secrets redacted, whenever a card was written.
    if (since === null) {
      const cards = scoped.slice(-limit);
      return { cards: redactStoredSecretsDeep(cards), nextSinceSeq: cards[cards.length - 1]?.seq ?? 0, hasMore: false };
    }
    if (opts.changes === true) {
      const changed = scoped.filter((c) => roomCardMark(c) > since).sort((a, b) => roomCardMark(a) - roomCardMark(b));
      const taken = changed.slice(0, limit);
      const cards = [...taken].sort((a, b) => a.seq - b.seq);
      const last = taken[taken.length - 1];
      return { cards: redactStoredSecretsDeep(cards), nextSinceSeq: last ? roomCardMark(last) : since, hasMore: changed.length > limit };
    }
    const after = scoped.filter((c) => c.seq > since);
    const cards = after.slice(0, limit);
    return { cards: redactStoredSecretsDeep(cards), nextSinceSeq: cards[cards.length - 1]?.seq ?? since, hasMore: after.length > limit };
  }

  /** The owner's search: the cards whose title or body holds every term
   *  (searchTerms), newest first, at most `limit` (≤ SEARCH_MAX), only those
   *  with seq < `before` when given. Matched on the redacted text, so a stored
   *  bot secret is never found by its value. Guest cards are left out unless
   *  `guests` is set, as in `read`. */
  search(workspaceId: string, terms: readonly string[], opts: { before?: number; limit?: number; guests?: boolean; owner?: boolean } = {}): RoomSearchPage {
    const state = this.room(workspaceId);
    const before = typeof opts.before === 'number' && Number.isFinite(opts.before) ? opts.before : Infinity;
    if (!state || terms.length === 0) return { hits: [], nextBefore: 0, hasMore: false };
    const limit = searchLimit(opts.limit);
    const hits: RoomSearchHit[] = [];
    let hasMore = false;
    for (let i = state.cards.length - 1; i >= 0; i -= 1) {
      const c = state.cards[i];
      if (c.seq >= before) continue;
      if (isGuestSourcedCard(c) && opts.guests !== true) continue;
      if (ownerOnlyHidden(c, opts.owner)) continue;
      const title = redactStoredSecrets(c.title);
      const text = searchText(c, title);
      const snippet = matchSnippet(text, terms);
      if (snippet === null) continue;
      if (hits.length === limit) {
        hasMore = true;
        break;
      }
      hits.push(searchHit(c, title, snippet));
    }
    return { hits, nextBefore: hits[hits.length - 1]?.seq ?? 0, hasMore, ...this.searchLost(state) };
  }

  /** A bot's search: the cards it reads in the room that hold every word
   *  (searchWords), newest first, as `search` in the rest. Guest cards are left
   *  out, and so are the cards the bot does not read there, or is kept from
   *  (signedInStaysOut): neither a hit nor the paging tells of those, but for a
   *  number to go on from where it read none before its time was over.
   *
   *  A page on which no card holds the words as they were typed looks on for the
   *  newest that do (TYPED_MAX): a cut ending finds too much at times. They come
   *  last, beyond the limit; the paging does not count them.
   *
   *  Yields after each slice of SEARCH_SLICE_MS, for the caller to let others
   *  run, and ends after SEARCH_MAX_MS of its own work, or SEARCH_WHOLE_MS in
   *  all: `reached` is then how far back it got, and `nextBefore` goes on from
   *  there. Where others ran, the hits are made again at the end: what the bot
   *  reads and what is masked may have changed. */
  *searchFor(botId: string, workspaceId: string, words: readonly SearchWord[], opts: { before?: number; limit?: number; turnThread?: () => ThreadId | null; clock?: () => number } = {}): Generator<void, RoomSearchPage> {
    const clock = opts.clock ?? (() => performance.now());
    const began = clock();
    let slice = began;
    let worked = 0;
    const state = this.room(workspaceId);
    const before = typeof opts.before === 'number' && Number.isFinite(opts.before) ? opts.before : Infinity;
    if (!state || words.length === 0) return { hits: [], nextBefore: 0, hasMore: false };
    const limit = searchLimit(opts.limit);
    // As they are now: what is written meanwhile is for the next search.
    const cards = state.cards;
    const reads = this.searchReader(botId, workspaceId, opts.turnThread?.());
    const hits: RoomSearchHit[] = [];
    const further: RoomSearchHit[] = [];
    let typed = false;
    let hasMore = false;
    let paused = false;
    let last: RoomCard | null = null;
    let reached: { at: number | null; next: number } | null = null;
    for (let i = cards.length - 1, looked = 0; i >= 0; i -= 1) {
      const c = cards[i];
      if (c.seq >= before) continue;
      // Also for the cards it does not read: to tell that takes time as well.
      if (looked > 0 && looked % SEARCH_LOOK === 0) {
        const at = clock();
        if (worked + at - slice > SEARCH_MAX_MS || at - began > SEARCH_WHOLE_MS) {
          // On from the last card the bot reads, where there was one.
          reached = last ? { at: last.at, next: last.seq } : { at: null, next: c.seq + 1 };
          break;
        }
        if (at - slice > SEARCH_SLICE_MS) {
          paused = true;
          worked += at - slice;
          yield;
          slice = clock();
        }
      }
      looked += 1;
      if (!reads(c)) continue;
      last = c;
      const hit = wordsHit(c, words);
      if (!hit) continue;
      if (hits.length < limit) {
        hits.push(hit.hit);
        typed ||= hit.typed;
        continue;
      }
      hasMore = true;
      if (typed) break;
      if (hit.typed && further.push(hit.hit) === TYPED_MAX) break;
    }
    const page = hits[hits.length - 1]?.seq ?? 0;
    const stopped = reached !== null && hits.length < limit;
    let all = hits;
    let beyond = further;
    if (paused) {
      const readsNow = this.searchReader(botId, workspaceId, opts.turnThread?.());
      const again = (h: RoomSearchHit): RoomSearchHit | [] => { const c = state.byId.get(h.cardId); return (c && readsNow(c) && wordsHit(c, words)?.hit) || []; };
      all = hits.flatMap(again);
      beyond = further.flatMap(again);
    }
    return {
      hits: [...all, ...beyond],
      ...(beyond.length > 0 ? { further: beyond.length } : {}),
      nextBefore: stopped ? reached!.next : page,
      hasMore: hasMore || reached !== null,
      ...(stopped ? { reached: reached!.at } : {}),
      ...this.searchLost(state),
    };
  }

  /** Whether the bot may be given a card in a search. */
  private searchReader(botId: string, workspaceId: string, turnThread?: ThreadId | null): (c: RoomCard) => boolean {
    const hidden = this.hiddenFrom(workspaceId, botId, turnThread);
    const kept = signedInStaysOut(botId);
    return (c) => !isGuestSourcedCard(c) && !hidden(c) && !ownerOnlyHidden(c, false) && !(kept && cardMarkNews(botId, c.marks) === 'signedIn');
  }

  /** What a search says of cards that may be missing. Not of those a full room
   *  dropped: they are not kept. */
  private searchLost(state: RoomState): Pick<RoomSearchPage, 'incomplete'> {
    if (state.unreadable) return { incomplete: {} };
    return state.tornUpTo > this.now() - ROOM_LIMITS.RETAIN_DAYS * DAY_MS ? { incomplete: { upTo: state.tornUpTo } } : {};
  }

  summary(workspaceId: string, threadId: ThreadId): ThreadSummary {
    const state = this.room(workspaceId);
    const cards = state ? state.cards.filter((c) => c.threadId === threadId) : [];
    const last = cards[cards.length - 1];
    const openQuestions = cards.filter((c) => c.kind === 'question' && c.state === 'open').length;
    const openItems = cards.filter((c) => c.state === 'open').length;
    const through = state?.readThrough[threadId];
    let status: ThreadSummary['status'] = 'open';
    if (threadId !== GENERAL_THREAD && openItems === 0 && cards.some((c) => c.closes)) status = 'closed';
    else if (openItems === 0 && last && this.now() - last.at > ROOM_LIMITS.QUIET_DAYS * DAY_MS) status = 'quiet';
    const dmBotId = state ? threadLinked(state.cards, threadId, dmThreadBot) : null;
    const groupId = state && !dmBotId ? threadLinked(state.cards, threadId, groupThreadGroup) : null;
    return {
      threadId,
      title: threadId === GENERAL_THREAD ? threadTitle(threadId) : redactStoredSecrets(cards[0]?.title ?? threadTitle(threadId)),
      lastAt: last?.at ?? 0,
      lastSeq: last?.seq ?? 0,
      cardCount: cards.length,
      openQuestions,
      lastKind: last?.kind ?? 'fact',
      status,
      unread: through === undefined ? null : cards.filter((c) => c.seq > through && !isQuietNotice(c)).length,
      ...(cards[0] ? { firstAt: cards[0].at } : {}),
      ...(dmBotId ? { dmBotId } : {}),
      ...(groupId ? { groupId } : {}),
    };
  }

  /** Every thread of the room: open questions first, then open, quiet and
   *  closed threads, each newest first. */
  threads(workspaceId: string): ThreadSummary[] {
    const state = this.room(workspaceId);
    if (!state) return [];
    const ids = new Set<ThreadId>([GENERAL_THREAD, ...state.cards.map((c) => c.threadId)]);
    return [...ids]
      .map((t) => this.summary(workspaceId, t))
      .sort((a, b) => (b.openQuestions > 0 ? 1 : 0) - (a.openQuestions > 0 ? 1 : 0)
        || STATUS_RANK[a.status] - STATUS_RANK[b.status]
        || b.lastAt - a.lastAt);
  }

  /** Forget loaded rooms (tests; a later read reloads from disk). */
  unload(): void {
    this.rooms.clear();
  }
}

/** The bot whose 1:1 a thread is, or started it (`of` = dmThreadBot), or
 *  the group chat's (`of` = groupThreadGroup): its own `dm:<botId>` /
 *  `group:<id>`, or a thread one of main's cards ties to one — the opening
 *  hop linking it (`refs.threadId`), or the pointer card in it linking this
 *  thread. */
function threadLinked(cards: readonly RoomCard[], threadId: ThreadId, of: (t: unknown) => string | null): string | null {
  const own = of(threadId);
  if (own || threadId === GENERAL_THREAD || dmThreadBot(threadId) || groupThreadGroup(threadId)) return own;
  // A pointer card in a conversation ties to it only a thread wmux opened
  // for one piece of work (`handoff:`), as the room views read it
  // (shared/botsWork.ts): a long-lived subject's thread (a PR's) a pointer
  // links stays the room's, and so does a thread another conversation
  // opened that the owner followed up on from here (an askedIn pointer). A
  // card in the thread itself that links the conversation (an opening hop,
  // a task's lifecycle card) still ties it; an askedIn pointer there does not.
  const pointed = threadId.startsWith('handoff:');
  for (const c of cards) {
    if (c.actor.kind !== 'system') continue;
    if (c.threadId === threadId) {
      // An askedIn pointer here links where a follow-up asked in this
      // thread was sent (a 1:1, a group), not who opened this thread.
      const linked = c.refs?.pointer === 'askedIn' ? null : of(c.refs?.threadId);
      if (linked) return linked;
    } else if (pointed && c.refs?.threadId === threadId && c.refs.pointer !== 'askedIn') {
      const from = of(c.threadId);
      if (from) return from;
    }
  }
  return null;
}

/** A human card's routing (RoomCard.routed), or undefined. */
function sanitizeRouted(raw: unknown): RoomCard['routed'] {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { lead?: unknown; waiting?: unknown; answerer?: unknown };
  const lead = typeof r.lead === 'string' && BOT_ID_RE.test(r.lead) ? r.lead : undefined;
  const answerer = typeof r.answerer === 'string' && BOT_ID_RE.test(r.answerer) ? r.answerer : undefined;
  const waiting = Array.isArray(r.waiting)
    ? [...new Set(r.waiting.filter((id): id is string => typeof id === 'string' && BOT_ID_RE.test(id)))].slice(0, ROOM_LIMITS.MENTIONS_MAX)
    : [];
  return { ...(lead ? { lead } : {}), ...(waiting.length > 0 ? { waiting } : {}), ...(answerer ? { answerer } : {}) };
}

/** Keep `max` cards: open ones first, then the newest; seq order kept. */
/** The time of the newest card `kept` lacks. */
function droppedUpTo(all: readonly RoomCard[], kept: readonly RoomCard[]): number {
  const ids = new Set(kept.map((c) => c.id));
  return all.reduce((at, c) => (ids.has(c.id) ? at : Math.max(at, c.at)), 0);
}

function capCards(cards: RoomCard[], max: number): RoomCard[] {
  const open = cards.filter((c) => c.state === 'open');
  const rest = cards.filter((c) => c.state !== 'open');
  const keepRest = rest.slice(Math.max(0, rest.length - Math.max(0, max - open.length)));
  const keep = new Set([...open.slice(-max), ...keepRest]);
  return cards.filter((c) => keep.has(c));
}

// ── Facts → system cards ───────────────────────────────────────────────────

function botLabel(bots: BotDirectoryApi | undefined, botId: unknown): string {
  if (typeof botId !== 'string' || !botId) return 'a bot';
  try {
    const p: BotProfile | null = bots?.get(botId) ?? null;
    if (p) return p.name || p.role;
  } catch {
    /* label only */
  }
  return botId;
}

function str(v: unknown, max: number = ROOM_LIMITS.TITLE_MAX): string {
  return typeof v === 'string' ? oneLine(v, max) : '';
}

function prThread(fact: Fact): ThreadId {
  const key = normalizeRepoKey(fact.repoKey) ?? fact.repoKey;
  if (key && fact.ref?.pr) {
    const t = parseThreadId(prThreadId(key, fact.ref.pr));
    if (t) return t;
  }
  return GENERAL_THREAD;
}

function issueThread(fact: Fact): ThreadId {
  const key = normalizeRepoKey(fact.repoKey) ?? fact.repoKey;
  if (key && fact.ref?.issue) {
    const t = parseThreadId(issueThreadId(key, fact.ref.issue));
    if (t) return t;
  }
  return GENERAL_THREAD;
}

/** A task fact's thread: the thread of the wake that started the task
 *  (`payload.threadId`, from its ledger row — factIngest.ts), else the task's
 *  own `task:<id>`. */
function taskThread(fact: Fact): ThreadId {
  return taskOriginThread(fact.payload?.threadId)
    ?? ((fact.ref?.taskId && parseThreadId(`task:${fact.ref.taskId}`)) || GENERAL_THREAD);
}

/** The room thread a fact is about: its PR, issue or task thread, a
 *  handoff's or a message's own thread, else `general`. A wake the fact
 *  causes is pinned there (the trigger engine). Pure. */
export function factThreadId(fact: Fact): ThreadId {
  const k = fact.kind;
  if (k.startsWith('pr.') || k.startsWith('ci.') || k === 'verdict.recorded' || k.startsWith('merge.')) return prThread(fact);
  if (k.startsWith('issue.')) return issueThread(fact);
  // A comment that named a bot sits in its PR's or issue's thread.
  if (k === 'mention.received') return fact.ref?.pr !== undefined ? prThread(fact) : fact.ref?.issue !== undefined ? issueThread(fact) : GENERAL_THREAD;
  if (k.startsWith('task.') || k.startsWith('pane.')) return taskThread(fact);
  if (k.startsWith('handoff.') || k.startsWith('human.')) return parseThreadId(fact.payload?.threadId) ?? GENERAL_THREAD;
  // A Google fact is its bot's own (directed): its 1:1, never the shared room.
  if (k === 'mail.received' || k === 'calendar.starting_soon') {
    const botId = fact.ref?.botId;
    return typeof botId === 'string' && BOT_ID_RE.test(botId) ? dmThreadId(botId) : GENERAL_THREAD;
  }
  return GENERAL_THREAD;
}

function sha7(sha: unknown): string {
  return typeof sha === 'string' ? sha.slice(0, 7) : '';
}

/** The workspaces whose rooms a fact belongs in: its own workspace, else the
 *  workspaces with an enabled bot on its repo. */
export function factRooms(fact: Fact, bots: BotDirectoryApi | undefined): string[] {
  if (fact.workspaceId) return isRoomWorkspaceId(fact.workspaceId) ? [fact.workspaceId] : [];
  const repo = normalizeRepoKey(fact.repoKey);
  if (!repo || !bots) return [];
  let enabled: BotProfile[] = [];
  try {
    enabled = bots.listEnabled();
  } catch {
    return [];
  }
  const out = new Set<string>();
  // A guest workspace has no repository (botStore.ts); skipped all the same.
  for (const b of enabled) if (normalizeRepoKey(b.repo?.repoKey) === repo && isRoomWorkspaceId(b.workspaceId) && !guestSide(b.workspaceId)) out.add(b.workspaceId);
  return [...out];
}

/** The rooms a fact's cards go to, held to the island: when they span a
 *  guest workspace and another, only the fact's own workspace (a delivery
 *  the addressee's, a refusal the sender's), so no card crosses. */
export function islandRooms(workspaces: readonly string[], home: string | undefined): string[] {
  const distinct = [...new Set(workspaces)];
  if (distinct.length < 2 || !distinct.some((ws) => guestSide(ws))) return distinct;
  return home && distinct.includes(home) ? [home] : [];
}

interface SystemCard { workspaces: string[]; threadId: ThreadId; kind: CardKind; title: string; body?: string; refs?: RoomCard['refs']; closes?: true; notice?: CardNotice }

/** factoryStop.ts STOPPED_BY_OWNER: the summary of a task the owner's stop
 *  cancelled (not imported: the stop pulls in the fan-out notifier). */
const STOPPED_BY_OWNER_SUMMARY = 'stopped by owner';

/** The trust-dialog summary FanOutService writes (firstRunStuckSummary): it
 *  names an agent whose first-run watch can report one (firstRunWatch). */
export function trustDialogSummaryPattern(rows: readonly (AgentIdentityRow & { readonly slug: AgentSlug })[] = AGENT_ROWS): RegExp {
  const names = rows.filter((row) => row.firstRunWatch).map((row) => agentSlugToDisplay(row.slug).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^worker is waiting on (${names.join('|')})'s (?:workspace|(?:[a-z]+ )?folder) trust dialog;`);
}
const TRUST_DIALOG_SUMMARY = trustDialogSummaryPattern();

/** #2231 — why wmux itself moved a task to input_required, from the summary
 *  it wrote (FanOutService), so the room can word it in the reader's
 *  language; null for a worker's own words. Pure. */
export function inputRequiredWhy(summary: string): 'trustDialog' | 'firstRun' | 'launchFailed' | null {
  if (TRUST_DIALOG_SUMMARY.test(summary)) return 'trustDialog';
  if (/^worker is waiting on Claude Code's [^;]+; it needs a keypress in the pane$/.test(summary)) return 'firstRun';
  if (/^launch failed: no agent started in pane \S+ within \d+s/.test(summary)) return 'launchFailed';
  return null;
}

/** A task card's label in the English the card keeps, by its notice code. */
const TASK_CARD_LABEL: Readonly<Record<string, string>> = {
  'task.done': 'Task done',
  'task.reported': 'Task reported · in review',
  'task.failed': 'Task failed',
  'task.cancelled': 'Task cancelled',
  'task.stoppedByOwner': 'Task cancelled · stopped by owner',
  'task.inputRequired': 'Task needs input',
};

/** What a budget refusal stopped, in the English the card keeps (the
 *  reader's language comes from its notice, roomFormat.ts). */
const BUDGET_LIMIT_TEXT: Readonly<Record<string, string>> = {
  turns_hour: 'is out of turns for this hour',
  turns_day: 'is out of turns for today',
  concurrent_workers: 'is running as many workers as it may at once',
  worker_hours_day: 'has used its worker hours for today',
  factory_workers: 'waits: the bots run as many workers as they may at once',
};

/** The system card(s) a fact becomes, or null for kinds the room does not
 *  show (PR / issue / CI edges other than the closing ones — the bots post
 *  what they make of them; human.message — its `human` card was written with
 *  it). Pure. */
export function systemCardForFact(fact: Fact, bots?: BotDirectoryApi): SystemCard | null {
  const p = fact.payload ?? {};
  const baseRefs: FactRef & { factId: string } = { ...(fact.ref ?? {}), factId: fact.id };
  switch (fact.kind) {
    case 'handoff.received':
    case 'handoff.refused': {
      // The router puts both ends' workspaces in the payload: a cross-workspace
      // hop shows in both rooms.
      const workspaces = [p.toWorkspaceId, p.fromWorkspaceId, fact.workspaceId].filter(isRoomWorkspaceId);
      const threadId = parseThreadId(p.threadId) ?? GENERAL_THREAD;
      const title = str(p.title) || 'handoff';
      const to = str(p.toLabel) || botLabel(bots, fact.ref?.botId);
      const kind = str(p.handoffKind);
      // A thread opened from a coordinator's 1:1 or a group chat: the opening
      // hop links it.
      const openedIn = parseThreadId(p.openedIn);
      const dmLink = openedIn && (dmThreadBot(openedIn) || groupThreadGroup(openedIn)) ? { threadId: openedIn } : {};
      if (fact.kind === 'handoff.refused') {
        return {
          workspaces: [...new Set(workspaces)], threadId, kind: 'refusal',
          title: `Handoff refused (${str(p.code) || 'refused'}): ${title}`,
          body: capBody(p.detail, 1000), refs: { ...baseRefs, ...dmLink },
        };
      }
      // A room mention is the card that said it: its delivery adds no line.
      // A refused one shows above.
      if (p.mention === true) return null;
      // Worded in the reader's language only for a bot addressee (ref.botId:
      // handoffRouter emit's `directed`); the owner and wmux keep the English.
      const hop = kind || 'handoff';
      const hopNotice: CardNotice | undefined = fact.ref?.botId
        ? { code: 'handoff.sent', args: { hop, to, title, ...(p.relay === true && kind !== 'answer' ? { relay: 1 } : {}) } }
        : undefined;
      return {
        workspaces: [...new Set(workspaces)], threadId, kind: 'fact',
        title: kind === 'answer' ? `Answered → ${to}: ${title}`
          : p.relay === true ? `${kind || 'handoff'} → ${to}: ${title} (forwarded by wmux)`
          : `${kind || 'handoff'} → ${to}: ${title}`,
        ...(kind === 'answer' ? { body: capBody(p.answer, 1000) } : {}),
        ...(hopNotice ? { notice: hopNotice } : {}),
        refs: {
          ...baseRefs,
          ...(str(p.requestCardId) ? { requestCardId: str(p.requestCardId) } : {}),
          ...dmLink,
        },
      };
    }
    case 'task.done':
    case 'task.failed':
    case 'task.input_required': {
      // A task cancelled before it reported comes as task.failed (factIngest.ts)
      // but is not a failure: it says Cancelled, and stopped by owner when
      // the owner's stop ended it (factoryStop.ts).
      const cancelled = fact.kind === 'task.failed' && p.status === 'cancelled';
      const byOwner = cancelled && p.by === 'system' && p.summary === STOPPED_BY_OWNER_SUMMARY;
      // A worker that reported is not done: the task waits on review.
      const code = fact.kind === 'task.done' ? (p.status === 'review_requested' ? 'task.reported' : 'task.done')
        : byOwner ? 'task.stoppedByOwner'
          : cancelled ? 'task.cancelled'
            : fact.kind === 'task.failed' ? 'task.failed' : 'task.inputRequired';
      const gate = typeof p.gateExit === 'number' ? `gate exit ${p.gateExit}${p.gateHeadSha ? ` at ${sha7(p.gateHeadSha)}` : ''}` : '';
      const body = [byOwner ? '' : capBody(p.summary, 2000), gate].filter(Boolean).join('\n\n');
      const threadId = taskThread(fact);
      const title = str(p.title) || fact.ref?.taskId || 'task';
      const why = code === 'task.inputRequired' ? inputRequiredWhy(str(p.summary)) : null;
      // The agent whose trust dialog it is, for the words (Claude Code before it was named).
      const trustAgent = why === 'trustDialog' ? TRUST_DIALOG_SUMMARY.exec(str(p.summary))?.[1] : undefined;
      return {
        workspaces: factRooms(fact, bots), threadId, kind: 'fact',
        title: `${TASK_CARD_LABEL[code]}: ${title}`,
        // `by`: whose words the body is (LedgerEntry.summaryBy).
        notice: { code, args: { title, ...(!byOwner && str(p.summary) && str(p.summaryBy) ? { by: str(p.summaryBy) } : {}), ...(why ? { why } : {}), ...(trustAgent ? { agent: trustAgent } : {}) } },
        ...(body ? { body } : {}), refs: baseRefs,
        // A task's end closes only its own thread: in the issue, PR or other
        // thread it was started from, the subject is still open.
        ...(fact.kind === 'task.done' && threadId === `task:${fact.ref?.taskId}` ? { closes: true as const } : {}),
      };
    }
    case 'verdict.recorded': {
      const pr = fact.ref?.pr;
      const sha = sha7(fact.ref?.headSha);
      const by = botLabel(bots, fact.ref?.botId);
      return {
        workspaces: factRooms(fact, bots), threadId: prThread(fact), kind: 'fact',
        title: `Verdict ${str(p.verdict) || 'recorded'} for #${pr ?? '?'} at ${sha} by ${by}`,
        ...(capBody(p.summary, 2000) ? { body: capBody(p.summary, 2000) } : {}),
        refs: baseRefs,
        ...(typeof pr === 'number' && str(p.verdict) ? { notice: { code: 'verdict.recorded', args: { verdict: str(p.verdict), pr, sha, bot: by } } } : {}),
      };
    }
    case 'merge.done':
      return {
        workspaces: factRooms(fact, bots), threadId: prThread(fact), kind: 'fact',
        title: `Merged #${fact.ref?.pr ?? '?'} at ${sha7(fact.ref?.headSha)}`, refs: baseRefs, closes: true,
      };
    case 'pr.merged':
    case 'pr.closed': {
      const pr = fact.ref?.pr;
      return {
        workspaces: factRooms(fact, bots), threadId: prThread(fact), kind: 'fact',
        // A GitLab merge request is `MR !n`.
        title: `${fact.repoKey && isGitlabRepoKey(fact.repoKey) ? `MR !${pr ?? '?'}` : `PR #${pr ?? '?'}`} ${fact.kind === 'pr.merged' ? 'merged' : 'closed'}${str(p.title) ? `: ${str(p.title)}` : ''}`,
        refs: baseRefs, closes: true,
        ...(typeof pr === 'number' ? { notice: { code: fact.kind, args: { pr, ...(str(p.title) ? { title: str(p.title) } : {}) } } } : {}),
      };
    }
    case 'issue.closed':
      return {
        workspaces: factRooms(fact, bots), threadId: issueThread(fact), kind: 'fact',
        title: `Issue #${fact.ref?.issue ?? '?'} closed${str(p.title) ? `: ${str(p.title)}` : ''}`,
        refs: baseRefs, closes: true,
      };
    case 'merge.refused': {
      // Lane auto-merge off: the lane host posts the card itself, unless the
      // owner is asked to approve that PR (mergeLaneHost.ts refuse).
      if (p.cardHeld === true) return null;
      // The reasons in the owner's words; the fact keeps the raw codes.
      const body = capBody(formatLaneRefusal(typeof p.reason === 'string' ? p.reason : '', fact.repoKey), 2000);
      return {
        workspaces: factRooms(fact, bots), threadId: prThread(fact), kind: 'refusal',
        title: `Merge refused for #${fact.ref?.pr ?? '?'} at ${sha7(fact.ref?.headSha)}`,
        ...(body ? { body } : {}),
        refs: baseRefs,
      };
    }
    case 'bot.refused':
      return {
        workspaces: factRooms(fact, bots), threadId: GENERAL_THREAD, kind: 'refusal',
        title: `${botLabel(bots, fact.ref?.botId)} was refused ${str(fact.ref?.method) || 'a call'} (${str(p.reason) || 'surface'})`,
        refs: baseRefs,
      };
    case 'bot.budget_exhausted': {
      // Which limit, and when the bot picks up again (a turn limit frees by
      // itself as its window slides; BotRuntime computes the time).
      const name = botLabel(bots, fact.ref?.botId);
      const reason = str(p.reason);
      const until = typeof p.until === 'number' && Number.isFinite(p.until) && p.until > 0 ? p.until : null;
      const limit = BUDGET_LIMIT_TEXT[reason] ?? 'is out of budget';
      return {
        workspaces: factRooms(fact, bots), threadId: GENERAL_THREAD, kind: 'budget',
        title: `${name} ${limit}${until !== null ? `; it picks up again at ${formatHeldUntil(until, fact.at)}` : ''}`,
        refs: baseRefs,
        ...(reason in BUDGET_LIMIT_TEXT ? { notice: { code: 'budget.exhausted', args: { bot: name, limit: reason, ...(until !== null ? { until } : {}) } } } : {}),
      };
    }
    case 'bot.workers_full': {
      // Not a budget limit: the bot waits for a worker slot, its own, the
      // factory's or wmux's live fan-out cap, and is woken with its held
      // request when one frees.
      const name = botLabel(bots, fact.ref?.botId);
      const scope = p.scope === 'factory' ? 'factory' : p.scope === 'bot' ? 'bot' : p.scope === 'wmux' ? 'wmux' : null;
      const running = typeof p.running === 'number' && Number.isSafeInteger(p.running) ? p.running : null;
      const limit = typeof p.limit === 'number' && Number.isSafeInteger(p.limit) ? p.limit : null;
      if (!scope || running === null || limit === null) return null;
      // Only a held request starts by itself: a batch larger than the
      // bot's slots is refused unheld, and the bot is told to split it.
      const held = p.held === true;
      // No worker slots at all (the first run's bot): nothing waits.
      if (scope === 'bot' && limit === 0) {
        return {
          workspaces: factRooms(fact, bots), threadId: GENERAL_THREAD, kind: 'fact',
          title: `${name} started no workers: its worker limit is 0`,
          body: 'Nothing was started, pushed or opened as a pull request. Allow workers in its settings, then ask it again.',
          refs: baseRefs,
          notice: { code: 'workers.off', args: { bot: name } },
        };
      }
      return {
        workspaces: factRooms(fact, bots), threadId: GENERAL_THREAD, kind: 'fact',
        title: scope === 'bot'
          ? `${name} is waiting for a worker slot: ${running} of its ${limit} are in use`
          : scope === 'wmux'
            ? `${name} is waiting: all ${limit} tasks that can run at once are in use (including yours)`
            : `${name} is waiting for a worker slot: the bots use ${running} of ${limit}`,
        body: held
          ? 'It will start automatically when one finishes. This is not a budget limit.'
          : 'This is not a budget limit: a slot frees when a running worker ends.',
        refs: baseRefs,
        notice: { code: 'workers.full', args: { bot: name, scope, inUse: running, cap: limit, ...(held ? { held: 1 } : {}) } },
      };
    }
    case 'bot.notice': {
      // Main's own line to one bot; the owner sees it only when it says so
      // (a worker that could not start), in the thread it is about, title only.
      if (p.card !== true || !isRoomWorkspaceId(fact.workspaceId) || !str(p.title)) return null;
      // Main's stable code for it, when it wrote one (botNotices.ts).
      const notice = sanitizeNotice(p.notice);
      return {
        workspaces: [fact.workspaceId], threadId: parseThreadId(p.threadId) ?? GENERAL_THREAD,
        kind: p.topic === 'worker.start_failed' ? 'refusal' : 'fact',
        title: str(p.title), refs: baseRefs,
        ...(notice ? { notice } : {}),
      };
    }
    case 'bot.error': {
      // At the provider's usage limit: when the bot picks up by itself.
      const name = botLabel(bots, fact.ref?.botId);
      const until = typeof p.until === 'number' && Number.isFinite(p.until) && p.until > 0 ? p.until : null;
      // Signed out (a sign-in that ran out): the card offers Sign in.
      const signedOut = until === null && p.code === 'not_logged_in';
      return {
        workspaces: factRooms(fact, bots), threadId: GENERAL_THREAD, kind: 'fact',
        title: until !== null ? `${name} hit its usage limit; it picks up again at ${formatHeldUntil(until, fact.at)}` : signedOut ? `${name} is signed out of Claude` : `${name} hit an error`,
        ...(capBody(p.message, 1000) ? { body: capBody(p.message, 1000) } : {}),
        refs: baseRefs,
        notice: until !== null ? { code: 'bot.usageLimit', args: { bot: name, until } } : signedOut ? { code: 'bot.signedOut', args: { bot: name } } : { code: 'bot.error', args: { bot: name } },
      };
    }
    default:
      return null;
  }
}

const HANDOFF_CARD_FACTS: ReadonlySet<string> = new Set(['handoff.received', 'handoff.refused']);

/** Which facts are of a thread `botId` does not read, as their room card
 *  would be (RoomWriter), and do not name the bot itself. For every way a
 *  fact's words reach a bot: fact.poll, a wake's prompt, the gardener's.
 *  `turn`: where its turn runs; the work it runs in it reads. */
export function ofOthersThreads(botId: string, writer: (Pick<RoomWriter, 'threadReader' | 'readsGeneral'> & Partial<Pick<RoomWriter, 'deletedReader'>>) | null = getRoomWriter(), turn?: { workspaceId: string; threadId?: ThreadId | null }): (f: Fact) => boolean {
  const rooms = new Map<string, ReturnType<RoomWriter['threadReader']>>();
  const chats = new Map<string, ReturnType<RoomWriter['deletedReader']>>();
  return (f) => {
    if (inAnotherBotsDm(f.payload?.threadId, botId)) return true;
    if (!f.workspaceId || !writer) return false;
    const thread = factThreadId(f);
    const turnThread = turn?.workspaceId === f.workspaceId ? turn.threadId : null;
    // What was said in a group chat the owner deleted since, or in work from it,
    // also to this bot.
    if (/^(?:handoff|human)\./.test(f.kind) && writer.deletedReader) {
      const deleted = chats.get(f.workspaceId) ?? writer.deletedReader(f.workspaceId, botId, turnThread);
      chats.set(f.workspaceId, deleted);
      if (deleted(thread, f.at, f.ref?.handoffId)) return true;
    }
    if (f.ref?.botId === botId) return false;
    const hidden = rooms.get(f.workspaceId) ?? writer.threadReader(f.workspaceId, botId, turnThread);
    rooms.set(f.workspaceId, hidden);
    // In General only these repeat what somebody said.
    if (thread === GENERAL_THREAD) {
      if (!/^(?:handoff|human)\./.test(f.kind)) return false;
      const said = f.payload?.fromWorkspaceId;
      return !writer.readsGeneral(f.workspaceId, botId, f.at) || (isRoomWorkspaceId(said) && !writer.readsGeneral(said, botId, f.at))
        || (!!f.ref?.handoffId && hidden(`handoff:${f.ref.handoffId}`) !== null);
    }
    return hidden(thread) !== null;
  };
}

/** Write the system cards of one fact. Never throws. `handoffOf`:
 *  the handoff a fact names. */
/** The marks of a fact about a task that was started from a conversation that
 *  had read connected folders: its title, and what its worker reports. */
function taskWordMarks(fact: Fact, taskOf: ((taskId: string) => Pick<LedgerEntry, 'dispatch'> | null | undefined) | undefined): CardMarks | undefined {
  const taskId = fact.ref?.taskId;
  const d = taskId ? taskOf?.(taskId)?.dispatch : undefined;
  // A verdict's own words come from its bot's conversation (PrVerdictRecord).
  const own = fact.kind === 'verdict.recorded' ? sanitizeConversationFolders(fact.payload?.readFolders) : undefined;
  const botId = own ? fact.ref?.botId : d?.origin.botId;
  const read = own ? fitOrigins([...own, ...(d?.readFolders ?? [])]) : d?.readFolders;
  return read && botId ? { botId, conversation: `task:${taskId}`, connectedRead: read } : undefined;
}

export function writeFactCards(writer: RoomWriter, fact: Fact, bots?: BotDirectoryApi, handoffOf?: (handoffId: string) => Pick<Handoff, 'marks' | 'payload' | 'kind' | 'clean'> | null | undefined, taskOf?: (taskId: string) => Pick<LedgerEntry, 'dispatch'> | null | undefined): RoomCard[] {
  // A handoff's title is its bot's words: the card keeps their marks, and the
  // words of a signed-in one, which its fact does not carry.
  const handoff = HANDOFF_CARD_FACTS.has(fact.kind) && fact.ref?.handoffId ? handoffOf?.(fact.ref.handoffId) : undefined;
  const marks = handoff?.marks ?? taskWordMarks(fact, taskOf);
  if (handoff && (marks?.signedIn || marks?.maybeSignedIn)) {
    fact = { ...fact, payload: { ...fact.payload, title: handoff.payload.title, ...(fact.payload?.answer !== undefined ? { answer: handoff.payload.body } : {}) } };
  }
  let spec: SystemCard | null;
  try {
    spec = systemCardForFact(fact, bots);
  } catch {
    return [];
  }
  if (!spec) return [];
  const guest = guestSourcedFact(fact);
  const out: RoomCard[] = [];
  for (const workspaceId of islandRooms(spec.workspaces, fact.workspaceId)) {
    const card = writer.append({
      workspaceId,
      threadId: spec.threadId,
      kind: spec.kind,
      actor: { kind: 'system' },
      title: spec.title,
      ...(spec.body ? { body: spec.body } : {}),
      ...(spec.refs ? { refs: spec.refs } : {}),
      ...(spec.closes ? { closes: true as const } : {}),
      ...(spec.notice ? { notice: spec.notice } : {}),
      ...(guest ? { origin: 'guest' as const } : {}),
      ...(marks ? { marks } : {}),
      ...(spec.notice?.code === 'handoff.sent' && spec.notice.args?.hop === 'answer' ? { clean: handoff?.kind === 'answer' && handoff.clean === true } : {}),
      at: fact.at,
    });
    if (card) out.push(card);
  }
  return out;
}

/** The card of a turn that was running when the app quit (never replayed),
 *  in the thread that wake was pinned to. */
export function writeInterruptedWakeCard(writer: RoomWriter, ev: RoomBotHookEvent, bots?: BotDirectoryApi): RoomCard | null {
  if (ev.type !== 'wake.interrupted' || !isRoomWorkspaceId(ev.workspaceId)) return null;
  const threadId = ('threadId' in ev ? parseThreadId(ev.threadId) : null) ?? GENERAL_THREAD;
  return writer.append({
    workspaceId: ev.workspaceId,
    threadId,
    kind: 'fact',
    actor: { kind: 'system' },
    title: `${botLabel(bots, ev.botId)}'s turn was interrupted when the app quit; it is not replayed`,
    refs: { ...(ev.botId ? { botId: ev.botId } : {}) },
  });
}

/** "14:05" today, "Oct 14 14:05" on another day (local time). */
export function formatHeldUntil(until: number, now: number): string {
  const d = new Date(until);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`;
}

/** The status card of an owner's message held while its bot is out of
 *  turns, in that message's thread: one card per held wake, however often
 *  the runtime reports it (keyed by the wake id, across restarts too). */
export function writeHeldWakeCard(writer: RoomWriter, ev: RoomBotHookEvent, bots?: BotDirectoryApi): RoomCard | null {
  if (ev.type !== 'wake.held' || !('wakeId' in ev) || !isRoomWorkspaceId(ev.workspaceId)) return null;
  const threadId = parseThreadId(ev.threadId) ?? GENERAL_THREAD;
  const name = botLabel(bots, ev.botId);
  const at = 'until' in ev && typeof ev.until === 'number' ? ev.until : null;
  const until = at !== null ? ` until ${formatHeldUntil(at, ev.at)}` : '';
  const r = writer.post({
    workspaceId: ev.workspaceId,
    threadId,
    kind: 'budget',
    actor: { kind: 'system' },
    title: `Queued: ${name} is out of turns${until}; resume it in its profile`,
    refs: { botId: ev.botId },
    notice: { code: 'budget.held', args: { bot: name, ...(at !== null ? { until: at } : {}) } },
    clientPostId: `held:${ev.wakeId}`,
  });
  return r.ok && !r.duplicate ? r.card : null;
}

/** The card a bot runtime hook writes, if any. */
export function writeBotHookCard(writer: RoomWriter, ev: RoomBotHookEvent, bots?: BotDirectoryApi): RoomCard | null {
  return ev.type === 'wake.held' ? writeHeldWakeCard(writer, ev, bots) : writeInterruptedWakeCard(writer, ev, bots);
}

// ── The running writer ─────────────────────────────────────────────────────

let current: RoomWriter | null = null;

/** Set by the room module's start(). */
export function setRoomWriter(writer: RoomWriter | null): void {
  current = writer;
}

/** The room writer, or null before the factory started. */
export function getRoomWriter(): RoomWriter | null {
  return current;
}
