// routine.* and bot.stopMyWork — a bot's own routines and its own stop
// (shared/botRoutine.ts ROUTINE_RPC, shared/bot.ts BOT_RPC.stopMyWork),
// registered as the `routines` factory module (main/factory/factoryHost.ts).
//
// Who may call what (the handler is the gate):
//   routine.set     a bot, for itself only (the binding names it), and only in
//                   a turn on the owner's words (their message, or their
//                   answer to its question): a routine is a standing
//                   instruction the owner gave. Never from a conversation
//                   that took in outside text (conversationMarks.ts): the
//                   owner's words in it do not make what it read clean.
//                   There, a new routine the owner's own message asked for
//                   (their stored card, factory/ownerAsked.ts) becomes a
//                   `routine` approval card showing it whole instead, and
//                   their Approve on it saves it (approvals.ts
//                   proposeOwnerAsked); never from a turn started from
//                   outside text or a conversation holding a signed-in
//                   task's data, never a change to a routine, never in a
//                   thread other than the bot's 1:1 or the message's.
//                   Idempotent by clientRoutineId
//                   (default `wake:<wakeId>:r<n>` from the running wake).
//   routine.list    a bot: its own; the operator: one bot's (botId) or all.
//   routine.pause   a bot: pause or resume its own, at any time.
//   routine.ownerSet
//                   the operator (the main window) only, never a bot or the
//                   phone, and only for a bot on My Hermes: the owner writes
//                   that bot's routines. ownerSet marks a routine
//                   `author: 'owner'` and runs it in the bot's 1:1; it changes
//                   only a routine the owner wrote. Only such a routine is sent
//                   to My Hermes (myHermesTurn.ts).
//   routine.ownerPause / ownerRemove / ownerRun / ownerDropApp
//                   the operator only, for any bot's routines: the owner
//                   pauses or resumes, deletes (the routine and its queued
//                   wake; nothing else) or runs now any routine of the named
//                   bot. A routine the owner paused stays paused until the
//                   owner resumes it. Run now queues the same wake a slot
//                   does, so the turn is checked like one (budget, sandbox,
//                   outside text); on My Hermes only a routine the owner
//                   wrote runs (My Hermes refuses the bot's own). Run now
//                   with a cardId is Run again on that routine's "Couldn't
//                   start" card: refused for any other card or one already
//                   used, and the card is resolved once the run is queued.
//   bot.stopMyWork  a bot, for itself only: its open tasks, their gates and
//                   workers are stopped and its routines paused, as the
//                   owner's Stop bot does (factory/factoryStop.ts), except
//                   that its own running turn goes on to its end (so it can
//                   say so); that turn launches no further worker.
// Anyone else is refused. Before the module started every method answers
// `not_started`.
//
// A `files` routine (new files in a connected folder, factory/fileWatch.ts) is
// not set through any of these yet: the store refuses the kind.
//
// start() loads routines.json, starts the timer that fires them, lets the
// bot runtime show a routine in its wake and tell this module about parks,
// off switches and removals, and pauses / resumes routines with the "Run
// bots" switch.

import path from 'node:path';
import { net, powerMonitor } from 'electron';
import { BOT_EVENT, BOT_RPC, BOT_ID_RE, isOwnHermesEngine, type BotBinding, type BotEventPayload, type BotProfile } from '../../../shared/bot';
import { ROUTINE_RPC, ROUTINE_LIMITS, routineTexts, type BotRoutine, type RoutineSchedule, type RoutineOwnerSetParams, type RoutineResult, type RoutineSetParams } from '../../../shared/botRoutine';
import { GENERAL_THREAD, dmThreadId, groupThreadGroup, isNothingNotice, parseThreadId, type ThreadId } from '../../../shared/room';
import { getGroupStore, type GroupStore } from '../../factory/groupStore';
import type { RpcContext } from '../../../shared/rpc';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryRouter } from '../../factory/factoryHost';
import { TAINTED_CONVERSATION_SAVES_NOTHING, conversationNoted, conversationSignedIn, conversationTainted, noteFoldersShown, noteMarkRefusal, saveConversationNotes, savesHeldBy } from '../../factory/conversationMarks';
import { getSavedFrom, savingFromConversation } from '../../factory/savedFrom';
import { sameRequestBefore } from '../../factory/earlierRuns';
import { withoutHiddenText } from '../../../shared/botTextScan';
import { getApprovalService, ownerAskedTextProblem, type ApprovalRoutineHost, type ApprovalService } from '../../factory/approvals';
import { excerptAround, runningOwnerCardProof, runningOwnerWords, turnOnOwnerWords, type OwnerCardProof } from '../../factory/ownerAsked';
import { getAppRoutines } from '../../factory/appRoutines';
import { ROUTINE_MOVED, TICK_MIN_MS, RoutineStore, getRoutineStore, routinesPath, scheduleLabel, setRoutineStore } from '../../factory/routines';
import { getBotDirectory, getBotStore } from '../../factory/botStore';
import { botCommandsEnabled } from '../../factory/botCommandRules';
import { FileWatch, setFileWatch, type FileWatchDeps, type WatchedFolder } from '../../factory/fileWatch';
import { PageWatch, setPageWatch } from '../../factory/pageWatch';
import { nothingLines, tellOfPage } from '../../factory/pageCards';
import { holdsSecret } from '../../factory/secretRedaction';
import { webAddress } from '../../factory/webPage';
import { getFolderChanges, onFolderClosed } from '../../factory/folderChanges';
import { getWakeQueue, onWakeDropped } from '../../factory/wakeQueue';
import { getFactLog } from '../../factory/factLog';
import { botThreadRefusal, getRoomWriter, oneLine, readsGroupChat, resolveRoomPorts, runningWake, wakeOrdinals, wakeReplyTo, type FactoryRoomPorts, type RoomWriter } from '../../factory/roomWriter';
import { cardWords, ownAddresses, ownerAddresses, routineAddresses, routineWeb, whoWrote } from '../../factory/webAddresses';
import { getFactorySettings, getFactorySettingsStore, onFactorySettingsChanged } from '../../factory/factorySettings';
import { setBotRuntimePorts, type BotLifecycleEvent } from '../../factory/BotRuntime';
import { GUEST_TURN_STARTS_NO_WORKERS, guestOfRunningWake, runningWakeTainted, type GuestProvenance } from '../../factory/wakeTaint';
import { getFactoryStopPorts, stopFactoryWork } from '../../factory/factoryStop';

