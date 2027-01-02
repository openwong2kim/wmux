// ─── Wake queue — one queued turn for one bot ──────────────────────────────
//
// Persisted at `getWmuxDir()/factory/wake-queue.json` (main-owned). One
// running turn per bot; a human item while the bot is busy is queued, not
// refused. Facts that match one trigger within the batch window coalesce into
// one item. An item that was `running` when the app quit becomes
// `interrupted` on restore and is never replayed by itself.

import type { BotTrigger } from './bot';
import type { ThreadId } from './room';

/** One run of a routine that has a conversation of its own: the routine and
 *  the wake that ran it. What such a run starts carries it, so that its
 *  results come back into a conversation of their own too (BotRuntime.ts).
 *  `notes`: what the conversation that started it had done by then
 *  (conversationMarks.ts ConversationNote); the next one goes on with it.
 *  `dueAt`: of a run that a changed page started, its wake's, by which the
 *  bot's cards tell that this change was told (pageWatch.ts). */
export interface RoutineRun { routineId: string; wakeId: string; dueAt?: number; notes?: RunNote[] }
export type RunNote = 'connectedRead' | 'noSearch';
export const RUN_NOTES: readonly RunNote[] = ['connectedRead', 'noSearch'];

const RUN_ID = /^[A-Za-z0-9_.:-]{1,100}$/;

export function sanitizeRoutineRun(raw: unknown): RoutineRun | undefined {
  const r = raw as Partial<RoutineRun> | null | undefined;
  const notes = Array.isArray(r?.notes) ? RUN_NOTES.filter((n) => r.notes?.includes(n)) : [];
  return typeof r?.routineId === 'string' && RUN_ID.test(r.routineId) && typeof r.wakeId === 'string' && RUN_ID.test(r.wakeId)
    ? { routineId: r.routineId, wakeId: r.wakeId, ...(Number.isSafeInteger(r.dueAt) ? { dueAt: r.dueAt } : {}), ...(notes.length > 0 ? { notes } : {}) } : undefined;
}

export type WakeReason =
  | { kind: 'facts'; factIds: string[]; trigger: BotTrigger }
  /** `askedAt`: an answer's, when what its question was asked about was said. */
  | { kind: 'handoff'; handoffId: string; askedAt?: number }
  /** `runId`: the run every wake of one owner message shares, so the
   *  handoffs its addressees send count against one chain (handoff.ts
   *  HANDOFF_LIMITS). `room`: the message went to every bot of the room.
   *  `lead`: the message went to the room, which has a coordinator, so it
   *  alone got it (humanMessage.ts). `roomWide`: the message named no bot
   *  and this bot got it only as one of every bot of a room without a
   *  coordinator, so its closing text is not posted (BotRuntime.ts): it
   *  speaks with room_post or not at all. `roomAnswerer`, on such a wake:
   *  the room's oldest bot, which answers a greeting or a question to
   *  everyone when no other bot's job covers it. `suggestion`: the owner
   *  sent a look-around suggestion's words (Start): they came from what the
   *  bot read, so the wake is outside-tainted (wakeTaint.ts); `noSearch`:
   *  that look had read a folder the owner keeps out of web searches, so the
   *  conversation takes that note before the bot reads it. `drafted`: they
   *  were another bot's suggestion, so they are not the owner's own words
   *  (webAddresses.ts cardWakes). `learn`: the main window sent it with
   *  wmux's sentence that asks for a skill, so the prompt says how to write
   *  one; it proves nothing. `fresh`: the
   *  owner sent the message again to a new conversation, in place of the one
   *  with this id (main/factory/freshRun.ts). `takenBy`: the message was added
   *  to the turn of that wake (BotRuntime.ts addNow), which did not finish. */
  | { kind: 'human'; text: string; source: 'desktop' | 'phone'; clientMessageId?: string; runId?: string; room?: true; lead?: true; roomWide?: true; roomAnswerer?: string; suggestion?: string; noSearch?: true; readFolders?: string[]; drafted?: true; learn?: true; fresh?: string; takenBy?: string }
  | { kind: 'schedule'; scheduleId: string }
  | { kind: 'manual'; by: 'human' }
  /** One firing of the bot's own routine (shared/botRoutine.ts). `dueAt`
   *  is the slot it fired for (a missed slot fires once, at its latest). */
  | { kind: 'routine'; routineId: string; dueAt: number; files?: true; page?: true }
  /** Another bot's room card named this bot in `mentions`
   *  (RoomPostParams). Main routes it as a handoff `to:{kind:'bot', botId}`
   *  so the chain's runId / depth / per-run caps apply; `handoffId` is that
   *  handoff, `cardId` the mentioning card, `fromBotId` its author. */
  | { kind: 'mention'; cardId: string; handoffId: string; fromBotId: string }
  /** The first wake of a bot the owner just added: greet and ask what
   *  to do, with choices (ask_person options). Enqueued once, by main. */
  | { kind: 'intro' }
  /** A look around (shared/botLookAround.ts): a read-only turn the bot's
   *  schedule queued for `slot` (ms), or the owner's Look now (`now`). */
  | { kind: 'look'; slot: number; now?: true }
  /** A worker slot freed for a fan-out the bot started while every slot was
   *  in use (main/factory/heldFanouts.ts): `args` are the fanout_start
   *  arguments it sent (absent when they were too long to keep), for the bot
   *  to start it again from this turn. `tainted`: the wake that asked for it
   *  carried outside text. `handoffId`: the handoff that wake delivered, so
   *  the tasks still answer it. `fingerprint`: of the arguments (a retry
   *  that started them retires this wake too). `guest`: the asking wake's
   *  guest provenance (wakeTaint.ts); absent reads as unknown unless clean.
   *  `wakeKind`: a signed-in request's (fanout.rpc.ts), the reason kind of
   *  the wake that asked for it. */
  | { kind: 'held_fanout'; heldId: string; heldAt: number; /** When what the asking wake answered was said. */ askedAt?: number; titles: string[]; args?: HeldFanoutArgs; /** With no args. */ workItem?: number; doneMeans?: true; fingerprint?: string; tainted: boolean; guest?: boolean; handoffId?: string; wakeKind?: HeldWakeKind; askedBy?: string; allowedAt?: number; routineRun?: RoutineRun; readFolders?: string[] }
  /** An outside agent's message named this bot (shared/guestBots.ts):
   *  `cardId` is its `guest` card, `text` what it said (redacted). Always
   *  tainted (wakeTaint.ts): nothing this wake starts merges without the
   *  owner. */
  | { kind: 'guest'; guestId: string; guestName: string; cardId: string; text: string }
  /** Work items that have waited 3 days with nothing set to wake the bot
   *  (main/factory/workItemCheckback.ts): their numbers only, never text. */
  | { kind: 'checkback'; items: number[] };

