// memory.update — a bot's own notes, the owner's profile and their people
// (shared/botMemory.ts BOT_MEMORY_RPC), and the owner's view of them
// (BOT_MEMORY_IPC), registered as the `memory` factory module
// (main/factory/factoryHost.ts).
//
// Who may call what (the handler is the gate):
//   memory.update  a bot, for its own notes only (the binding names it),
//                  in a wake known clean: never one an external guest's
//                  message started or derived from (RpcRouter refuses
//                  those first), nor one started from outside text (a PR,
//                  an issue, CI, a tainted handoff). The conversation counts
//                  too (factory/conversationMarks.ts): the runtime resumes
//                  one conversation across wakes, so nothing is saved from
//                  one that ran a tainted or guest wake until a fresh one
//                  starts; no live conversation is refused. Its own notes
//                  are written at once. From a conversation that took in
//                  outside text (but none holding a signed-in task's data),
//                  a change the owner's own message asked for (their stored
//                  card, factory/ownerAsked.ts) becomes an approval card
//                  showing the owner's message and the change (`bot_memory`
//                  for its notes, `owner_profile` for the profile:
//                  approvals.ts proposeOwnerAsked), and the owner's Approve
//                  applies it, checked again. The owner's profile (`user`)
//                  and their people (`people`), which every bot reads, are
//                  never written by a bot: the change is checked and raised
//                  as an `owner_profile` approval card (factory/approvals.ts
//                  proposeOwnerProfile), only in a wake on the owner's words
//                  (their message, their button, or their answer to the
//                  bot's question), and the owner's Approve applies it,
//                  checked again (getOwnerProfileApprovalHost).
//                  The read-only `removed` action (the bot's removed notes,
//                  factory/botMemoryRemoved.ts) writes nothing: any wake of
//                  the bot reads its own, but a guest's.
//   IPC read / save / remove / clear / history / historyUndo   the main window
//                  only: the notes history and its Undo are the owner's
//                  (factory/botMemoryHistory.ts); a bot has no undo.
// A removed bot's notes are deleted with it (BotRuntime onBotRemoved).
// Anyone else is refused. Before the module started every method answers
// `not_started`.

import { UNKNOWN_FOLDER } from '../../../shared/room';
import os from 'node:os';
import { ipcMain, type BrowserWindow } from 'electron';
import { BOT_EVENT, type BotBinding, type BotEventPayload } from '../../../shared/bot';
import { TidyRunner, sdkTidyAsk } from '../../factory/botMemoryTidyRun';
import { DigestRunner, DIGEST_SYSTEM_PROMPT } from '../../factory/botMemoryDigestRun';
import { DigestCard, messageStart } from '../../factory/botMemoryDigestCard';
import { getBotWorkItemStore } from '../../factory/botWorkItems';
import { isGuestWorkspace } from '../../factory/guestWorkspaces';
import { MEMORY_DIGEST_IPC, MEMORY_DIGEST_LIMITS, type DigestAnswerRequest, type DigestAnswerResult, type DigestReadResult } from '../../../shared/botMemoryDigest';
import { getBotDirectory } from '../../factory/botStore';
import { resolveBotClaudeAuth } from '../../factory/claudeApiKey';
import { currentWakeItem, getWakeQueue } from '../../factory/wakeQueue';
import { getRoomWriter } from '../../factory/roomWriter';
import { loadSdkQueryFn } from '../../deck/ClaudeSdkAdapter';
import { resolveClaudeExecutable } from '../../claude/resolveClaudeExecutable';
import { resolveBackgroundLaunch } from '../../account/backgroundLaunchAccount';
import { dmThreadId, type CardKind } from '../../../shared/room';
import { MEMORY_TIDY_IPC } from '../../../shared/botMemoryTidy';
import { SAVED_FROM_IPC, SAVED_FROM_TEXTS_MAX } from '../../../shared/botSavedFrom';
import { homeShortPath } from '../../factory/botCreate';
import { botClaudeAuthMode, memoryDigestOn } from '../../../shared/factorySettings';
import { getFactorySettings } from '../../factory/factorySettings';
import { forgetApprovedEntry, forgetTidyStateOf, forgetTidyStateOfRemovedBots, getTidyRunner, markNotesSeen, readTidyStatus, recordApprovedEntry, setTidyEnabled } from '../../factory/botMemoryTidy';
import { BOT_MEMORY_IPC, BOT_MEMORY_RPC, MEMORY_READ_REMOVED, MEMORY_TARGETS, REMOVED_NOTES_LIMITS, memoryLimit, type MemoryChange, type MemorySaveResult, type MemoryTarget, type MemoryUpdateResult } from '../../../shared/botMemory';
import type { RpcContext } from '../../../shared/rpc';
import type { WakeReason } from '../../../shared/wake';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryModuleHandle, type FactoryRouter } from '../../factory/factoryHost';
import { notesShown, saveOwnerEntry, storedNotes, applyMemoryChange, clearMemory, entriesUsage, forgetMemoryOfRemovedBots, loadable, planMemoryChange, readMemoryView, readTidyInput, readHistoryView, removeMemoryEntry, removeTidyRow, undoHistoryRow, undoTidyRun, updateMemory } from '../../factory/botMemory';
import { expireHistory } from '../../factory/botMemoryHistory';
import { getApprovalService, ownerAskedTextProblem, type ApprovalOwnerProfileHost, type OwnerAsk } from '../../factory/approvals';
import { runningOwnerCardProof, type OwnerCardProof } from '../../factory/ownerAsked';
import { guestOfRunningWake, runningWakeTainted, type GuestProvenance } from '../../factory/wakeTaint';
import { getBotRuntime, onBotRemoved } from '../../factory/BotRuntime';
import { expireRemovedNotes, readRemovedNotes, removedTexts } from '../../factory/botMemoryRemoved';
import { noteFoldersShown, saveConversationNotes, conversationMarks, conversationSignedIn, noteMarkRefusal, savesHeldBy, type ConversationMarks } from '../../factory/conversationMarks';
import { getSavedFrom, savingFromConversation, setKeptTexts } from '../../factory/savedFrom';
import { savedElsewhere, savedTextsOf } from '../../factory/rememberedTexts';
import { sameRequestBefore } from '../../factory/earlierRuns';
import { summarizeHandoff } from '../../factory/handoffRouter';
import { isMainWindowSender } from '../../ipc/mainWindowSender';