type Refusal = { ok: false; code: 'not_authorized' | 'not_started' | 'invalid_argument'; message: string };

function refuse(code: Refusal['code'], message: string): Refusal {
  return { ok: false, code, message };
}

function obj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export { turnOnOwnerWords };

const NOT_STARTED = refuse('not_started', 'routines are not running yet');

/** What a bot hears when its routine waits on the owner's card. */
export const REPORTS_IN_DM = 'It reports in your 1:1 with the owner, not in this conversation if that is another one: tell them so.';
export const ROUTINE_PENDING = 'Waiting for the owner: this conversation has read outside text or your owner\'s connected folders, or may hold something from a signed-in app, so the routine is on an approval card that shows it whole, and only their Approve saves it. Tell them it is there.';

/** Why a routine is not changed from a conversation that took in outside text. */
export const ROUTINE_CHANGE_REFUSED = 'this conversation has taken in outside text or may hold something from a signed-in app (or, for a routine that reads apps, has read a connected folder), so it changes no routine, even on the owner\'s words (it may only propose a new one for the owner to approve); ask the owner to start a new conversation with you (New conversation, on your profile in the Bots page) and to ask for it again there';

/** What a bot hears when the address of a page is not one the owner wrote. */
export const ROUTINE_ADDRESS_PENDING = 'Waiting for the owner: wmux cannot tell that they wrote this address themselves, so the routine is on an approval card that shows it whole, and only their Approve saves it. Tell them it is there.';
export const ROUTINE_ADDRESS_REFUSED = 'wmux cannot tell that the owner wrote this address themselves, and would open it again and again: ask them to send the address of the page by itself, and set the routine when they answer';

/** Why a routine from such a conversation does not run in that thread. */
export const ROUTINE_THREAD_REFUSED = 'a routine proposed from a conversation that has read outside text or may hold something from a signed-in app runs in your 1:1 or in the thread the owner asked in; leave thread_id out (it runs where the owner asked) or name your 1:1';

export interface RoutineHandlerDeps {
  store: () => RoutineStore | null;
  ownerWords?: (botId: string) => boolean;
  /** The guest provenance of the bot's running wake. Default: wakeTaint.ts. */
  guestWake?: (botId: string) => GuestProvenance;
  /** Whether the bot's live conversation took in outside text (none: yes).
   *  Default: conversationMarks.ts. */
  conversationTainted?: (botId: string) => boolean;
  /** Whether the bot's live conversation holds a signed-in task's data
   *  (none: yes). Default: conversationMarks.ts. */
  conversationSignedIn?: (botId: string) => boolean;
  /** Whether the bot's conversation read in a folder the owner connected.
   *  Default: conversationMarks.ts. */
  readFolder?: (botId: string) => boolean;
  /** Records where a saved text's words come from; false: not on disk.
   *  Default: savedFrom.ts. */
  savingFrom?: typeof savingFromConversation;
  /** Whether the bot's running wake is tainted (unknown: yes). Default: wakeTaint.ts. */
  wakeTainted?: (botId: string) => boolean;
  /** The owner's card the running wake is on, or null. Default: ownerAsked.ts. */
  ownerCard?: (botId: string) => OwnerCardProof | null;
  /** What the owner wrote in the running wake. Default: ownerAsked.ts. */
  ownerSaid?: (botId: string) => string;
  /** The approval store. Default: getApprovalService. */
  approvals?: () => Pick<ApprovalService, 'proposeOwnerAsked'> | null;
  /** Why a request of a message sent again is not made twice. Default: earlierRuns.ts. */
  askedBefore?: typeof sameRequestBefore;
  /** The default idempotency key of a routine set in the running turn. */
  defaultKey?: (botId: string) => string | undefined;
  stop?: (botId: string) => Promise<{ ok: boolean; workersStopped: number; gatesCancelled: number; routinesPaused?: number; code?: string; message?: string }>;
  /** A bot's profile. Default: the bot directory. */
  bot?: (botId: string) => BotProfile | null;
}

