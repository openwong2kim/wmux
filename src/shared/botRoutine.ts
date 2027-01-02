// ─── Bot routines — wakes a bot schedules for itself ───────────────────────
//
// Contract for main/factory/routines.ts. A bot keeps its own routines
// with `routine_set` / `routine_list` / `routine_pause` (shared/botSurface.ts):
// "every hour, check the open PRs". Main stores them per bot in
// `<wmuxDir>/factory/routines.json` (main-owned; those of a kind 4.21.0 does not
// know in `routines-more.json` beside it) and, when one is due, emits
// a directed `schedule.fired` fact and enqueues a `routine` wake
// (shared/wake.ts) for that bot only. A routine is never the daemon's
// automation (that one holds PTY permissions).
//
// Rules main enforces: an interval of at least ROUTINE_LIMITS.MIN_INTERVAL_MS;
// at most ROUTINE_LIMITS.MAX_PER_BOT per bot; a routine missed while the app
// was closed fires once, not once per missed slot; a one-time (`once`)
// routine fires at its time and is then done; an interval routine skips the
// slots inside its quiet hours; stopping the bot
// (stop_my_work, Stop all, Stop bot), parking it or switching it off pauses
// its routines; a bot resumed from the owner's Stop gets back those that
// stop paused, at their next slot. Creating one posts a `routine` card (shared/room.ts) in the
// room; the Schedules rail page and the bot profile show a read-only
// projection. A bot reads and changes only its own; the operator reads any.

import type { RoomCard, ThreadId } from './room';

export const ROUTINE_RPC = {
  /** `routine_set`: create one, or change one of the caller's (routineId). */
  set: 'routine.set',
  /** `routine_list`: the caller's routines (operator: botId param, or all). */
  list: 'routine.list',
  /** `routine_pause`: pause or resume one of the caller's routines. */
  pause: 'routine.pause',
  /** The owner's routine (operator only) for a bot on My Hermes, or one that
   *  new files start (schedule `files`) for a bot with that folder connected:
   *  create one, or change one the owner wrote (routineId). It runs in the
   *  bot's 1:1 chat. */
  ownerSet: 'routine.ownerSet',
  /** The owner pauses or resumes one of a bot's routines (operator only); the bot cannot resume what the owner paused. */
  ownerPause: 'routine.ownerPause',
  /** The owner deletes one of a bot's routines (operator only). */
  ownerRemove: 'routine.ownerRemove',
  /** The owner runs one of a bot's routines now, as its slot would (operator only); on My Hermes, only one the owner wrote. */
  ownerRun: 'routine.ownerRun',
  /** The owner takes one app from a routine that reads apps (operator only). */
  ownerDropApp: 'routine.ownerDropApp',
} as const;

export const ROUTINE_LIMITS = {
  MIN_INTERVAL_MS: 15 * 60_000,
  /** Of a routine that reads apps: nobody is there when it runs. */
  MIN_APPS_INTERVAL_MS: 3_600_000,
  /** Apps one routine reads, all of one vendor. */
  APPS_MAX: 3,
  /** Of a page: the phrase its part begins with, or the word. */
  PAGE_WORDS_MAX: 200,
  MAX_PER_BOT: 10,
  TITLE_MAX: 120,
  PROMPT_MAX: 2000,
  /** How far ahead a one-time routine may be set. */
  ONCE_MAX_AHEAD_MS: 365 * 24 * 3_600_000,
} as const;

/** The title prefixes of main's "Couldn't start" card (RoutineStore
 *  couldNotStart): a routine's wake the queue dropped by its own rule. The
 *  inbox tells these cards by them (main/factory/inboxSources.ts). */
export const ROUTINE_NOT_STARTED_TITLE = { first: "Couldn't start: ", again: "Couldn't run again: " } as const;

/** The notice of a routine that reads apps and brought no report
 *  (main/factory/appRoutines.ts). */
export const APP_ROUTINE_FAILED = 'app.routineFailed';

/** A routine's "Couldn't start" card (main's RoutineStore.couldNotStart), or
 *  the one of a report that did not come. Pure. */
export function isNotStartedCard(c: Pick<RoomCard, 'kind' | 'actor' | 'refs' | 'title' | 'notice'>): boolean {
  return c.kind === 'routine'
    && c.actor.kind === 'system'
    && typeof c.refs?.routineId === 'string'
    && (c.notice?.code === APP_ROUTINE_FAILED || c.title.startsWith(ROUTINE_NOT_STARTED_TITLE.first) || c.title.startsWith(ROUTINE_NOT_STARTED_TITLE.again));
}

/** `r-` + 8..32 url-safe characters, minted by main. */
export const ROUTINE_ID_RE = /^r-[A-Za-z0-9_-]{8,32}$/;

/** When a routine fires: every `everyMs` (≥ MIN_INTERVAL_MS), at a local
 *  time of day on the given weekdays (0 = Sunday; absent = every day), at one
 *  on a day of each month (the last day of a month without it, so 31 is
 *  always the last), or once at `at` (epoch ms; `routine.set` also takes an ISO 8601 string, local
 *  time when it has no offset). */