type Refusal = Extract<MemoryUpdateResult, { ok: false }>;

function refuse(code: Refusal['code'], message: string): Refusal {
  return { ok: false, code, message };
}

function obj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function isTarget(v: unknown): v is MemoryTarget {
  return (MEMORY_TARGETS as readonly unknown[]).includes(v);
}

export const MEMORY_GUEST_REFUSAL = 'this turn comes from an external guest\'s message (or wmux cannot tell where it came from), and such a turn saves no memory; tell the owner what you would remember';
export const MEMORY_TAINT_REFUSAL = 'this turn started from outside text (a pull request, an issue, CI, or work that read them), or wmux cannot tell where it started, and such a turn saves no memory; save it in a turn the owner starts';
export const MEMORY_CONVERSATION_REFUSAL = 'this conversation has run a turn started from outside text or by a guest, or may hold something from a signed-in app (or wmux cannot tell), and such a conversation saves no memory until a fresh one starts; tell the owner what you would remember, or ask the owner to write it as a message here: then it goes on a card';
export const MEMORY_USER_REFUSAL = 'a change to the owner\'s profile or people is proposed in a turn on the owner\'s words (their message, their button, or their answer to your question); propose it then, or keep it in your own notes (target memory)';
export const BOT_MEMORY_PENDING = 'Waiting for the owner: this conversation has read outside text or may hold something from a signed-in app, so the change is on an approval card that shows it, and only their Approve writes it to your notes. The entries below are your notes as they stand now.';
export const OWNER_PROFILE_PENDING = 'Waiting for the owner: their approval card shows this change, and their Approve applies it (every bot\'s next session starts with it). The entries below are that store as it stands now.';

/** The reason of the wake `botId` is running now, when the queue and the
 *  runtime agree on which wake that is; null otherwise. Never throws. */
export function runningWakeReason(botId: string): WakeReason | null {
  try {
    const item = currentWakeItem(botId);
    const turn = getBotRuntime()?.currentTurn(botId);
    return item && turn && turn.wakeId === item.id ? item.reason : null;
  } catch {
    return null;
  }
}

/** Whether handoff `handoffId` is the owner's answer to the bot's question
 *  with words of their own (an answer handoff is only ever the owner's; one
 *  closed without an answer carries none). Never throws. */
export function ownerAnswered(handoffId: string): boolean {
  try {
    const h = summarizeHandoff(handoffId);
    return h?.ownerWords === true && h.dismissed !== true;
  } catch {
    return false;
  }
}

export interface MemoryHandlerDeps {
  /** The wmux data dir, or null before the module started. */
  wmuxDir: () => string | null;
  emit: (payload: BotEventPayload) => void;
  /** The guest provenance of the bot's running wake. Default: wakeTaint.ts. */
  guestWake?: (botId: string) => GuestProvenance;
  /** Whether the bot's running wake is tainted (true when unknown). Default: wakeTaint.ts. */
  tainted?: (botId: string) => boolean;
  /** The bot's running wake's reason, or null. Default: runningWakeReason. */
  wakeReason?: (botId: string) => WakeReason | null;
  /** Whether a handoff is the owner's answer with words. Default: ownerAnswered. */
  ownerAnswer?: (handoffId: string) => boolean;
  /** The bot's live conversation's marks, or null. Default: conversationMarks.ts. */
  conversation?: (botId: string) => ConversationMarks | null;
  /** Raise the owner's approval card for a profile change. Default: the
   *  approval store's proposeOwnerProfile. */
  propose?: (bot: BotBinding, change: MemoryChange) => { ok: true; request: { requestId: string }; duplicate?: true } | { ok: false; code: string; message: string };
  /** Whether the bot's live conversation holds a signed-in task's data
   *  (none: yes). Default: conversationMarks.ts. */
  signedIn?: (botId: string) => boolean;
  /** The owner's card the running wake is on, or null. Default: ownerAsked.ts. */
  ownerCard?: (botId: string) => OwnerCardProof | null;
  /** Raise the owner's card for what they asked in a conversation that took
   *  in outside text. Default: the approval store's proposeOwnerAsked. */
  proposeAsked?: (bot: BotBinding, ask: OwnerAsk, proof: OwnerCardProof) => { ok: true; request: { requestId: string }; duplicate?: true } | { ok: false; code: string; message: string };
}