/** The reason kind of the wake a held fan-out was asked in. */
export type HeldWakeKind = Exclude<WakeReason['kind'], 'held_fanout'>;

const HELD_WAKE_KINDS: Record<HeldWakeKind, true> = { facts: true, human: true, handoff: true, manual: true, schedule: true, routine: true, mention: true, intro: true, guest: true, look: true, checkback: true };

/** Whether a stored value is a held fan-out's asking wake kind. Pure. */
export function isHeldWakeKind(v: unknown): v is HeldWakeKind {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(HELD_WAKE_KINDS, v);
}

/** A held fan-out's fanout_start arguments, as the bot's tool takes them. */
export interface HeldFanoutArgs {
  titles: string[];
  prompt?: string;
  task_prompts?: string[];
  preset?: string;
  files?: string[][];
  checkout?: { sha: string; fetch_ref?: string };
  secret_names?: string[];
  connectors?: string[];
  thread_id?: string;
  /** The bot's work item its tasks are linked to; no part of what they do. */
  work_item?: number;
  /** When each task counts as done, one text per title (factory/doneMeans.ts). */
  done_means?: string[];
}

/** A reason's dedupe key: enqueueing a reason whose key matches a kept,
 *  not-dropped item of the same bot returns that item instead. Null = never
 *  deduped (facts coalesce by trigger instead; manual and schedule wakes may
 *  repeat). Pure. */
export function wakeReasonDedupeKey(r: WakeReason): string | null {
  switch (r.kind) {
    case 'handoff': return `handoff:${r.handoffId}`;
    case 'human': return r.clientMessageId ? `human:${r.clientMessageId}${r.fresh ? `:fresh:${r.fresh}` : ''}` : null;
    case 'routine': return `routine:${r.routineId}:${r.dueAt}`;
    case 'mention': return `mention:${r.cardId}`;
    case 'intro': return 'intro';
    // One look per slot (Look now's slot is its own minute).
    case 'look': return `look:${r.slot}`;
    case 'held_fanout': return `held_fanout:${r.heldId}`;
    case 'guest': return `guest:${r.cardId}`;
    default: return null;
  }
}

export type WakeState = 'queued' | 'running' | 'done' | 'dropped' | 'parked' | 'interrupted';

/** When what a wake answers was said: when it was queued; a held request's,
 *  when it was first asked for; an answer's, when its question's turn was. Pure. */
export function wakeAskedAt(item: Pick<WakeItem, 'reason' | 'enqueuedAt'>): number {
  const r = item.reason;
  return r.kind === 'held_fanout' ? r.askedAt ?? r.heldAt : (r.kind === 'handoff' ? r.askedAt : undefined) ?? item.enqueuedAt;
}

export interface WakeItem {
  id: string;
  botId: string;
  workspaceId: string;
  reason: WakeReason;
  /** The room thread the wake is about (a fact's PR/issue/task thread, the
   *  handoff's thread, the thread a human message was posted in). Absent:
   *  none known. Batched facts merge only within one thread. */
  threadId?: ThreadId;
  /** 0 human, 1 handoff/verdict/merge, 2 batched facts */
  priority: 0 | 1 | 2;
  enqueuedAt: number;
  notBefore?: number;
  /** max 2; then a 'bot.error' fact and the item is parked with the bot */
  attempts: number;
  state: WakeState;
  /** `cross_workspace`: the wake named a workspace other than its bot's.
   *  `withdrawn`: its routine was paused, changed or deleted while it waited. */
  dropped?: { code: 'budget' | 'duplicate' | 'bot_disabled' | 'expired' | 'queue_full' | 'cross_workspace' | 'withdrawn' };
}

export const WAKE_LIMITS = {
  GLOBAL_CONCURRENT_BOTS: 3,
  /** factory-wide; the wmux-wide live fan-out cap (fanoutGuards liveTaskCap) applies on top when the owner set one */
  GLOBAL_CONCURRENT_WORKERS: 3,
  PER_BOT_QUEUE_CAP: 50,
  BATCH_WINDOW_MS: 20_000,
  MAX_ATTEMPTS: 2,
  /** never expires */
  HUMAN_TTL_MS: 0,
  FACT_TTL_MS: 24 * 3600_000,
} as const;

/** Idempotency key of the `ordinal`-th fan-out a bot starts inside one wake,
 *  so a retried turn cannot start the same workers twice. */
export function botFanoutIdempotencyKey(wakeId: string, ordinal: number): string {
  return `wake:${wakeId}:${ordinal}`;
}