/** The bot an owner routine call names, or why not. Without `anyEngine`
 *  (ownerSet, but for new files) it must be on My Hermes. */
function ownerRoutineBot(raw: Record<string, unknown>, ctx: RpcContext | undefined, deps: RoutineHandlerDeps, anyEngine = false): { ok: true; bot: BotProfile } | Refusal {
  if (ctx?.operator !== true) return refuse('not_authorized', 'only the owner, in the wmux window, manages these routines');
  const botId = raw.botId;
  if (typeof botId !== 'string' || !BOT_ID_RE.test(botId)) return refuse('invalid_argument', 'botId must be a bot id');
  let bot: BotProfile | null = null;
  try {
    bot = (deps.bot ?? ((id: string) => getBotDirectory()?.get(id) ?? null))(botId);
  } catch {
    bot = null;
  }
  if (!bot) return refuse('invalid_argument', `no bot ${botId}`);
  if (!anyEngine && !isOwnHermesEngine(bot.engine)) return refuse('not_authorized', 'the owner\'s routines are for a bot on My Hermes');
  return { ok: true, bot };
}

export function registerRoutineHandlers(router: Pick<FactoryRouter, 'register'>, deps: RoutineHandlerDeps): void {
  router.register(ROUTINE_RPC.set, async (raw, ctx?: RpcContext) => {
    if (!ctx?.bot) return refuse('not_authorized', 'a bot sets its own routines');
    const store = deps.store();
    if (!store) return NOT_STARTED;
    const bot = ctx.bot;
    if (!(deps.ownerWords ?? turnOnOwnerWords)(bot.botId)) {
      return refuse('not_authorized', 'a routine is set in a turn on the owner\'s words: ask the owner, then set it when they answer');
    }
    // The owner's answer to a guest-sourced question is guest-sourced too:
    // a routine runs later as clean work, so none is saved from it.
    if ((deps.guestWake ?? guestOfRunningWake)(bot.botId) !== false) return refuse('not_authorized', GUEST_TURN_STARTS_NO_WORKERS);
    const p = obj(raw) as Partial<RoutineSetParams>;
    // A routine runs later as clean work: none is saved from a conversation
    // that took in outside text or may hold something from a signed-in app,
    // whatever the owner answered in it, but the owner's own message there may
    // have it proposed on their card.
    // One put together by the bot, or by who wrote a mail the owner pasted, could
    // carry out what the bot knows, at each look.
    const address = newAddress(bot.botId, store, p, (deps.ownerSaid ?? runningOwnerWords)(bot.botId));
    if (savesHeldBy(bot.botId, deps.conversationTainted ?? conversationTainted)) return proposeRoutine(bot, store, p, deps, address);
    // Its text goes to the apps' search each time, and may hold what the bot
    // read in the owner's folders: they see it whole first.
    if (readsApps(store, p) && (deps.readFolder ?? ((id: string) => conversationNoted(id, 'connectedRead')))(bot.botId)) return proposeRoutine(bot, store, p, deps);
    const before = (deps.askedBefore ?? sameRequestBefore)(bot.botId, 'routine');
    if (before) return refuse('not_authorized', `routine_set: ${before}`);
    // Its runs post there for good: that this turn runs there is not enough.
    const named = botThreadRefusal({ ...resolveRoomPorts(), currentWakeThread: undefined }, bot, parseThreadId(p.threadId) ?? undefined);
    if (named) return refuse('not_authorized', `threadId: ${named}`);
    const key = p.clientRoutineId ?? deps.defaultKey?.(bot.botId);
    // Its runs are given these words again (savedFrom.ts); of a changed one,
    // the words it had may be in them.
    const had = typeof p.routineId === 'string' ? store.get(p.routineId) : null;
    // The title as the store keeps it.
    const { part, word } = obj(p.schedule);
    for (const text of [oneLine(p.title, ROUTINE_LIMITS.TITLE_MAX), p.prompt, ...[part, word].map((w) => oneLine(w, ROUTINE_LIMITS.PAGE_WORDS_MAX)).filter(Boolean)]) {
      if (typeof text === 'string' && !(deps.savingFrom ?? savingFromConversation)(bot.botId, text, had?.botId === bot.botId ? routineTexts(had) : [])) {
        return refuse('not_started', 'wmux could not save where these words come from, so the routine was not saved; try again');
      }
    }
    if (address) return proposeRoutine(bot, store, p, deps, address, true);
    return answerBot(store, store.set({ botId: bot.botId, workspaceId: bot.workspaceId }, { ...(p as RoutineSetParams), ...(key ? { clientRoutineId: key } : {}) },
      (f, had) => routineAddresses(bot.botId, `${f.title}\n${f.prompt}`, (deps.ownerSaid ?? runningOwnerWords)(bot.botId), had, f.schedule.kind === 'page')));
  });

  router.register(ROUTINE_RPC.list, async (raw, ctx?: RpcContext) => {
    const store = deps.store();
    if (ctx?.bot) {
      if (!store) return NOT_STARTED;
      const routines = store.list(ctx.bot.botId);
      const from = getSavedFrom().of(ctx.bot.botId, routines.flatMap(routineTexts));
      if (from) noteFoldersShown(ctx.bot.botId, from);
      try {
        await saveConversationNotes(ctx.bot.botId);
      } catch {
        return refuse('not_started', 'wmux could not save that this conversation reads your routines; try again');
      }
      return { ok: true, routines: routines.map(forBot) };
    }
    if (ctx?.operator !== true) return refuse('not_authorized', 'this call needs a bot identity or the operator');
    if (!store) return NOT_STARTED;
    const botId = obj(raw).botId;
    if (botId !== undefined && typeof botId !== 'string') return refuse('invalid_argument', 'botId must be a bot id');
    return { ok: true, routines: store.list(botId).map((r) => forOwner(r)), newer: store.newer(botId), unread: store.unread() };
  });

  router.register(ROUTINE_RPC.ownerSet, async (raw, ctx?: RpcContext) => {
    const p = obj(raw);
    // New files start one for any bot that has the folder connected, and a page
    // for any that may use the web (RoutineStore fields).
    const who = ownerRoutineBot(p, ctx, deps, ['files', 'page'].includes(String(obj(p.schedule).kind)));
    if (!who.ok) return who;
    const store = deps.store();
    if (!store) return NOT_STARTED;
    return store.ownerSet({ botId: who.bot.id, workspaceId: who.bot.workspaceId }, p as unknown as RoutineOwnerSetParams);
  });

  router.register(ROUTINE_RPC.ownerPause, async (raw, ctx?: RpcContext) => {
    const p = obj(raw);
    const who = ownerRoutineBot(p, ctx, deps, true);
    if (!who.ok) return who;
    const store = deps.store();
    if (!store) return NOT_STARTED;
    // The owner's pause reaches only the named bot's routine.
    const r = typeof p.routineId === 'string' ? store.get(p.routineId) : null;
    if (typeof p.routineId === 'string' && r?.botId !== who.bot.id) {
      return { ok: false, code: 'not_found', message: `no routine ${p.routineId} for this bot` };
    }
    return store.pause({ kind: 'owner' }, p.routineId, p.paused);
  });

  router.register(ROUTINE_RPC.ownerRemove, async (raw, ctx?: RpcContext) => {
    const p = obj(raw);
    const who = ownerRoutineBot(p, ctx, deps, true);
    if (!who.ok) return who;
    const store = deps.store();
    if (!store) return NOT_STARTED;
    return store.remove(who.bot.id, p.routineId);
  });

  router.register(ROUTINE_RPC.ownerRun, async (raw, ctx?: RpcContext) => {
    const p = obj(raw);
    const who = ownerRoutineBot(p, ctx, deps, true);
    if (!who.ok) return who;
    const store = deps.store();
    if (!store) return NOT_STARTED;
    // My Hermes runs only what the owner wrote (myHermesTurn.ts).
    const opts = { ownerOnly: isOwnHermesEngine(who.bot.engine) };
    // Run again from a "Couldn't start" card: that card is resolved once it runs.
    if (p.cardId !== undefined) return store.runAgainFromCard(who.bot.id, p.routineId, { workspaceId: p.workspaceId, cardId: p.cardId }, opts);
    return store.runNow(who.bot.id, p.routineId, opts);
  });

  router.register(ROUTINE_RPC.ownerDropApp, async (raw, ctx?: RpcContext) => {
    const p = obj(raw);
    const who = ownerRoutineBot(p, ctx, deps, true);
    if (!who.ok) return who;
    const store = deps.store();
    return store ? store.dropApp(who.bot.id, p.routineId, p.app) : NOT_STARTED;
  });

  router.register(ROUTINE_RPC.pause, async (raw, ctx?: RpcContext) => {
    if (!ctx?.bot) return refuse('not_authorized', 'a bot pauses its own routines');
    const store = deps.store();
    if (!store) return NOT_STARTED;
    const p = obj(raw);
    // Pausing is always allowed; a resumed routine wakes the bot later as clean work.
    if (p.paused !== true && (deps.guestWake ?? guestOfRunningWake)(ctx.bot.botId) !== false) return refuse('not_authorized', GUEST_TURN_STARTS_NO_WORKERS);
    return answerBot(store, store.pause({ kind: 'bot', botId: ctx.bot.botId, workspaceId: ctx.bot.workspaceId }, p.routineId, p.paused));
  });

  router.register(BOT_RPC.stopMyWork, async (_raw, ctx?: RpcContext) => {
    if (!ctx?.bot) return refuse('not_authorized', 'a bot stops only its own work');
    const botId = ctx.bot.botId;
    if (deps.stop) return deps.stop(botId);
    // No task ledger yet: nothing runs but the routines.
    const store = deps.store();
    if (!store) return NOT_STARTED;
    return { ok: true, workersStopped: 0, gatesCancelled: 0, routinesPaused: store.pauseFor(botId, 'stop') };
  });
}