function proposeAskedToOwner(bot: BotBinding, ask: OwnerAsk, proof: OwnerCardProof): ReturnType<NonNullable<MemoryHandlerDeps['proposeAsked']>> {
  const service = getApprovalService();
  return service ? service.proposeOwnerAsked(bot, ask, proof) : { ok: false, code: 'not_started', message: 'approvals are not running yet' };
}

function proposeToOwner(bot: BotBinding, change: MemoryChange): ReturnType<NonNullable<MemoryHandlerDeps['propose']>> {
  const service = getApprovalService();
  return service ? service.proposeOwnerProfile(bot, change) : { ok: false, code: 'not_started', message: 'approvals are not running yet' };
}

function refuseConversation(botId: string, by: 'tainted' | 'maybeSignedIn'): Refusal {
  noteMarkRefusal(botId, by);
  return refuse('not_authorized', MEMORY_CONVERSATION_REFUSAL);
}

/** Why the bot's running wake may not write `target`, or how it may: at
 *  once (`card` null), or on the owner's card the wake runs on, for a
 *  conversation that saves nothing by itself (savesHeldBy). Fails closed: anything the gate
 *  cannot tell refuses. */
export function memoryWriteGate(botId: string, target: MemoryTarget, deps: Pick<MemoryHandlerDeps, 'guestWake' | 'tainted' | 'wakeReason' | 'ownerAnswer' | 'conversation' | 'signedIn' | 'ownerCard'>): Refusal | { card: OwnerCardProof | null; ownerWords?: boolean } {
  try {
    if ((deps.guestWake ?? guestOfRunningWake)(botId) !== false) return refuse('not_authorized', MEMORY_GUEST_REFUSAL);
    if ((deps.tainted ?? runningWakeTainted)(botId) !== false) return refuse('not_authorized', MEMORY_TAINT_REFUSAL);
    const marks = (deps.conversation ?? conversationMarks)(botId);
    if (!marks) return refuse('not_authorized', MEMORY_CONVERSATION_REFUSAL);
    const held = savesHeldBy(botId, () => marks.tainted);
    if (held) {
      // Only the owner's own message, and never from a conversation holding
      // what a signed-in task read (a note could carry it out).
      if ((deps.signedIn ?? conversationSignedIn)(botId) !== false) return refuseConversation(botId, held);
      const card = (deps.ownerCard ?? runningOwnerCardProof)(botId);
      return card ? { card } : refuseConversation(botId, held);
    }
    const reason = (deps.wakeReason ?? runningWakeReason)(botId);
    const owners = reason?.kind === 'human' || reason?.kind === 'manual'
      || (reason?.kind === 'handoff' && (deps.ownerAnswer ?? ownerAnswered)(reason.handoffId));
    if (target !== 'memory' && !owners) return refuse('not_authorized', MEMORY_USER_REFUSAL);
    return { card: null, ownerWords: owners };
  } catch {
    return refuse('not_authorized', MEMORY_TAINT_REFUSAL);
  }
}

export function handleMemoryUpdate(raw: unknown, ctx: RpcContext | undefined, deps: MemoryHandlerDeps): MemoryUpdateResult {
  if (!ctx?.bot) return refuse('not_bot', 'a bot updates its own memory');
  const wmuxDir = deps.wmuxDir();
  if (!wmuxDir) return refuse('not_started', 'memory is not running yet');
  const bot = ctx.bot;
  const p = obj(raw);
  if (!isTarget(p.target)) return refuse('invalid', 'target is memory (your notes), user (the owner\'s profile) or people (the people they mention)');
  if (p.action === MEMORY_READ_REMOVED) return readRemoved(wmuxDir, bot.botId, p.target, deps);
  const gate = memoryWriteGate(bot.botId, p.target, deps);
  if ('ok' in gate) return gate;
  if (gate.card) return proposeAsked(wmuxDir, bot, p.target, p, gate.card, deps);
  const askedBefore = sameRequestBefore(bot.botId, p.target === 'memory' ? 'bot_memory' : 'owner_profile', p.target === 'people' ? 'people' : undefined);
  if (askedBefore) return refuse('not_authorized', `memory_update: ${askedBefore}`);
  if (p.target !== 'memory') {
    // Checked now (the scanner, secrets, the limit, the entry match finds),
    // written only by the owner's Approve.
    const plan = planMemoryChange(wmuxDir, p.target, bot.botId, { action: p.action, text: p.text, match: p.match });
    if (!plan.ok) return plan;
    const now = readMemoryView(wmuxDir, p.target, bot.botId);
    if (plan.unchanged) return { ok: true, action: plan.change.action, unchanged: true, message: plan.unchanged, ...now };
    const asked = (deps.propose ?? proposeToOwner)(bot, inStore(p.target, plan.change));
    if (!asked.ok) {
      const code: Refusal['code'] = asked.code === 'invalid' || asked.code === 'write_failed' || asked.code === 'not_started' ? asked.code : 'not_authorized';
      return refuse(code, asked.message);
    }
    return { ok: true, action: plan.change.action, pending: true, approvalId: asked.request.requestId, message: OWNER_PROFILE_PENDING, ...now };
  }
  // On the owner's own words a removal is theirs: purged, never kept, and
  // its card approval goes with it.
  const before = gate.ownerWords === true ? readMemoryView(wmuxDir, 'memory', bot.botId).entries : [];
  const res = updateMemory(wmuxDir, p.target, bot.botId, { action: p.action, text: p.text, match: p.match }, {
    ownerAsked: gate.ownerWords === true,
    record: (text, made) => savingFromConversation(bot.botId, text, made, wmuxDir),
  });
  if (res.ok && !res.unchanged) for (const gone of before.filter((e) => !res.entries.includes(e))) forgetApproval(wmuxDir, bot.botId, gone);
  if (res.ok && !res.unchanged) {
    try {
      deps.emit({ type: 'memory-changed', botId: bot.botId });
    } catch {
      /* the profile re-reads on its next event */
    }
  }
  return res;
}