export type RoutineSchedule =
  | { kind: 'interval'; everyMs: number }
  | { kind: 'daily'; hour: number; minute: number; weekdays?: number[] }
  | { kind: 'monthly'; day: number; hour: number; minute: number }
  | { kind: 'once'; at: number }
  /** When new files come into `folder`, a connected folder of the bot
   *  (main/factory/fileWatch.ts); `endings`: only of these, as 'pdf'. */
  | { kind: 'files'; folder: string; endings?: string[] }
  /** When the page `url` changed; wmux looks every `everyMs`
   *  (main/factory/pageWatch.ts). A line that is new on it, or with `part` any
   *  change in the lines from that phrase on, or with `word` that it comes
   *  (`gone`: that it goes). */
  | { kind: 'page'; url: string; everyMs: number; part?: string; word?: string; gone?: true };

/** A local-time window ('HH:MM', start inclusive, end exclusive; start after
 *  end wraps past midnight) in which an interval routine's slots are skipped,
 *  and new files wait.
 *  A daily or one-time routine runs at the time chosen for it regardless. */
export interface RoutineQuietHours { start: string; end: string; }

/** `refused`: a bot on My Hermes was not sent its wake for a reason that
 *  stays until the owner acts (main/factory/myHermesTurn.ts), so it is
 *  paused rather than refused at every slot. `files`: its folder cannot be
 *  watched (RoutineFilesStop); the owner resumes it. `web`: the bot may not use
 *  the web, so its page is not looked at; the owner resumes it too. */
export type RoutinePauseReason = 'bot' | 'owner' | 'stop' | 'park' | 'off' | 'refused' | 'files' | 'web';

/** Why a folder is not watched any more: it is not connected to the bot, the
 *  bot's file tools are off, it holds more names than are looked at, or a
 *  newer wmux wrote what is known of it. */
export type RoutineFilesStop = 'disconnected' | 'switched_off' | 'many' | 'newer';

/** Why a watched folder cannot be looked at now: the system does not let wmux
 *  read it, it does not answer (a drive asleep), or it is not there. */
export type RoutineFilesTrouble = 'refused' | 'silent' | 'gone';

/** Why a watched page cannot be read: as main/factory/webPage.ts says, or: it
 *  says nothing without scripts, the part is not on it, it is another page
 *  altogether, it is too long to see that a word went from it, its address holds
 *  a stored secret, or what is kept of it here cannot be read, or is a newer
 *  wmux's. */
export const PAGE_TROUBLES = ['elsewhere', 'redirects', 'sign_in', 'missing', 'status', 'not_text', 'timeout', 'private', 'unreachable',
  'scripts', 'no_part', 'replaced', 'long', 'address', 'kept', 'newer'] as const;
export type RoutinePageTrouble = (typeof PAGE_TROUBLES)[number];

/** What the first look at a page found, by what the routine waits for: lines, a
 *  part, a word to come (or there already) or to go (or not there). */
export const PAGE_FIRSTS = ['lines', 'part', 'comes', 'comesThere', 'goes', 'goesMissing'] as const;

/** What keeps a page from being watched: what was found cannot be saved, the
 *  bot's queue does not take it, the room's cards cannot be read or written, or
 *  something else. */
export const PAGE_STUCK = ['save', 'queue', 'cards', 'other'] as const;
export type RoutinePageStuck = (typeof PAGE_STUCK)[number];

/** Why a bot did not tell a change: the owner stopped its turn, or it said
 *  nothing, twice. */
export const PAGE_UNTOLD = ['stopped', 'silent'] as const;

/** How the watch of a page stands. */
export interface RoutinePageView {
  lookedAt?: number;
  next: number;
  /** Lines remembered of the whole page, the lines of the part (somebody else's
   *  words: for the owner only), or whether the word is there. Absent: nothing
   *  is remembered yet. */
  lines?: number;
  part?: string[];
  word?: boolean;
  /** Only the first part of the page is read. */
  cut?: true;
  trouble?: RoutinePageTrouble;
  busy?: true;
  /** A change waits for the bot; `held`: this page, or all of the bot's, woke it
   *  often enough today. */
  waiting?: true;
  held?: 'page' | 'bot';
  /** It cannot be kept, or what the watch has to ask fails, since some rounds. */
  stuck?: RoutinePageStuck;
  /** The newest changes in which the bot found nothing for the owner, newest
   *  first, in the bot's words: for the owner only. */
  nothing?: { at: number; line: string }[];
}

/** wmux's own lines on the approval card of a routine that a changed page
 *  starts, each above a block; shown in the app's language (roomFormat.ts). */
export const PAGE_CARD_WORDS = {
  page: 'Page:',
  lines: 'Each new line on it counts.',
  part: 'Only the part of it that begins with:',
  comes: 'Only when these words come on it:',
  gone: 'Only when these words are gone from it:',
} as const;