/** A routine as its owner sees it: with what the bot found nothing in, for the
 *  routine's page. */
export function forOwner(r: BotRoutine, lines: (r: BotRoutine) => { at: number; line: string }[] = (x) => nothingLines(getRoomWriter(), x)): BotRoutine {
  if (!r.page) return r;
  try {
    const nothing = lines(r);
    return nothing.length > 0 ? { ...r, page: { ...r.page, nothing } } : r;
  } catch {
    return r; // The rooms cannot be read now: the page says the rest.
  }
}

/** A routine as its bot sees it: not how the last run ended, since "nothing to
 *  report" or a report says something of the owner's apps (a mail came). */
function forBot(r: BotRoutine): BotRoutine {
  const { lastRun: _lastRun, page, ...rest } = r;
  // What the page says is somebody else's words.
  const { part: _part, ...stands } = page ?? { next: 0 };
  return { ...rest, ...(page ? { page: stands } : {}) };
}
/** With where its reports come, when that is the 1:1, whatever thread is saved:
 *  the bot may have been asked elsewhere, or named another thread. */
const answerBot = (store: RoutineStore, r: RoutineResult): RoutineResult & { note?: string } => (r.ok ? { ...r, routine: forBot(r.routine), ...(store.threadOf(r.routine) === dmThreadId(r.routine.botId) ? { note: REPORTS_IN_DM } : {}) } : r);