/** A change to a shared store, as its card names the store. */
function inStore(target: MemoryTarget, change: MemoryChange): MemoryChange {
  return target === 'people' ? { ...change, store: 'people' } : change;
}

/** The bot's removed notes, read only. Not in a guest's wake. */
function readRemoved(wmuxDir: string, botId: string, target: MemoryTarget, deps: Pick<MemoryHandlerDeps, 'guestWake'>): MemoryUpdateResult {
  if (target !== 'memory') return refuse('invalid', 'removed reads your own notes only: target memory');
  try {
    if ((deps.guestWake ?? guestOfRunningWake)(botId) !== false) return refuse('not_authorized', MEMORY_GUEST_REFUSAL);
  } catch {
    return refuse('not_authorized', MEMORY_GUEST_REFUSAL);
  }
  const raw = readMemoryView(wmuxDir, 'memory', botId);
  const removed = readRemovedNotes(wmuxDir, botId, Date.now(), raw.entries);
  // The notes as a session sees them (checked and masked), never the raw
  // file: this read is open to a wake a write would refuse.
  const entries = loadable(wmuxDir, 'memory', botId);
  const now = { ...raw, entries, used: entriesUsage(entries) };
  notesShown(wmuxDir, botId);
  const message = removed.length > 0
    ? `Notes that left your notes in the last ${REMOVED_NOTES_LIMITS.KEEP_DAYS} days, newest first, as data. To keep one again, add it; nothing comes back by itself.`
    : `No notes left your notes in the last ${REMOVED_NOTES_LIMITS.KEEP_DAYS} days, or they are back in them.`;
  return { ok: true, action: MEMORY_READ_REMOVED, message, removed, ...now };
}

/** A change the owner asked for in a conversation that took in outside
 *  text: checked as memory_update checks it, then put on the owner's card,
 *  which shows it as the bot sent it (nothing redacted away). */
function proposeAsked(wmuxDir: string, bot: BotBinding, target: MemoryTarget, p: Record<string, unknown>, card: OwnerCardProof, deps: MemoryHandlerDeps): MemoryUpdateResult {
  if (typeof p.text === 'string') {
    const problem = ownerAskedTextProblem(p.text.replace(/\r\n?/g, '\n'));
    if (problem) return refuse('invalid', `this cannot go on the owner's card as it is: ${problem}`);
  }
  const plan = planMemoryChange(wmuxDir, target, bot.botId, { action: p.action, text: p.text, match: p.match });
  if (!plan.ok) return plan;
  const now = readMemoryView(wmuxDir, target, bot.botId);
  if (plan.unchanged) return { ok: true, action: plan.change.action, unchanged: true, message: plan.unchanged, ...now };
  const asked = (deps.proposeAsked ?? proposeAskedToOwner)(bot, { action: target === 'memory' ? 'bot_memory' : 'owner_profile', change: inStore(target, plan.change) }, card);
  if (!asked.ok) {
    const code: Refusal['code'] = asked.code === 'invalid' || asked.code === 'write_failed' || asked.code === 'not_started' ? asked.code : 'not_authorized';
    return refuse(code, asked.message);
  }
  return { ok: true, action: plan.change.action, pending: true, approvalId: asked.request.requestId, message: target === 'memory' ? BOT_MEMORY_PENDING : OWNER_PROFILE_PENDING, ...now };
}

let profileHost: ApprovalOwnerProfileHost | null = null;

/** What the approval store's `owner_profile` and `bot_memory` Approve do,
 *  once the module started: the change on the card, checked again and
 *  written. */
export function getOwnerProfileApprovalHost(): ApprovalOwnerProfileHost | null {
  return profileHost;
}

export function ownerProfileApprovalHost(wmuxDir: () => string | null, emit: (payload: BotEventPayload) => void): ApprovalOwnerProfileHost {
  return {
    approve(r) {
      const dir = wmuxDir();
      if (!dir) return 'memory is not running';
      const change = r.action === 'bot_memory' ? r.botMemory : r.ownerProfile;
      if (!change) return 'the request names no change';
      const res = applyMemoryChange(dir, r.action === 'bot_memory' ? 'memory' : change.store ?? 'user', r.botId, change);
      if (!res.ok) return res.message;
      // An entry the owner approved on a card is never tidied (D6); one the
      // owner approved removing or replacing takes its approval and the
      // tidy-up's undo row with it.
      if (r.action === 'bot_memory') {
        try {
          if (change.action !== 'add' && change.old) {
            forgetApprovedEntry(dir, r.botId, change.old);
            removeTidyRow(dir, r.botId);
          }
          if (change.action !== 'remove' && change.text) recordApprovedEntry(dir, r.botId, change.text);
        } catch (err) {
          console.warn(`[factory] memory: approved entry of ${r.botId} not recorded for the tidy-up: ${String(err)}`);
        }
      }
      try {
        emit({ type: 'memory-changed', botId: r.botId });
      } catch {
        /* the profile re-reads on its next event */
      }
      return null;
    },
  };
}