/** The words of a routine that its bot is given again: with those a page is
 *  watched for. Pure. */
export function routineTexts(r: Pick<BotRoutine, 'title' | 'prompt' | 'schedule'>): string[] {
  const s = r.schedule;
  return [r.title, r.prompt, ...(s.kind === 'page' ? [s.part, s.word].filter((w) => w !== undefined) : [])];
}

/** How a one-time routine ended: it fired, or its time passed unfired (the
 *  app was off for longer than the grace window, or the bot could not run). */
export type RoutineDoneReason = 'fired' | 'missed';

export interface BotRoutine {
  id: string;
  botId: string;
  workspaceId: string;
  title: string;
  /** What the bot is told when it fires (its `routine` wake shows it). */
  prompt: string;
  schedule: RoutineSchedule;
  /** The thread its wakes run in; absent = `general`. */
  threadId?: ThreadId;
  /** Interval routines only: slots inside this window are skipped. */
  quietHours?: RoutineQuietHours;
  state: 'active' | 'paused' | 'done';
  /** `stays` (with `stop`): paused by the bot's own stop_my_work or by turning
   *  the bots off, so a bot resumed from the owner's Stop leaves it paused. */
  paused?: { reason: RoutinePauseReason; at: number; stays?: true; files?: RoutineFilesStop };
  /** A one-time routine that has ended (state `done`). */
  done?: { reason: RoutineDoneReason; at: number };
  createdAt: number;
  updatedAt: number;
  lastFiredAt?: number;
  /** Of a `files` one: how many files wait to be handed to the bot, and how
   *  many came while it was not watched (wmux closed, the routine paused, the
   *  folder away), which start nothing by themselves until the owner runs it.
   *  `trouble`: why its folder cannot be looked at now; it is tried again. */
  files?: { waiting: number; missed: number; trouble?: RoutineFilesTrouble };
  /** Of a `page` one: how its watch stands. */
  page?: RoutinePageView;
  /** Main's next due time while active. */
  nextDueAt?: number;
  /** `owner`: the owner wrote it (routine.ownerSet, main's operator-only
   *  path); only such a routine is sent to a bot on My Hermes. Absent: the
   *  bot wrote it (routine_set, or the owner's Approve on the bot's proposal,
   *  whose text the bot wrote). Never set from a bot's call. An older build
   *  drops it when it rewrites routines.json, so after a downgrade and a
   *  re-upgrade those routines read as the bot's and are refused. */
  author?: 'owner';
  /** Main-written: the sites and addresses the owner had named when it was
   *  set; its runs may open them (main/factory/webAddresses.ts). */
  web?: { hosts: string[]; urls: string[]; own?: string[] };
  /** The apps it reads (ConnectorService ids, one vendor). Main then answers
   *  the prompt from them by itself (main/factory/appRoutines.ts): the bot is
   *  not woken, and the report is the owner's, in the 1:1. An older build
   *  drops it when it rewrites routines.json, and wakes the bot instead. */
  apps?: string[];
  /** How the latest run of a routine with apps ended. */
  lastRun?: { at: number; ended: 'report' | 'nothing' | 'failed' };
}

/** `routine.set` params (the bot and workspace come from the binding). */
export interface RoutineSetParams {
  /** Change this routine of the caller's; absent = create one. */
  routineId?: string;
  title: string;
  prompt: string;
  schedule: RoutineSchedule;
  /** Absent = none (a change without it clears it). */
  quietHours?: RoutineQuietHours;
  threadId?: ThreadId;
  /** See BotRoutine.apps. Left out in a change: they stay; [] takes them away. */
  apps?: string[];
  /** Idempotency key; default `wake:<wakeId>:r<n>` from the running wake. */
  clientRoutineId?: string;
}

/** `routine.list` params. A bot lists its own; the operator may name a bot. */
export interface RoutineListParams { botId?: string; }

/** `routine.pause` params: `paused: false` resumes. */
export interface RoutinePauseParams { routineId: string; paused: boolean; }

/** `routine.ownerSet` params: the bot, and a routine's fields. Its thread is
 *  always the bot's 1:1 chat. */
export interface RoutineOwnerSetParams {
  botId: string;
  /** Change this routine (one the owner wrote); absent = create one. */
  routineId?: string;
  title: string;
  prompt: string;
  schedule: RoutineSchedule;
  quietHours?: RoutineQuietHours;
}

export type RoutineResult =
  | { ok: true; routine: BotRoutine }
  | { ok: false; code: 'not_authorized' | 'invalid_argument' | 'not_found' | 'too_many' | 'not_started' | 'not_implemented'; message: string }
  /** Run now while a wake of that routine is still queued, parked or running. */
  | { ok: false; code: 'already_running'; message: string }
  /** Run again on a "Couldn't start" card that already ran it. */
  | { ok: false; code: 'already_done'; message: string };