/** Who wrote the address of a page that is to be watched, when it was not the
 *  owner in their own words, exactly so, here or earlier in the conversation,
 *  nor one they approved before. Else null. */
function newAddress(botId: string, store: RoutineStore, p: Partial<RoutineSetParams>, said: string): 'bot' | 'pasted' | null {
  const url = watchedUrl(p.schedule);
  if (url === null) return null;
  const had = typeof p.routineId === 'string' ? store.get(p.routineId) : null;
  if (had?.botId === botId && watchedUrl(had.schedule) === url) return null;
  const who = whoWrote(botId, url, said);
  return who === 'own' ? null : who;
}
function watchedUrl(s: unknown): string | null {
  const { kind, url } = obj(s);
  return kind === 'page' ? webAddress(url) : null;
}

/** Whether the routine reads apps, before or after this change. */
function readsApps(store: RoutineStore, p: Partial<RoutineSetParams>): boolean {
  const had = typeof p.routineId === 'string' ? store.get(p.routineId)?.apps : undefined;
  return !!had?.length || (Array.isArray(p.apps) && p.apps.length > 0);
}

/** routine.set from a conversation that saves nothing by itself: a new
 *  routine the owner's own card asked for goes to their approval card;
 *  anything else is refused as before. `address`: nothing but the address of
 *  its page is in the way. Fails closed. */
function proposeRoutine(bot: BotBinding, store: RoutineStore, p: Partial<RoutineSetParams>, deps: RoutineHandlerDeps, address: 'bot' | 'pasted' | null = null, only = false): unknown {
  const refused = refuse('not_authorized', only ? ROUTINE_ADDRESS_REFUSED : TAINTED_CONVERSATION_SAVES_NOTHING);
  // Refused by what the conversation holds (freshRun.ts).
  const heldBack = <R>(answer: R, by: 'tainted' | 'signedIn' | 'maybeSignedIn' = savesHeldBy(bot.botId, deps.conversationTainted ?? conversationTainted) ?? 'tainted'): R => {
    if (!only) noteMarkRefusal(bot.botId, by);
    return answer;
  };
  try {
    // Before any card: a turn started from outside text, and a conversation
    // holding what a signed-in task read (a prompt could carry it out), or
    // none at all, save nothing.
    if ((deps.wakeTainted ?? runningWakeTainted)(bot.botId) !== false) return refused;
    if ((deps.conversationSignedIn ?? conversationSignedIn)(bot.botId) !== false) return heldBack(refused, 'signedIn');
    const proof = (deps.ownerCard ?? runningOwnerCardProof)(bot.botId);
    if (!proof) return heldBack(refused);
    // Rewriting a routine the owner already trusts is not proposed.
    if (p.routineId !== undefined) return heldBack(only ? refused : refuse('not_authorized', ROUTINE_CHANGE_REFUSED));
    // Left out, it runs where the owner asked, written into the routine so
    // the card and what is saved name the same thread. One that reads apps
    // reports in the 1:1 whatever is named (RoutineStore fields).
    const thread = readsApps(store, p) || watchedUrl(p.schedule) !== null ? dmThreadId(bot.botId) : p.threadId === undefined ? proof.threadId : parseThreadId(p.threadId);
    if (thread !== null && thread !== dmThreadId(bot.botId) && thread !== proof.threadId) return heldBack(refuse('not_authorized', ROUTINE_THREAD_REFUSED));
    const checked = store.check(bot, { ...p, threadId: thread ?? p.threadId } as RoutineSetParams);
    if (!checked.ok) return checked;
    const service = (deps.approvals ?? getApprovalService)();
    if (!service) return refuse('not_started', 'approvals are not running yet, so this routine cannot be put to the owner; ask again later');
    // The words around an address the owner may have pasted say what it is for.
    const near = address === 'pasted' ? excerptAround(withoutHiddenText((deps.ownerSaid ?? runningOwnerWords)(bot.botId)), watchedUrl(p.schedule) ?? '') : null;
    const around = near && ownerAskedTextProblem(near, true) === null ? near : null;
    const asked = service.proposeOwnerAsked(bot, { action: 'routine', routine: checked.fields, ...(address ? { address } : {}) }, around ? { ...proof, excerpt: around } : proof);
    if (!asked.ok) return { ok: false, code: asked.code === 'invalid' ? 'invalid_argument' : asked.code === 'too_many' || asked.code === 'not_started' ? asked.code : 'not_authorized', message: asked.message };
    return { ok: true, pending: true, approvalId: asked.request.requestId, message: `${address ? ROUTINE_ADDRESS_PENDING : ROUTINE_PENDING}${store.threadOf({ ...checked.fields, botId: bot.botId, workspaceId: bot.workspaceId }) === dmThreadId(bot.botId) ?` ${REPORTS_IN_DM}` : ''}` };
  } catch {
    return refused;
  }
}