export function registerMemoryHandlers(router: Pick<FactoryRouter, 'register'>, deps: MemoryHandlerDeps): void {
  router.register(BOT_MEMORY_RPC.update, async (raw, ctx?: RpcContext) => {
    // Every answer shows the notes, one saved since the session started too,
    // and `removed` those that left them.
    const dir = deps.wmuxDir();
    if (ctx?.bot && dir) {
      const { botId } = ctx.bot;
      const gone = obj(raw).action === MEMORY_READ_REMOVED ? removedTexts(dir, botId) : [];
      const from = getSavedFrom(dir).of(botId, [...storedNotes(dir, botId), ...gone]);
      if (from) noteFoldersShown(botId, from);
      try {
        await saveConversationNotes(botId);
      } catch {
        return refuse('write_failed', 'wmux could not save that this conversation reads your notes; try again');
      }
    }
    return handleMemoryUpdate(raw, ctx, deps);
  });
}

/** The approval of a removed entry (or all, on Clear) goes; the removal
 *  already happened, so a state file that cannot be read only logs. */
function forgetApproval(dir: string, botId: string, text?: string): void {
  try {
    forgetApprovedEntry(dir, botId, text);
  } catch (err) {
    console.warn(`[factory] memory: the approval of ${botId}'s removed entry not forgotten: ${String(err)}`);
  }
}

/** Words the owner wrote or put back by hand are theirs: the tidy-up leaves
 *  them alone, as a note they approved on a card. They are saved already, so
 *  a state file that cannot be written only logs. */
function keepFromTidy(dir: string, botId: string, text: string): void {
  try {
    recordApprovedEntry(dir, botId, text);
  } catch (err) {
    console.warn(`[factory] memory: the owner's own entry of ${botId} not recorded for the tidy-up: ${String(err)}`);
  }
}