/** What a `routine` request's Approve does: the routine on the card, saved
 *  through routine.set's checks as of now, keyed by the request so it is
 *  saved once. */
export function routineApprovalHost(store: () => RoutineStore | null, cards: () => Pick<RoomWriter, 'get'> | null = getRoomWriter): ApprovalRoutineHost {
  return {
    approve(r) {
      const s = store();
      if (!s) return 'routines are not running';
      if (!r.routine) return 'the request names no routine';
      const res = s.set({ botId: r.botId, workspaceId: r.workspaceId }, { ...r.routine, clientRoutineId: `approval:${r.requestId}` }, (f) => {
        // The sites the owner named in the message it was asked in, and each
        // address the approved card shows, that address only.
        const card = r.ownerCardId ? cards()?.get(r.workspaceId, r.ownerCardId) : null;
        const said = ownerAddresses(card ? cardWords(card) : '');
        return routineWeb({ hosts: said.hosts, urls: [...new Set([...said.urls, ...ownerAddresses(`${f.title}\n${f.prompt}`).urls])], ...(f.schedule.kind === 'page' ? { own: ownAddresses(card ? cardWords(card) : '') } : {}) });
      });
      return res.ok ? null : res.message;
    },
  };
}

/** The approval store's `routine` host, once the module started. */
export function getRoutineApprovalHost(): ApprovalRoutineHost | null {
  return getRoutineStore() ? routineApprovalHost(getRoutineStore) : null;
}

/** The interval floor: ROUTINE_LIMITS.MIN_INTERVAL_MS, or, on an isolated
 *  instance (WMUX_DATA_SUFFIX set) started with WMUX_TEST_ROUTINE_MIN_MS, that
 *  shorter floor, so a live check can watch a routine fire. */
export function routineMinIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const test = env.WMUX_DATA_SUFFIX ? Number(env.WMUX_TEST_ROUTINE_MIN_MS) : NaN;
  return Number.isSafeInteger(test) && test >= 1_000 && test < ROUTINE_LIMITS.MIN_INTERVAL_MS ? test : ROUTINE_LIMITS.MIN_INTERVAL_MS;
}

/** What the bot runtime's lifecycle means for a bot's routines. */
export function onBotLifecycle(
  store: RoutineStore | null,
  botId: string,
  event: BotLifecycleEvent,
  factoryEnabled: () => boolean = () => getFactorySettings().enabled,
): void {
  if (!store) return;
  switch (event) {
    case 'parked': store.pauseFor(botId, 'park'); break;
    case 'resumed': store.resumeFor(botId, 'park'); break;
    case 'resumed_rest': store.resumeFor(botId, 'park'); store.resumeFor(botId, 'stop'); break;
    case 'disabled': store.pauseFor(botId, 'off'); break;
    // A bot switched back on resumes what its own off switch paused, unless
    // "Run bots" is off too (that one resumes them when it is switched on).
    case 'enabled': if (factoryEnabled()) store.resumeFor(botId, 'off'); break;
    case 'removed': store.removeBot(botId); break;
  }
}

/** The folder of a bot's `files` routine as its profile has it now; null while
 *  the bots are not loaded. */
export function watchedFolder(botId: string, folder: string, bot: (id: string) => BotProfile | null = (id) => getBotStore()?.get(id) ?? null, enabled: (botId: string) => boolean = botCommandsEnabled): WatchedFolder {
  const b = bot(botId);
  if (!b) return null;
  const f = b.engine.kind === 'claude-sdk' ? b.connected?.find((c) => c.path === folder) : undefined;
  if (!f) return { ok: false, why: 'disconnected' };
  if (!enabled(botId)) return { ok: false, why: 'switched_off' };
  return { ok: true, noSearch: f.noSearch === true, readOnly: f.access === 'read' };
}

/** Why new files in `folder` cannot start a routine of this bot, or null. */
export function filesFolderRefusal(botId: string, folder: string, at: (botId: string, folder: string) => WatchedFolder = watchedFolder): string | null {
  const f = at(botId, folder);
  if (f?.ok) return null;
  if (f?.why === 'switched_off') return 'the bot\'s file tools are switched off, so it can do nothing with new files';
  return `${JSON.stringify(folder)} is not a folder connected to this bot; give the whole path of one that is`;
}

/** Whether the bot may be woken for a page: one on Claude with the web on; null
 *  while the bots are not loaded. */
export function mayWatchPages(botId: string, bots: () => { get: (id: string) => BotProfile | null } | null = getBotStore): boolean | null {
  const b = bots()?.get(botId);
  return b ? b.engine.kind === 'claude-sdk' && b.web === true : null;
}