/** The owner's read, save, remove and clear, for the main window. Never throws. */
export function registerMemoryIpc(getWindow: () => BrowserWindow | null, deps: Pick<MemoryHandlerDeps, 'wmuxDir' | 'emit'> & { digest?: () => Pick<DigestCard, 'read' | 'answer'> | null }): () => void {
  const channels = [...Object.values(BOT_MEMORY_IPC), ...Object.values(MEMORY_TIDY_IPC), ...Object.values(MEMORY_DIGEST_IPC), ...Object.values(SAVED_FROM_IPC)];
  for (const c of channels) ipcMain.removeHandler(c);
  const denied = { ok: false, error: 'only the wmux window may do this' } as const;
  const notRunning = { ok: false, error: 'memory is not running yet' } as const;
  const changed = (botId: string): void => {
    try {
      deps.emit({ type: 'memory-changed', botId });
    } catch {
      /* the profile re-reads on its next event */
    }
  };
  ipcMain.handle(BOT_MEMORY_IPC.read, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const botId = obj(req).botId;
    if (typeof botId !== 'string') return { ok: false, error: 'botId is required' };
    try {
      return { ok: true, memory: readMemoryView(dir, 'memory', botId), user: readMemoryView(dir, 'user', botId), people: readMemoryView(dir, 'people', botId) };
    } catch {
      return { ok: false, error: 'The memory could not be read.' };
    }
  });
  // Where the words under a line come from (savedFrom.ts).
  const savedFrom = (e: Parameters<typeof isMainWindowSender>[0], req: unknown): { dir: string; botId: string; texts: string[] } | null => {
    const dir = deps.wmuxDir();
    const { botId, texts } = obj(req);
    if (!isMainWindowSender(e, getWindow()) || !dir || typeof botId !== 'string') return null;
    return { dir, botId, texts: Array.isArray(texts) ? texts.filter((x): x is string => typeof x === 'string').slice(0, SAVED_FROM_TEXTS_MAX) : [] };
  };
  ipcMain.handle(SAVED_FROM_IPC.read, async (e, req: unknown) => {
    const r = savedFrom(e, req);
    if (!r) return { ok: false };
    const from = getSavedFrom(r.dir).folders(r.botId, r.texts);
    return { ok: true, folders: from ? from.filter((f) => f !== UNKNOWN_FOLDER).map((f) => homeShortPath(f, os.homedir())) : null };
  });
  ipcMain.handle(SAVED_FROM_IPC.set, async (e, req: unknown) => {
    const r = savedFrom(e, req);
    const isPrivate = obj(req).private;
    const ok = !!r && typeof isPrivate === 'boolean' && getSavedFrom(r.dir).setPrivate(r.botId, r.texts, isPrivate);
    if (r && ok) changed(r.botId);
    return { ok };
  });
  ipcMain.handle(SAVED_FROM_IPC.elsewhere, async (e, req: unknown) => {
    const r = savedFrom(e, req);
    return r ? savedElsewhere(r.dir, r.botId) : [];
  });
  ipcMain.handle(BOT_MEMORY_IPC.save, async (e, req: unknown): Promise<MemorySaveResult> => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const { botId, target, text, old } = obj(req);
    if (typeof botId !== 'string' || !isTarget(target) || typeof text !== 'string' || (old !== undefined && typeof old !== 'string')) return { ok: false, error: 'botId, target and text are required' };
    // Far over any limit: not worth the checks.
    if (text.length > SAVE_TEXT_MAX) return { ok: false, error: 'The text is far too long.', why: 'full', over: text.length - memoryLimit(target) };
    try {
      // An edited note still comes from the folder its words came from.
      const res = saveOwnerEntry(dir, target, botId, text, old, target === 'memory' ? (words, made) => getSavedFrom(dir).saving(botId, words, null, made) : undefined);
      if (res.ok && target === 'memory') keepFromTidy(dir, botId, res.text);
      if (res.ok) changed(botId);
      return res;
    } catch {
      return { ok: false, error: 'The entry could not be saved.', why: 'failed' };
    }
  });
  ipcMain.handle(BOT_MEMORY_IPC.remove, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const p = obj(req);
    if (typeof p.botId !== 'string' || !isTarget(p.target)) return { ok: false, error: 'botId and target are required' };
    try {
      const res = removeMemoryEntry(dir, p.target, p.botId, p.index, p.text);
      if (res.ok && p.target === 'memory' && typeof p.text === 'string') forgetApproval(dir, p.botId, p.text);
      if (res.ok) changed(p.botId);
      return res;
    } catch {
      return { ok: false, error: 'The entry could not be removed.' };
    }
  });
  ipcMain.handle(BOT_MEMORY_IPC.clear, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const p = obj(req);
    if (typeof p.botId !== 'string' || !isTarget(p.target)) return { ok: false, error: 'botId and target are required' };
    try {
      const res = clearMemory(dir, p.target, p.botId);
      if (res.ok && p.target === 'memory') forgetApproval(dir, p.botId);
      if (res.ok) changed(p.botId);
      return res;
    } catch {
      return { ok: false, error: 'The memory could not be cleared.' };
    }
  });
  /** After an Undo the notes already hold: the approvals of the notes it
   *  took out go, the notes are marked seen (not tidied again until they
   *  change) and the profile reads again. Housekeeping that fails is
   *  logged and never turns the committed Undo into a failure. */
  const afterUndo = (dir: string, botId: string, takenOut: readonly string[]): void => {
    for (const gone of takenOut) forgetApproval(dir, botId, gone);
    try {
      const input = readTidyInput(dir, botId);
      if (input) markNotesSeen(dir, botId, input.snapshot);
    } catch (err) {
      // The notes may be tidied again tonight; the Undo stands.
      console.warn(`[factory] memory: the notes of ${botId} not marked seen after an Undo: ${String(err)}`);
    }
    changed(botId);
  };
  // A store's history (factory/botMemoryHistory.ts) and the owner's Undo.
  ipcMain.handle(BOT_MEMORY_IPC.history, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const { botId, target = 'memory' } = obj(req);
    if (typeof botId !== 'string' || !isTarget(target)) return { ok: false, error: 'botId is required' };
    try {
      return { ok: true, rows: readHistoryView(dir, botId, target) };
    } catch {
      return { ok: false, error: 'The history could not be read.' };
    }
  });
  ipcMain.handle(BOT_MEMORY_IPC.historyUndo, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const { botId, id, target = 'memory' } = obj(req);
    if (typeof botId !== 'string' || !isTarget(target) || typeof id !== 'string' || id.length > 64) return { ok: false, error: 'botId and id are required' };
    try {
      const res = undoHistoryRow(dir, botId, id, target);
      if (!res.ok) return res;
      if (target !== 'memory') {
        changed(botId);
        return { ok: true };
      }
      afterUndo(dir, botId, res.takenOut);
      for (const back of res.ownersBack ?? []) keepFromTidy(dir, botId, back);
      return { ok: true };
    } catch {
      return { ok: false, error: 'The change could not be undone.' };
    }
  });
  // The tidy-up (shared/botMemoryTidy.ts): its state, Undo, the switch, Tidy now.
  const auth = () => botClaudeAuthMode(getFactorySettings());
  const botOf = (req: unknown): string | null => {
    const id = obj(req).botId;
    return typeof id === 'string' && /^bot-[0-9a-f]{8}$/.test(id) ? id : null;
  };
  ipcMain.handle(MEMORY_TIDY_IPC.read, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const botId = botOf(req);
    if (!botId) return { ok: false, error: 'botId is required' };
    try {
      return { ok: true, status: readTidyStatus(dir, botId, auth(), getTidyRunner()?.running(botId) ?? false) };
    } catch {
      return { ok: false, error: 'The tidy-up could not be read.' };
    }
  });
  ipcMain.handle(MEMORY_TIDY_IPC.undo, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const botId = botOf(req);
    if (!botId) return { ok: false, error: 'botId is required' };
    try {
      const at = obj(req).at;
      if (!Number.isSafeInteger(at)) return { ok: false, error: 'at is required' };
      const res = undoTidyRun(dir, botId, at as number);
      if (!res.ok) return res;
      afterUndo(dir, botId, res.takenOut);
      return { ok: true, undone: res.undone, left: res.left };
    } catch {
      return { ok: false, error: 'The tidy-up could not be undone.' };
    }
  });
  ipcMain.handle(MEMORY_TIDY_IPC.setEnabled, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const dir = deps.wmuxDir();
    if (!dir) return notRunning;
    const botId = botOf(req);
    const enabled = obj(req).enabled;
    if (!botId || typeof enabled !== 'boolean') return { ok: false, error: 'botId and enabled are required' };
    try {
      setTidyEnabled(dir, botId, enabled);
      changed(botId);
      return { ok: true };
    } catch {
      return { ok: false, error: 'The setting could not be saved.' };
    }
  });
  ipcMain.handle(MEMORY_TIDY_IPC.runNow, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const botId = botOf(req);
    if (!botId) return { ok: false, error: 'botId is required' };
    const run = getTidyRunner();
    if (!run) return { ok: false, error: 'The tidy-up is not running yet.' };
    return run.run(botId);
  });
  // What the night proposes to remember (factory/botMemoryDigestCard.ts).
  ipcMain.handle(MEMORY_DIGEST_IPC.read, async (e): Promise<DigestReadResult> => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    try {
      return deps.digest?.()?.read() ?? notRunning;
    } catch {
      return { ok: false, error: 'The suggestions could not be read.' };
    }
  });
  ipcMain.handle(MEMORY_DIGEST_IPC.answer, async (e, req: unknown): Promise<DigestAnswerResult> => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const answer = digestAnswerOf(req);
    if (!answer) return { ok: false, error: 'at and lines are required' };
    try {
      return deps.digest?.()?.answer(answer) ?? notRunning;
    } catch {
      return { ok: false, error: 'The suggestions could not be saved.' };
    }
  });
  return () => {
    for (const c of channels) ipcMain.removeHandler(c);
  };
}

/** The window's answer to a digest, or null when it is not one. */
function digestAnswerOf(req: unknown): DigestAnswerRequest | null {
  const { at, lines } = obj(req);
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || !Array.isArray(lines) || lines.length > MEMORY_DIGEST_LIMITS.LINES_MAX) return null;
  const out: DigestAnswerRequest['lines'] = [];
  for (const raw of lines) {
    const { id, text } = obj(raw);
    if (typeof id !== 'string' || id.length > 64 || (text !== undefined && (typeof text !== 'string' || text.length > SAVE_TEXT_MAX))) return null;
    out.push({ id, ...(text !== undefined ? { text } : {}) });
  }
  return { at, lines: out };
}

/** The longest text the owner's Save looks at. */
const SAVE_TEXT_MAX = 20_000;

/** How often removed notes past their 30 days are swept. */
const REMOVED_NOTES_EXPIRY_TICK_MS = 60 * 60_000;

export function createMemoryModule(deps: Pick<FactoryHostDeps, 'wmuxDir' | 'getMainWindow'>, state: { dir: string | null }, emit: (payload: BotEventPayload) => void): FactoryModuleHandle {
  let offIpc: (() => void) | null = null;
  let offRemoved: (() => void) | null = null;
  let tidy: TidyRunner | null = null;
  let digest: DigestCard | null = null;
  let expiry: ReturnType<typeof setInterval> | null = null;
  return {
    start() {
      state.dir = deps.wmuxDir();
      const dir = state.dir;
      setKeptTexts(dir ? (botId) => savedTextsOf(dir, botId) : null);
      // Removed notes and history rows past their 30 days go even for a bot that writes
      // nothing: now, then every hour.
      const expire = (): void => {
        if (!state.dir) return;
        expireRemovedNotes(state.dir, Date.now());
        expireHistory(state.dir, Date.now());
      };
      expire();
      expiry = setInterval(expire, REMOVED_NOTES_EXPIRY_TICK_MS);
      expiry.unref?.();
      const card = createDigestCard(() => state.dir, emit);
      digest = card;
      const night = createDigestRunner(() => state.dir, (botId) => tidy?.running(botId) ?? false);
      tidy = createTidyRunner(() => state.dir, emit, {
        held: (botId) => night.reading(botId) || card.holds(botId),
        after: async () => {
          card.refresh();
          await night.tick();
          card.refresh();
        },
      });
      tidy.start();
      offIpc = registerMemoryIpc(deps.getMainWindow, { wmuxDir: () => state.dir, emit, digest: () => digest });
      profileHost = ownerProfileApprovalHost(() => state.dir, emit);
      offRemoved = onBotRemoved((botId) => {
        const dir = state.dir;
        if (!dir) return;
        try {
          clearMemory(dir, 'memory', botId);
          forgetTidyStateOf(dir, botId);
          card.botRemoved(botId);
        } catch (err) {
          console.warn(`[factory] memory: the notes of removed bot ${botId} not deleted: ${String(err)}`);
        }
      });
      // The notes of a bot deleted since: they go now.
      void import('../../factory/botStore').then(({ getBotDirectory }) => {
        const bots = getBotDirectory();
        const dir = state.dir;
        if (!bots || !dir) return;
        const n = forgetMemoryOfRemovedBots(dir, (id) => !!bots.get(id));
        forgetTidyStateOfRemovedBots(dir, (id) => !!bots.get(id));
        getSavedFrom(dir).keepOnly((id) => !!bots.get(id));
        if (n > 0) console.log(`[factory] memory: the notes of ${n} deleted bot(s) removed`);
      }).catch((err) => console.warn(`[factory] memory: deleted bots not checked: ${String(err)}`));
    },
    dispose() {
      if (expiry) clearInterval(expiry);
      expiry = null;
      tidy?.dispose();
      tidy = null;
      digest = null;
      offIpc?.();
      offIpc = null;
      offRemoved?.();
      offRemoved = null;
      profileHost = null;
      state.dir = null;
      setKeptTexts(null);
    },
  };
}