/** Why this page cannot start a routine of the bot, or null. */
export function pageRefusal(botId: string, s: Extract<RoutineSchedule, { kind: 'page' }>, isCut: (url: string) => boolean, allowed: (botId: string) => boolean | null = mayWatchPages): string | null {
  if (allowed(botId) !== true) return 'a page is watched only for a bot on Claude whose owner switched "Search the web" on (its profile, on the Bots page)';
  if (holdsSecret(s.url)) return 'the address holds a stored secret';
  if (s.gone && isCut(s.url)) return 'that page is too long to see whether a word is gone from it: name a part of it instead';
  return null;
}

const watchedRoutines = (of: () => RoutineStore): FileWatchDeps['routines'] => ({
  list: (botId) => of().list(botId),
  fireFiles: (id, dueAt) => of().fireFiles(id, dueAt),
  pauseFiles: (id, why) => of().pauseFiles(id, why),
});

/** Whether the bot posted anything in the run of one of the wakes `dueAts`, or
 *  in what that run started, or said that nothing is for the owner. Main's
 *  other cards say nothing of that. Throws while
 *  the cards are not known: "not posted" would have it told again. */
export function pageToldBy(writer: Pick<RoomWriter, 'ownerCards'> | null, r: BotRoutine | null, dueAts: readonly number[]): boolean {
  if (!r) return false;
  if (!writer) throw new Error('the rooms are not up');
  const { cards, whole } = writer.ownerCards(r.workspaceId, (c) => (c.actor.kind === 'bot' || isNothingNotice(c)) && c.routineRun?.routineId === r.id && c.routineRun.dueAt !== undefined && dueAts.includes(c.routineRun.dueAt));
  if (cards.length === 0 && !whole) throw new Error('the room\'s cards cannot be read');
  return cards.length > 0;
}

/** Why a bot's routine may not go on in this thread (RoutineStore closedThread).
 *  General goes by who reads it (readsGroupChat): closed as a live group chat the
 *  bot is not in, and while the list of them cannot be read; else never. */
export function closedThread(ports: Partial<FactoryRoomPorts>, groups: Pick<GroupStore, 'byThread' | 'closedWhy'> | null, bot: { id: string; workspaceId: string }, threadId: ThreadId, writer: RoomWriter | null = getRoomWriter()): keyof typeof ROUTINE_MOVED | null {
  if (threadId === GENERAL_THREAD) return !groups || readsGroupChat(ports, bot.workspaceId, threadId, bot.id) ? null : groups.byThread(bot.workspaceId, threadId) ? 'left' : 'unreadable';
  if (botThreadRefusal({ ...ports, currentWakeThread: undefined }, { workspaceId: bot.workspaceId, botId: bot.id }, threadId, writer) === null) return null;
  if (!groupThreadGroup(threadId)) return 'other';
  return groups ? groups.closedWhy(bot.workspaceId, threadId) ?? 'other' : 'unreadable';
}