/** The nightly tidy-up over the app's own sign-in, bots, wakes and room. */
function createTidyRunner(wmuxDir: () => string | null, emit: (payload: BotEventPayload) => void, digest: { held: (botId: string) => boolean; after: () => Promise<void> }): TidyRunner {
  return new TidyRunner({
    ...digest,
    wmuxDir,
    bot: (botId) => getBotDirectory()?.get(botId) ?? null,
    bots: () => getBotDirectory()?.listEnabled() ?? [],
    factoryOn: () => getFactorySettings().enabled,
    auth: () => resolveBotClaudeAuth(),
    authMode: () => botClaudeAuthMode(getFactorySettings()),
    launch: (workspaceId) => resolveBackgroundLaunch(workspaceId, 'claude', { resuming: false, conversationAccountId: undefined, checkQuota: true }),
    busy: (botId) => currentWakeItem(botId) !== null,
    ask: async (prompt, base, signal) => sdkTidyAsk(await loadSdkQueryFn(), prompt, base, signal),
    claudeExecutable: () => resolveClaudeExecutable(),
    post: (bot, card) => {
      getRoomWriter()?.append({ workspaceId: bot.workspaceId, threadId: dmThreadId(bot.id), kind: 'fact', actor: { kind: 'system' }, title: card.title, notice: card.notice });
    },
    changed: (botId) => {
      try {
        emit({ type: 'memory-changed', botId });
      } catch {
        /* the profile re-reads on its next event */
      }
    },
    now: () => Date.now(),
  });
}

/** The night's call for what to remember, as the tidy-up's: the bots' own
 *  sign-in, wakes, rooms and work items. */
function createDigestRunner(wmuxDir: () => string | null, tidying: (botId: string) => boolean): DigestRunner {
  return new DigestRunner({
    wmuxDir,
    bots: () => getBotDirectory()?.listEnabled() ?? [],
    factoryOn: () => getFactorySettings().enabled,
    enabled: () => memoryDigestOn(getFactorySettings()),
    auth: () => resolveBotClaudeAuth(),
    launch: (workspaceId) => resolveBackgroundLaunch(workspaceId, 'claude', { resuming: false, conversationAccountId: undefined, checkQuota: true }),
    busy: (botId) => currentWakeItem(botId) !== null || tidying(botId),
    guest: (workspaceId) => isGuestWorkspace(workspaceId),
    cards: (bot, since) => getRoomWriter()?.ownerCards(bot.workspaceId, (c) => c.threadId === dmThreadId(bot.id) && c.at > since).cards ?? [],
    wakes: () => getWakeQueue()?.list?.() ?? [],
    items: (botId) => getBotWorkItemStore()?.read(botId) ?? null,
    fromFolder: (botId, texts) => {
      const dir = wmuxDir();
      return !dir || getSavedFrom(dir).of(botId, texts) !== null;
    },
    ask: async (prompt, base, signal) => sdkTidyAsk(await loadSdkQueryFn(), prompt, base, signal, DIGEST_SYSTEM_PROMPT),
    claudeExecutable: () => resolveClaudeExecutable(),
    now: () => Date.now(),
  });
}

const DIGEST_CARD_KINDS: ReadonlySet<CardKind> = new Set<CardKind>(['fact']);

/** The card that asks the owner about them, in a bot's 1:1. */
function createDigestCard(wmuxDir: () => string | null, emit: (payload: BotEventPayload) => void): DigestCard {
  return new DigestCard({
    wmuxDir,
    now: () => Date.now(),
    bot: (botId) => getBotDirectory()?.get(botId) ?? null,
    words: (bot, cardId) => {
      const card = getRoomWriter()?.ownerCards(bot.workspaceId, (c) => c.id === cardId).cards[0];
      return card ? messageStart(card) : null;
    },
    items: (botId) => getBotWorkItemStore()?.read(botId) ?? null,
    post: (bot, count) => getRoomWriter()?.append({
      workspaceId: bot.workspaceId,
      threadId: dmThreadId(bot.id),
      kind: 'fact',
      actor: { kind: 'system' },
      title: `Worth remembering from your messages: ${count}`,
      body: 'Nothing is saved until you choose, in wmux on this computer.',
      notice: { code: 'memory.digest', args: { count } },
      refs: { botId: bot.id },
      // Open while it waits: it counts under Needs you (shared/botsWork.ts).
      state: 'open',
    })?.id ?? null,
    close: (card) => { getRoomWriter()?.setState(card.workspaceId, card.id, 'resolved'); },
    open: () => [...new Set((getBotDirectory()?.listEnabled() ?? []).map((b) => b.workspaceId))].flatMap((ws) => (getRoomWriter()?.openCards(ws, DIGEST_CARD_KINDS) ?? [])
      .filter((c) => c.actor.kind === 'system' && c.notice?.code === 'memory.digest')
      .map((c) => ({ workspaceId: ws, id: c.id, botId: c.refs?.botId ?? '' }))),
    record: (botId) => (text, made) => {
      const dir = wmuxDir();
      return !!dir && getSavedFrom(dir).saving(botId, text, null, made);
    },
    saved: (botId, target, gone, text) => {
      const dir = wmuxDir();
      if (dir && target === 'memory') {
        if (gone !== undefined) forgetApproval(dir, botId, gone);
        if (text !== undefined) keepFromTidy(dir, botId, text);
      }
      try {
        emit({ type: 'memory-changed', botId });
      } catch {
        /* the profile re-reads on its next event */
      }
    },
  });
}

registerFactoryRpcModule('memory', (router, deps) => {
  const emit = (payload: BotEventPayload): void => {
    const win = deps.getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, payload);
  };
  const state: { dir: string | null } = { dir: null };
  registerMemoryHandlers(router, { wmuxDir: () => state.dir, emit });
  return createMemoryModule(deps, state, emit);
});