export function createRoutineModule(deps: Pick<FactoryHostDeps, 'wmuxDir' | 'getMainWindow'>): { start(): void; dispose(): void } {
  let off: (() => void) | null = null;
  return {
    start() {
      if (getRoutineStore()) return;
      const files: FileWatch = new FileWatch({
        dir: path.join(path.dirname(routinesPath(deps.wmuxDir())), 'file-watch'),
        routines: watchedRoutines(() => store),
        wakes: getWakeQueue,
        folder: watchedFolder,
        changes: getFolderChanges,
        counted: (botId) => store.filesCounted(botId),
      });
      const page: PageWatch = new PageWatch({
        dir: path.join(path.dirname(routinesPath(deps.wmuxDir())), 'page-watch'),
        routines: () => store.pages(),
        unparsed: () => store.newerIds(),
        allowed: mayWatchPages,
        pause: (id) => store.pausePage(id),
        mayRun: (id) => store.mayRun(id),
        fire: (id, dueAt) => store.firePage(id, dueAt),
        wakes: getWakeQueue,
        posted: (id, dueAts) => pageToldBy(getRoomWriter(), store.get(id), dueAts),
        tell: (id, what) => {
          const r = store.get(id);
          if (r) tellOfPage(getRoomWriter(), r, getBotDirectory()?.get(r.botId)?.name ?? r.botId, what);
        },
        online: () => net.isOnline(),
        secret: holdsSecret,
        counted: (botId) => store.filesCounted(botId),
        ready: () => getRoomWriter() !== null && getBotStore() !== null,
      });
      const store: RoutineStore = new RoutineStore({
        file: routinesPath(deps.wmuxDir()),
        watch: { changed: () => files.changed(), counts: (id) => files.counts(id), startMissed: (id) => files.startMissed(id) },
        filesFolder: filesFolderRefusal,
        page,
        pageRefusal: (botId, s) => pageRefusal(botId, s, (url) => page.isCut(url)),
        minIntervalMs: routineMinIntervalMs(),
        bots: getBotDirectory,
        wakes: getWakeQueue,
        factLog: getFactLog,
        rooms: getRoomWriter,
        replyTo: (botId, workspaceId, threadId) => {
          const writer = getRoomWriter();
          return writer ? wakeReplyTo(writer, runningWake(resolveRoomPorts(), botId), workspaceId, threadId) : undefined;
        },
        closedThread: (bot, threadId) => closedThread(resolveRoomPorts(), getGroupStore(), bot, threadId),
        foldersOf: (r) => getSavedFrom().of(r.botId, routineTexts(r)),
        factoryEnabled: () => getFactorySettings().enabled,
        apps: getAppRoutines,
        appsProblem: (botId, apps) => { const a = getAppRoutines(); return a ? a.problem(botId, apps) : 'apps are not running yet'; },
        emit: (payload: BotEventPayload) => {
          const win = deps.getMainWindow();
          if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, payload);
        },
      });
      try {
        store.load();
      } catch (err) {
        console.warn(`[factory] routines: ${path.basename(routinesPath(deps.wmuxDir()))} not loaded; routines stay off: ${String(err)}`);
        return;
      }
      setRoutineStore(store);
      setFileWatch(files);
      setPageWatch(page);
      setBotRuntimePorts({
        resolveRoutine: (routineId) => {
          const r = getRoutineStore()?.get(routineId);
          return r
            ? {
                routineId: r.id,
                title: r.title,
                ...(r.state === 'paused' ? { paused: true as const } : {}),
                ...(r.schedule.kind === 'monthly' ? { monthly: true as const } : {}),
                prompt: r.prompt,
                schedule: scheduleLabel(r.schedule),
                botId: r.botId,
                workspaceId: r.workspaceId,
                ...(r.author ? { author: r.author } : {}),
                ...(r.threadId ? { threadId: r.threadId } : {}),
                // Its runs may open the page itself, whoever gave the address.
                ...(r.schedule.kind === 'page' ? { web: { hosts: r.web?.hosts ?? [], urls: [...new Set([...(r.web?.urls ?? []), r.schedule.url])], own: r.web?.own ?? [] } } : r.web ? { web: r.web } : {}),
              }
            : null;
        },
        routineFiles: (routineId, dueAt) => files.forWake(routineId, dueAt),
        routineFilesCut: (routineId, dueAt) => files.cut(routineId, dueAt),
        routinePage: (routineId, dueAt) => page.forWake(routineId, dueAt),
        routinePageUnread: (routineId, dueAt) => page.unread(routineId, dueAt),
        routinePageCut: (routineId, dueAt) => page.cut(routineId, dueAt),
        onBotLifecycle: (botId, event) => onBotLifecycle(getRoutineStore(), botId, event),
        pauseRefusedRoutine: (botId, routineId) => getRoutineStore()?.pauseRefused(botId, routineId) ?? false,
      });
      // This module may start before the bots module loads the settings, and
      // is disposed after it lets them go: no settings is not "bots off", and
      // the timer runs only while they are there, so a slot that comes due
      // without them is caught up later instead of skipped for want of a bot.
      let started = false;
      let firstResume: ReturnType<typeof setTimeout> | null = null;
      const syncSwitch = () => {
        if (firstResume) clearTimeout(firstResume);
        firstResume = null;
        if (!getFactorySettingsStore()) {
          if (started) {
            store.dispose();
            files.dispose();
            page.dispose();
          }
          started = false;
          return;
        }
        const starting = !started;
        started = true;
        if (starting) {
          store.start();
          files.start();
          page.start();
        }
        if (!getFactorySettings().enabled) store.pauseFor(undefined, 'off');
        // At the start the rooms are not up yet, and a one-time routine whose
        // time passed says so in its bot's room: resume at the first tick.
        else if (starting) firstResume = setTimeout(() => { store.resumeFor(undefined, 'off'); }, TICK_MIN_MS);
        else store.resumeFor(undefined, 'off');
      };
      syncSwitch();
      const offSwitch = onFactorySettingsChanged(syncSwitch);
      // A routine wake the queue dropped by its own rule gets its card.
      const offDropped = onWakeDropped((item) => getRoutineStore()?.couldNotStart(item));
      const offClosed = onFolderClosed(() => files.changed());
      const sleep = (): void => files.sleep(true);
      const wake = (): void => {
        files.sleep(false);
        page.changed();
      };
      powerMonitor.on('suspend', sleep);
      powerMonitor.on('resume', wake);
      off = () => {
        offSwitch();
        offDropped();
        offClosed();
        powerMonitor.off('suspend', sleep);
        powerMonitor.off('resume', wake);
        files.dispose();
        setFileWatch(null);
        page.dispose();
        setPageWatch(null);
        if (firstResume) clearTimeout(firstResume);
      };
    },
    dispose() {
      off?.();
      off = null;
      getRoutineStore()?.dispose();
      setRoutineStore(null);
    },
  };
}

registerFactoryRpcModule('routines', (router, deps) => {
  registerRoutineHandlers(router, {
    store: getRoutineStore,
    defaultKey: (botId) => wakeOrdinals.next(runningWake(resolveRoomPorts() ?? {}, botId), 'routine'),
    stop: async (botId) => {
      const ports = getFactoryStopPorts();
      if (!ports) {
        const store = getRoutineStore();
        return { ok: true, workersStopped: 0, gatesCancelled: 0, routinesPaused: store ? store.pauseFor(botId, 'stop') : 0 };
      }
      const r = await stopFactoryWork(ports, { botId, keepTurn: true });
      return { ok: r.ok, workersStopped: r.workersStopped, gatesCancelled: r.gatesCancelled, ...(r.routinesPaused !== undefined ? { routinesPaused: r.routinesPaused } : {}), ...(r.code ? { code: r.code, message: r.message } : {}) };
    },
  });
  return createRoutineModule(deps);
});
