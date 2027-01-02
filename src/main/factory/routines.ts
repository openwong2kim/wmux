// ─── Bot routines — the wakes a bot schedules for itself ───────────────────
//
// `<wmuxDir>/factory/routines.json` (main-owned, shared/botRoutine.ts). A bot
// keeps its own routines with routine_set / routine_list / routine_pause
// (pipe/handlers/routine.rpc.ts): "every hour, check the open PRs". When one
// is due, main appends a `schedule.fired` fact addressed to that bot
// (`ref.scheduleId` = `routine:<id>@<dueAt>`, so every slot is its own fact;
// the trigger engine routes none of them) and queues a `routine` wake for that
// bot only. A routine is never the daemon's automation (that one holds PTY
// permissions).
//
// Rules:
// - every interval is at least ROUTINE_LIMITS.MIN_INTERVAL_MS; a bot keeps at
//   most ROUTINE_LIMITS.MAX_PER_BOT routines;
// - a bot creates or changes a routine only in a turn on the owner's words
//   (their message, or their answer): a routine is a standing instruction, so
//   it comes from the owner, never from text the bot read elsewhere. Pausing
//   or resuming its own is the bot's at any time;
// - a slot missed while the app was closed fires once (the latest), not once
//   per missed slot; a slot that comes while the bot cannot run (switched off,
//   parked, the factory off) is skipped;
// - a one-time (`once`) routine fires at its time, or on the first look after
//   it when that is at most ONCE_GRACE_MS late (the app was closed), and is
//   then `done`; later than that, when its bot cannot run, or when it is
//   resumed after its time, it is done as `missed` without firing.
//   A done routine never fires again (a change with a new time re-arms it);
//   a pause or stop takes back its wake still waiting, and it is dropped
//   DONE_KEEP_MS after it ended;
// - a monthly routine's missed slot fires up to MONTHLY_GRACE_MS late, also
//   when its bot could not run or was parked; later than that a card says it
//   was missed. In another time zone a slot still to come moves to the local
//   time, and no month has two;
// - an interval routine's slot is skipped when it, or the moment it would
//   fire, falls inside the routine's quiet hours. Daily, monthly and one-time
//   routines run at the time chosen for them;
// - a `files` routine has no slots: fileWatch.ts looks at its folder and fires
//   it (fireFiles), or pauses it when the folder cannot be watched, until the
//   owner resumes it. A park keeps its files waiting; any other pause does not;
// - the owner's Stop (Stop all, Stop bot) pauses a bot's routines until the
//   owner resumes the bot from its rest; stop_my_work, or a stop from turning
//   the bots off, until it or the owner resumes each; parking it, switching it off or
//   switching "Run bots" off pauses them too, and lifting that resumes them.
//   A resumed routine counts from the moment it resumes, with no catch-up (but
//   for a monthly one after a park: its month would be gone);
// - creating, changing, pausing or resuming one posts a `routine` card in the
//   bot's room (a park or an off switch does not: the Schedules page shows it),
//   and so does a one-time routine that was missed.
//
// Two files: 4.21.0 skips a routine whose schedule it does not know when it
// reads routines.json, and its next write leaves it out. So a kind it does not
// know stands in routines-more.json, which it never opens. A routine whose
// schedule changes between them stays as it was in the file it leaves until the
// other one has it; found in both, the newer counts. A kind this build does not
// know is kept as it stands in either.
//
// A change that did not reach the file is still made in memory and retried
// with the next write (the store keeps no history worth refusing for).

import { cardMarksOf, fitOrigins } from './conversationMarks';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { BotEventPayload, BotProfile } from '../../shared/bot';
import { CONNECTOR_SERVICES, serviceVendor, type ConnectorService } from '../../shared/connectorServices';
import type { FactDraft } from '../../shared/facts';
import type { Party } from '../../shared/handoff';
import { GENERAL_THREAD, dmThreadId, parseThreadId, type CardMarks, type RoomCard, type ThreadId } from '../../shared/room';
import {
  ROUTINE_ID_RE,
  ROUTINE_LIMITS,
  ROUTINE_NOT_STARTED_TITLE,
  isNotStartedCard,
  type BotRoutine,
  type RoutineDoneReason,
  type RoutineFilesStop,
  type RoutineOwnerSetParams,
  type RoutinePauseReason,
  type RoutineQuietHours,
  type RoutineResult,
  type RoutineSchedule,
  type RoutineSetParams,
  routineTexts,
} from '../../shared/botRoutine';
import { localDay } from './morningSchedule';
import type { PageWatch, WatchedPage } from './pageWatch';
import { isClientId, oneLine, type RoomCardInput, type RoomWriter } from './roomWriter';
import type { BotDirectoryApi, FactLogApi, WakeSinkApi } from './triggerEngine';
import { createFilePersister, readVersionedFile, type FilePersister } from './versionedFile';
import type { WakeQueue } from './wakeQueue';
import { readTimeZone } from '../timeZone';
import { hasHiddenText } from '../../shared/botTextScan';
import { ownerAddresses, parseOwnerAddresses, routineWeb, type RoutineWeb, type OwnerAddresses } from './webAddresses';
import { webAddress } from './webPage';
import { WAKE_LIMITS, type WakeItem, type WakeState } from '../../shared/wake';

export const ROUTINES_VERSION = 1 as const;
export const ROUTINES_FILENAME = 'routines.json';
export const ROUTINES_MORE_FILENAME = 'routines-more.json';

/** Longest interval: a far-off single wake is a `once` routine instead. */
export const ROUTINE_MAX_INTERVAL_MS = 30 * 24 * 3_600_000;
/** How late a one-time routine may still fire (the app was closed at its
 *  time); later, it is done as missed. */
export const ONCE_GRACE_MS = 6 * 3_600_000;
/** How late a monthly routine may still fire; later, the month is missed. */
export const MONTHLY_GRACE_MS = 14 * 24 * 3_600_000;
/** A done one-time routine is dropped on load this long after it ended. */
const DONE_KEEP_MS = 7 * 24 * 3_600_000;
/** The same local time in two time zones is at most this far apart. */
const ZONES_MS = 26 * 3_600_000;
/** The timer looks at the routines at least this often. */
const TICK_MAX_MS = 60_000;
export const TICK_MIN_MS = 250;

export function routinesPath(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', ROUTINES_FILENAME);
}

export function routinesMorePath(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', ROUTINES_MORE_FILENAME);
}

/** What a routine's set takes and keeps of its params. */
export type RoutineFields = Pick<BotRoutine, 'title' | 'prompt' | 'schedule' | 'quietHours' | 'threadId' | 'apps'>;

/** A routine as stored: the shared shape plus the key it was created with. */
interface StoredRoutine extends BotRoutine {
  clientRoutineId?: string;
  /** The local day `nextDueAt` of a daily one is on. In another time zone it is
   *  that day's run still, so no day runs twice or not at all. */
  dueDay?: string;
  /** The slot of a run that has begun and not ended: a quit cut it short. */
  openRun?: number;
  /** The slot of a monthly one whose run could not start or brought nothing:
   *  the owner's next run is for it. */
  owed?: number;
  /** The owner was told that no report came, and none has come since. */
  trouble?: true;
  /** The thread it was set in and no longer runs in: the owner was told. */
  movedFrom?: ThreadId;
  /** How often that, or that it is back, was told: the next card's key. */
  moves?: number;
}

/** Why a routine reports in the 1:1 from now on (renderer/components/Room/
 *  roomFormat.ts words it). */
export const ROUTINE_MOVED = {
  left: 'Its bot is no longer in the group chat it was set in.',
  deleted: 'The group chat it was set in was deleted.',
  unreadable: 'The saved list of group chats cannot be read, so the one it was set in is closed for now.',
  other: 'Its bot can no longer post where it was set.',
} as const;

/** How a run of one ended. `part`: a report, with an app of it missing. */
export type AppRunEnd = 'report' | 'part' | 'nothing' | 'failed' | 'stopped';

/** What runs the routines that read apps (appRoutines.ts). */
export interface AppRoutineRunner {
  /** `manual`: the owner pressed Run. False: it cannot begin now. */
  run(r: BotRoutine, dueAt: number, manual: boolean): boolean;
  /** Reading now, or waiting to. */
  isRunning(routineId: string): boolean;
  isReading(routineId: string): boolean;
  /** Whether one was running or waiting to. */
  stop(routineId: string): boolean;
}

/** The apps of a routine, or why they cannot be of one. Pure. */
export function parseRoutineApps(raw: unknown, services: readonly ConnectorService[] = CONNECTOR_SERVICES): string[] | string {
  if (!Array.isArray(raw)) return 'apps must be a list of app ids';
  const ids = [...new Set(raw)];
  if (ids.length > ROUTINE_LIMITS.APPS_MAX) return `a routine reads at most ${ROUTINE_LIMITS.APPS_MAX} apps`;
  const found = ids.map((id) => services.find((s) => s.id === id));
  if (found.some((s) => !s)) return 'apps must be ids of apps your owner gave you';
  if (new Set(found.map((s) => serviceVendor(s!))).size > 1) return 'one routine reads the apps of one vendor only: make one routine for each';
  return ids as string[];
}

const PAUSE_REASONS: readonly RoutinePauseReason[] = ['bot', 'owner', 'stop', 'park', 'off', 'refused', 'files', 'web'];
export const FILES_STOPS: Readonly<Record<RoutineFilesStop, string>> = {
  disconnected: 'Its folder is not connected to the bot any more.',
  switched_off: 'The bot\'s file tools are switched off.',
  many: 'Its folder holds more names than wmux watches (20,000).',
  newer: 'A newer version of wmux keeps the list of its files, and this one does not write over it.',
};
export const FILES_MAY = 'In a run it reads only that folder, sees the names in your other connected folders, writes only to you in your 1:1 chat, and changes nothing there without your approval.';
export const PAGE_MAY = 'wmux opens the page by itself, without signing in, and wakes the bot only when something is new. In such a run the bot has read outside text: it reads the web and its chats, writes only to you in your 1:1, and starts, sets up or changes nothing.';
const PAGE_WEB_OFF = 'The bot may not use the web any more, so its page is not looked at.';
/** Something else than the clock starts it, in the 1:1 with the owner. */
const isWatched = (s: RoutineSchedule): boolean => s.kind === 'files' || s.kind === 'page';
const DONE_REASONS: readonly RoutineDoneReason[] = ['fired', 'missed'];
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** An ISO 8601 date and time (seconds optional; no offset = local time). */
const ISO_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/;

// ── Schedules (pure) ───────────────────────────────────────────────────────

/** A schedule as given, or why it is not one. `minIntervalMs` is
 *  ROUTINE_LIMITS.MIN_INTERVAL_MS outside tests. With `now`, a one-time
 *  routine's time must lie ahead of it (at most ONCE_MAX_AHEAD_MS); a stored
 *  one is read without it. Pure. */
export function parseSchedule(raw: unknown, minIntervalMs: number = ROUTINE_LIMITS.MIN_INTERVAL_MS, now?: number): RoutineSchedule | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'schedule is required';
  const r = raw as Record<string, unknown>;
  if (r.kind === 'interval') {
    const every = r.everyMs;
    if (typeof every !== 'number' || !Number.isSafeInteger(every)) return 'everyMs must be a whole number of milliseconds';
    if (every < minIntervalMs) return `a routine runs at most every ${Math.round(minIntervalMs / 60_000)} minutes`;
    if (every > ROUTINE_MAX_INTERVAL_MS) return 'a routine runs at least every 30 days';
    return { kind: 'interval', everyMs: every };
  }
  if (r.kind === 'daily') {
    const { hour, minute } = r;
    if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23) return 'hour must be 0..23';
    if (typeof minute !== 'number' || !Number.isInteger(minute) || minute < 0 || minute > 59) return 'minute must be 0..59';
    if (r.weekdays === undefined) return { kind: 'daily', hour, minute };
    if (!Array.isArray(r.weekdays) || r.weekdays.length === 0 || r.weekdays.length > 7) return 'weekdays must list 1..7 days';
    if (!r.weekdays.every((d) => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6)) return 'weekdays are 0 (Sunday) .. 6';
    const weekdays = [...new Set(r.weekdays as number[])].sort((a, b) => a - b);
    return weekdays.length === 7 ? { kind: 'daily', hour, minute } : { kind: 'daily', hour, minute, weekdays };
  }
  if (r.kind === 'monthly') {
    const { day, hour, minute } = r;
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 31) return 'day must be 1..31 (31 is the last day of every month)';
    if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23) return 'hour must be 0..23';
    if (typeof minute !== 'number' || !Number.isInteger(minute) || minute < 0 || minute > 59) return 'minute must be 0..59';
    if (r.weekdays !== undefined) return 'a monthly routine has a day of the month and no weekdays';
    return { kind: 'monthly', day, hour, minute };
  }
  if (r.kind === 'once') {
    const at = typeof r.at === 'string' && ISO_AT_RE.test(r.at) ? Date.parse(r.at) : r.at;
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return 'at must be an ISO 8601 date and time, e.g. 2026-10-23T09:00 (local) or 2026-10-23T09:00+09:00';
    if (now !== undefined && at <= now) return 'at must be in the future';
    if (now !== undefined && at > now + ROUTINE_LIMITS.ONCE_MAX_AHEAD_MS) return 'at must be at most a year ahead';
    return { kind: 'once', at };
  }
  if (r.kind === 'files') {
    if (typeof r.folder !== 'string' || !path.isAbsolute(r.folder) || r.folder.length > 1_000 || r.folder.includes('\0')) return 'folder must be the whole path of a connected folder';
    if (r.endings === undefined) return { kind: 'files', folder: r.folder };
    if (!Array.isArray(r.endings) || r.endings.length === 0 || r.endings.length > 20 || !r.endings.every((e) => typeof e === 'string' && /^[a-z0-9]{1,12}$/i.test(e))) return 'endings lists 1..20 file endings, as pdf';
    return { kind: 'files', folder: r.folder, endings: [...new Set((r.endings as string[]).map((e) => e.toLowerCase()))] };
  }
  if (r.kind === 'page') {
    const url = webAddress(r.url);
    if (!url) return 'url must be the https address of a public page (no port, no user name)';
    const every = r.everyMs;
    if (typeof every !== 'number' || !Number.isSafeInteger(every)) return 'everyMs must be a whole number of milliseconds';
    if (every < minIntervalMs) return `a page is looked at at most every ${Math.round(minIntervalMs / 60_000)} minutes`;
    if (every > ROUTINE_MAX_INTERVAL_MS) return 'a page is looked at at least every 30 days';
    if ([r.part, r.word].some((w) => typeof w === 'string' && hasHiddenText(w))) return 'part and word are words as they stand on the page, with no characters that do not show';
    const words = (v: unknown): string | undefined => (v === undefined ? undefined : oneLine(v, ROUTINE_LIMITS.PAGE_WORDS_MAX + 1));
    const [part, word] = [words(r.part), words(r.word)];
    if ([part, word].some((w) => w === '' || (w ?? '').length > ROUTINE_LIMITS.PAGE_WORDS_MAX)) return `part and word are words that stand on the page (one line, at most ${ROUTINE_LIMITS.PAGE_WORDS_MAX} characters)`;
    if (part !== undefined && word !== undefined) return 'a page is watched for a part or for a word, not for both';
    if (r.gone !== undefined && (r.gone !== true || word === undefined)) return 'gone goes with word: true when the word is to go from the page';
    return { kind: 'page', url, everyMs: every, ...(part !== undefined ? { part } : {}), ...(word !== undefined ? { word } : {}), ...(r.gone === true ? { gone: true as const } : {}) };
  }
  return 'schedule.kind must be interval, daily or once';
}

/** Quiet hours as given (absent: undefined), or why they are not. Pure. */
export function parseQuietHours(raw: unknown): RoutineQuietHours | undefined | string {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'quietHours must be { start, end }';
  const { start, end } = raw as Record<string, unknown>;
  if (typeof start !== 'string' || !HHMM_RE.test(start) || typeof end !== 'string' || !HHMM_RE.test(end)) return 'quietHours start and end are HH:MM (00:00..23:59)';
  if (start === end) return 'quietHours start and end must differ';
  return { start, end };
}

function minuteOfDay(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

/** `at` falls inside the window (local time; start inclusive, end
 *  exclusive; start after end wraps past midnight). Pure. */
export function inQuietHours(q: RoutineQuietHours, at: number): boolean {
  const d = new Date(at);
  const m = d.getHours() * 60 + d.getMinutes();
  const start = minuteOfDay(q.start);
  const end = minuteOfDay(q.end);
  return start < end ? m >= start && m < end : m >= start || m < end;
}

function dailyAt(base: number, dayOffset: number, s: Extract<RoutineSchedule, { kind: 'daily' }>): number {
  const d = new Date(base);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, s.hour, s.minute, 0, 0).getTime();
}

function dayAllowed(at: number, s: Extract<RoutineSchedule, { kind: 'daily' }>): boolean {
  return !s.weekdays || s.weekdays.includes(new Date(at).getDay());
}

/** A schedule with times of its own. */
type Timed = Exclude<RoutineSchedule, { kind: 'files' | 'page' }>;
const isTimed = (s: RoutineSchedule): s is Timed => s.kind !== 'files' && s.kind !== 'page';
type Monthly = Extract<RoutineSchedule, { kind: 'monthly' }>;

/** Its slot in the month `offset` months from the one `base` is in. */
function monthlyAt(base: number, offset: number, s: Monthly): number {
  const d = new Date(base);
  const last = new Date(d.getFullYear(), d.getMonth() + offset + 1, 0).getDate();
  return new Date(d.getFullYear(), d.getMonth() + offset, Math.min(s.day, last), s.hour, s.minute, 0, 0).getTime();
}

/** The slot here that `at`, a slot worked out in any time zone, stands for:
 *  zones are about a day apart at most, slots four weeks at least. Pure. */
export function nearestMonthly(s: Monthly, at: number): number {
  return [-1, 0, 1].map((i) => monthlyAt(at, i, s)).reduce((a, b) => (Math.abs(b - at) < Math.abs(a - at) ? b : a));
}

/** The first slot strictly after `after` (local time for a daily or monthly
 *  one). A one-time routine has one slot, its time, past or not. Pure. */
export function nextSlot(s: Timed, after: number): number {
  if (s.kind === 'interval') return after + s.everyMs;
  if (s.kind === 'once') return s.at;
  if (s.kind === 'monthly') return monthlyAt(after, 0, s) > after ? monthlyAt(after, 0, s) : monthlyAt(after, 1, s);
  for (let i = 0; i <= 8; i++) {
    const at = dailyAt(after, i, s);
    if (at > after && dayAllowed(at, s)) return at;
  }
  return after + 24 * 3_600_000;
}

/** The latest slot at or before `now` of a routine due at `dueAt` (≤ now):
 *  the one slot a run of missed slots fires. Pure. */
export function latestSlot(s: Timed, dueAt: number, now: number): number {
  if (now <= dueAt || s.kind === 'once') return dueAt;
  if (s.kind === 'interval') return dueAt + Math.floor((now - dueAt) / s.everyMs) * s.everyMs;
  if (s.kind === 'monthly') return [0, -1].map((i) => monthlyAt(now, i, s)).find((at) => at <= now && at >= dueAt) ?? dueAt;
  for (let i = 0; i <= 8; i++) {
    const at = dailyAt(now, -i, s);
    if (at <= now && at >= dueAt && dayAllowed(at, s)) return at;
  }
  return dueAt;
}

/** When it is due next, as a field: a `files` or `page` one never is. */
const dueAfter = (s: RoutineSchedule, after: number): { nextDueAt?: number; dueDay?: string } => (isTimed(s) ? dueOn(s, nextSlot(s, after)) : {});
/** The day of a daily slot that an older build kept without one. It was due at
 *  its local time, so that time tells how far from UTC it was worked out: here,
 *  if it is that time here, else between 10 hours west and 14 east of it. */
function dayMeant(at: number, s: Extract<RoutineSchedule, { kind: 'daily' }>): string {
  const d = new Date(at);
  if (d.getHours() === s.hour && d.getMinutes() === s.minute) return localDay(at);
  const ahead = s.hour * 60 + s.minute - d.getUTCHours() * 60 - d.getUTCMinutes();
  return new Date(at + (((ahead + 600 + 1440) % 1440) - 600) * 60_000).toISOString().slice(0, 10);
}
const dueOn = (s: Timed, at: number): { nextDueAt: number; dueDay?: string } => ({ nextDueAt: at, ...(s.kind === 'daily' ? { dueDay: localDay(at) } : {}) });

/** Whether it stands in routines-more.json: 4.21.0 does not know its kind. */
const isMore = (s: RoutineSchedule): boolean => !['interval', 'daily', 'once', 'files'].includes(s.kind);
const KINDS: readonly RoutineSchedule['kind'][] = ['interval', 'daily', 'monthly', 'once', 'files', 'page'];

/** An entry of a file whose kind of schedule this build does not know. */
function isNewer(raw: unknown): raw is Record<string, unknown> & { id: string; botId: string } {
  const r = raw as { id?: unknown; botId?: unknown; schedule?: { kind?: unknown } | null } | null;
  return typeof r?.id === 'string' && ROUTINE_ID_RE.test(r.id) && typeof r.botId === 'string' && typeof r.schedule?.kind === 'string' && !(KINDS as readonly string[]).includes(r.schedule.kind);
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "2027-01-01 at 09:00". */
function dayAndTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} at ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function everyLabel(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min % 60 === 0 && min >= 60 ? `every ${min / 60} h` : `every ${min} min`;
}

/** The schedule in a few words, e.g. "every 60 min", "daily at 09:00". Pure. */
export function scheduleLabel(s: RoutineSchedule): string {
  if (s.kind === 'interval') return everyLabel(s.everyMs);
  if (s.kind === 'page') {
    const what = s.part !== undefined ? `the part from ${JSON.stringify(s.part)} on changes` : s.word === undefined ? 'something new is' : `${JSON.stringify(s.word)} ${s.gone ? 'is gone from' : 'comes'}`;
    return `when ${what}${s.gone ? '' : ' on'} ${s.url}, looked at ${everyLabel(s.everyMs)}`;
  }
  if (s.kind === 'once') return `once on ${dayAndTime(s.at)}`;
  if (s.kind === 'files') return `when new ${s.endings ? `${s.endings.join(', ')} ` : ''}files come into ${s.folder}`;
  const hhmm = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
  if (s.kind === 'monthly') return `monthly on ${s.day === 31 ? 'the last day' : `day ${s.day}${s.day > 28 ? ' (or the last day)' : ''}`} at ${hhmm}`;
  return s.weekdays ? `${s.weekdays.map((d) => WEEKDAY[d]).join(', ')} at ${hhmm}` : `daily at ${hhmm}`;
}

function textField(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/\r\n?/g, '\n').trim();
  if (t.length === 0 || t.length > max) return null;
  return /[\p{Cc}\u2028\u2029]/u.test(t.replace(/[\n\t]/g, ' ')) ? null : t;
}

function parseStored(raw: unknown): StoredRoutine | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !ROUTINE_ID_RE.test(r.id)) return null;
  if (typeof r.botId !== 'string' || typeof r.workspaceId !== 'string' || !r.botId || !r.workspaceId) return null;
  const title = oneLine(r.title, ROUTINE_LIMITS.TITLE_MAX);
  const prompt = textField(r.prompt, ROUTINE_LIMITS.PROMPT_MAX);
  // A stored schedule is held to the floor of its time, not today's.
  const schedule = parseSchedule(r.schedule, 1);
  const quietHours = parseQuietHours(r.quietHours);
  if (!title || !prompt || typeof schedule === 'string' || typeof quietHours === 'string') return null;
  if (r.state !== 'active' && r.state !== 'paused' && r.state !== 'done') return null;
  for (const k of ['createdAt', 'updatedAt'] as const) if (!Number.isSafeInteger(r[k])) return null;
  const threadId = r.threadId === undefined ? undefined : parseThreadId(r.threadId) ?? undefined;
  const p = r.paused as { reason?: unknown; at?: unknown; stays?: unknown; files?: unknown } | undefined;
  const paused = r.state === 'paused' && p && PAUSE_REASONS.includes(p.reason as RoutinePauseReason) && Number.isSafeInteger(p.at)
    ? { reason: p.reason as RoutinePauseReason, at: p.at as number, ...(p.reason === 'stop' && p.stays === true ? { stays: true as const } : {}), ...(p.reason === 'files' && typeof p.files === 'string' && p.files in FILES_STOPS ? { files: p.files as RoutineFilesStop } : {}) }
    : r.state === 'paused' ? { reason: 'owner' as const, at: r.updatedAt as number } : undefined;
  const d = r.done as { reason?: unknown; at?: unknown } | undefined;
  const done = r.state === 'done' && d && DONE_REASONS.includes(d.reason as RoutineDoneReason) && Number.isSafeInteger(d.at)
    ? { reason: d.reason as RoutineDoneReason, at: d.at as number }
    : r.state === 'done' ? { reason: 'missed' as const, at: r.updatedAt as number } : undefined;
  const web = parseOwnerAddresses(r.web);
  // Kept as they are, also those that cannot be read (a changed file, an app
  // this build does not know): the run then says so. Without any the bot would
  // be woken, which is not what was set up.
  const listed = Array.isArray(r.apps) ? r.apps.filter((x): x is string => typeof x === 'string').slice(0, ROUTINE_LIMITS.APPS_MAX) : [];
  const apps = r.apps === undefined || (Array.isArray(r.apps) && r.apps.length === 0) ? undefined : listed.length > 0 ? listed : ['unknown'];
  const last = r.lastRun as { at?: unknown; ended?: unknown } | undefined;
  return {
    id: r.id,
    botId: r.botId,
    workspaceId: r.workspaceId,
    title,
    prompt,
    schedule,
    ...(quietHours ? { quietHours } : {}),
    ...(apps?.length ? { threadId: dmThreadId(r.botId) } : threadId ? { threadId } : {}),
    state: r.state,
    ...(paused ? { paused } : {}),
    ...(done ? { done } : {}),
    createdAt: r.createdAt as number,
    updatedAt: r.updatedAt as number,
    ...(Number.isSafeInteger(r.lastFiredAt) ? { lastFiredAt: r.lastFiredAt as number } : {}),
    ...((r.state === 'active' ? isTimed(schedule) : schedule.kind === 'monthly' && paused?.reason === 'park') && Number.isSafeInteger(r.nextDueAt) ? { ...(isTimed(schedule) ? { nextDueAt: r.nextDueAt as number } : {}), ...(schedule.kind === 'daily' ? { dueDay: typeof r.dueDay === 'string' && /^\d{4}-\d\d-\d\d$/.test(r.dueDay) ? r.dueDay : dayMeant(r.nextDueAt as number, schedule) } : {}) } : {}),
    ...(isClientId(r.clientRoutineId) ? { clientRoutineId: r.clientRoutineId } : {}),
    ...(r.author === 'owner' ? { author: 'owner' as const } : {}),
    ...(web ? { web } : {}),
    ...(apps?.length ? { apps } : {}),
    ...(last && Number.isSafeInteger(last.at) && (last.ended === 'report' || last.ended === 'nothing' || last.ended === 'failed') ? { lastRun: { at: last.at as number, ended: last.ended } } : {}),
    ...(Number.isSafeInteger(r.openRun) ? { openRun: r.openRun as number } : {}),
    ...(Number.isSafeInteger(r.owed) ? { owed: r.owed as number } : {}),
    ...(r.trouble === true ? { trouble: true as const } : {}),
    ...(parseThreadId(r.movedFrom) ? { movedFrom: r.movedFrom as ThreadId } : {}),
    ...(Number.isSafeInteger(r.moves) ? { moves: r.moves as number } : {}),
  };
}

function publicCopy(r: StoredRoutine): BotRoutine {
  const out: StoredRoutine = {
    ...r,
    schedule: { ...r.schedule } as RoutineSchedule,
    ...(r.quietHours ? { quietHours: { ...r.quietHours } } : {}),
    ...(r.paused ? { paused: { ...r.paused } } : {}),
    ...(r.done ? { done: { ...r.done } } : {}),
    ...(r.web ? { web: { hosts: [...r.web.hosts], urls: [...r.web.urls], ...(r.web.own ? { own: [...r.web.own] } : {}) } } : {}),
    ...(r.apps ? { apps: [...r.apps] } : {}),
    ...(r.lastRun ? { lastRun: { ...r.lastRun } } : {}),
  };
  delete out.clientRoutineId;
  delete out.openRun;
  delete out.dueDay;
  delete out.owed;
  delete out.trouble;
  delete out.movedFrom;
  delete out.moves;
  return out;
}

// ── Store ──────────────────────────────────────────────────────────────────

/** The caller of a routine change: a bot (its binding) or the owner. */
export type RoutineActor = { kind: 'bot'; botId: string; workspaceId: string } | { kind: 'owner' };

export type PageSchedule = Extract<RoutineSchedule, { kind: 'page' }>;

export interface RoutineStoreDeps {
  file: string;
  now?: () => number;
  /** Shortest interval accepted (ROUTINE_LIMITS.MIN_INTERVAL_MS). */
  minIntervalMs?: number;
  /** Why new files in `folder` cannot start a routine of this bot, or null.
   *  Absent: no such routine is made. */
  filesFolder?: (botId: string, folder: string) => string | null;
  /** Told after every change (fileWatch.ts). `startMissed`: hand over what came
   *  while nobody looked; how many. */
  watch?: { changed: () => void; counts: (routineId: string) => BotRoutine['files']; startMissed: (routineId: string) => number };
  /** Why a change of that page cannot start a routine of this bot, or null.
   *  Absent: no such routine is made. */
  pageRefusal?: (botId: string, s: PageSchedule) => string | null;
  /** The watch of the pages (pageWatch.ts). */
  page?: Pick<PageWatch, 'changed' | 'view' | 'lookNow'>;
  bots: () => Pick<BotDirectoryApi, 'get'> | null;
  /** Where a routine's wake is queued; `list` and `drop` let a pause take
   *  back a wake that is still waiting. */
  wakes: () => (WakeSinkApi & Partial<Pick<WakeQueue, 'list' | 'drop'>>) | null;
  factLog: () => Pick<FactLogApi, 'append'> | null;
  /** get and setState: Run again from a "Couldn't start" card (runAgainFromCard). */
  rooms: () => (Pick<RoomWriter, 'append'> & Partial<Pick<RoomWriter, 'get' | 'setState' | 'post' | 'find'>>) | null;
  /** The card a bot's routine card answers now: the owner message its
   *  running wake is about, when in that room and thread (wakeReplyTo).
   *  Missing: none. */
  replyTo?: (botId: string, workspaceId: string, threadId: ThreadId) => string | undefined;
  /** Why the bot may not post in this thread now (botThreadRefusal): it is not
   *  in that group chat, the group chat was deleted, or else. Null, or
   *  missing: it may. */
  closedThread?: (bot: Pick<BotProfile, 'id' | 'workspaceId'>, threadId: ThreadId) => keyof typeof ROUTINE_MOVED | null;
  /** The connected folders a routine's words come from (rememberedTexts.ts). */
  foldersOf?: (r: Pick<BotRoutine, 'botId' | 'title' | 'prompt' | 'schedule'>) => string[] | null;
  /** "Run bots" is on. */
  factoryEnabled: () => boolean;
  /** Runs those that read apps. Missing: none is set, and none runs. */
  apps?: () => AppRoutineRunner | null;
  /** Why the bot cannot have these apps in a routine now, or null. */
  appsProblem?: (botId: string, apps: readonly string[]) => string | null;
  /** Told after every change, for the renderer (BOT_EVENT). */
  emit?: (payload: BotEventPayload) => void;
  newId?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (msg: string) => void;
}

const RUN_NOT_QUEUED = 'the run was not queued';
/** A report cut short by a quit is brought at the next start within this. */
const OPEN_RUN_MS = 24 * 3_600_000;

/** "Google Calendar, Gmail". Pure. */
export function routineAppNames(ids: readonly string[], services: readonly ConnectorService[] = CONNECTOR_SERVICES): string {
  return ids.map((id) => services.find((s) => s.id === id)?.name ?? id).join(', ');
}

export class RoutineStore {
  private routines: StoredRoutine[] = [];
  private readonly persister: FilePersister;
  /** Of routines-more.json. */
  private readonly morePersister: FilePersister;
  /** That file is there, or was written. */
  private moreThere = false;
  /** Why it is not written: it could not be read, or is a newer wmux's. */
  private moreOff: string | null = null;
  /** Entries of a kind this build does not know, as they stand, and where. */
  private unknown: Array<{ raw: Record<string, unknown> & { id: string; botId: string }; more: boolean }> = [];
  /** Routines whose schedule changed between the files, as the file they leave
   *  has them, until the other one is written. */
  private readonly leaving = new Map<string, { was: StoredRoutine; more: boolean }>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly log: (msg: string) => void;
  private timer: unknown = null;
  /** One-time routines whose slot met a full queue this tick: their
   *  "Couldn't start" card stands in for "Routine missed". */
  private readonly notStarted = new Set<string>();
  /** The one-time routine whose slot tick() is firing now, if any. */
  private firing: string | null = null;
  private running = false;
  /** The routine a "Couldn't start" card is running again right now: its
   *  refusal is answered to the click, not with another card. */
  private cardRetry: string | null = null;

  constructor(private readonly deps: RoutineStoreDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => `r-${randomBytes(8).toString('hex')}`);
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.log = deps.log ?? ((m) => console.warn(`[factory] routines: ${m}`));
    this.persister = createFilePersister(deps.file, () => ({ version: ROUTINES_VERSION, routines: this.rowsOf(false) }));
    this.morePersister = createFilePersister(this.moreFile(), () => ({ version: ROUTINES_VERSION, routines: this.rowsOf(true) }));
  }

  /** Read the file (missing → empty). Throws on another version. */
  load(): void {
    const raw = readVersionedFile(this.deps.file, ROUTINES_VERSION);
    const list = raw && Array.isArray(raw.routines) ? raw.routines : [];
    const found = new Map<string, { r: StoredRoutine | null; raw: unknown; at: number; more: boolean }>();
    for (const [more, entries] of [[false, list], [true, this.readMore()]] as const) {
      for (const entry of entries) {
        const r = parseStored(entry);
        if (!r && !isNewer(entry)) continue;
        const { id, updatedAt } = entry as { id: string; updatedAt?: unknown };
        const at = Number(updatedAt) || 0;
        const had = found.get(id);
        // In both files: wmux ended while it moved, and the newer one counts.
        if (!had || (had.more !== more && at > had.at)) found.set(id, { r, raw: entry, at, more });
      }
    }
    this.routines = [];
    this.unknown = [];
    this.leaving.clear();
    for (const { r, raw: entry, more } of found.values()) {
      if (!r) {
        if (isNewer(entry)) this.unknown.push({ raw: entry, more });
        continue;
      }
      if (expired(r, this.now())) continue;
      // An active routine always has a due time.
      if (r.state === 'active' && r.nextDueAt === undefined) Object.assign(r, dueAfter(r.schedule, this.now()));
      this.toLocal(r);
      // It stood in the other file: there it stays until this one has it.
      if (isMore(r.schedule) !== more && !(isMore(r.schedule) && this.moreOff !== null)) this.leaving.set(r.id, { was: { ...r }, more });
      this.routines.push(r);
    }
  }

  private moreFile(): string {
    return path.join(path.dirname(this.deps.file), ROUTINES_MORE_FILENAME);
  }

  /** The entries of routines-more.json. One that cannot be read stops only the
   *  kinds that stand there, and is not written over. */
  private readMore(): unknown[] {
    this.moreOff = null;
    try {
      const raw = readVersionedFile(this.moreFile(), ROUTINES_VERSION);
      this.moreThere = raw !== null;
      return raw && Array.isArray(raw.routines) ? raw.routines : [];
    } catch (err) {
      this.moreOff = String(err);
      this.log(`${ROUTINES_MORE_FILENAME} not loaded: ${this.moreOff}`);
      return [];
    }
  }

  /** What belongs in one of the two files now. */
  private rowsOf(more: boolean): unknown[] {
    const here = this.routines.filter((r) => isMore(r.schedule) === more);
    const left = [...this.leaving.values()].filter((l) => l.more === more && !here.some((r) => r.id === l.was.id));
    return [...here, ...left.map((l) => l.was), ...this.unknown.filter((u) => u.more === more).map((u) => u.raw)];
  }

  private async save(): Promise<void> {
    const write = (): Promise<unknown> => {
      const writes = [this.persister.schedule()];
      if (this.moreOff === null && (this.moreThere || this.rowsOf(true).length > 0)) {
        this.moreThere = true;
        writes.push(this.morePersister.schedule());
      }
      return Promise.all(writes);
    };
    const moved = [...this.leaving];
    await write();
    if (moved.length === 0) return;
    for (const [id, l] of moved) if (this.leaving.get(id) === l) this.leaving.delete(id);
    await write();
  }

  /** The next slot of a daily one, and of a monthly one that is still to come, is
   *  at the local time here, also when it was worked out in another time zone.
   *  Returns whether it moved. */
  private toLocal(r: StoredRoutine): boolean {
    const { schedule } = r;
    if (r.nextDueAt === undefined) return false;
    let at = r.nextDueAt;
    if (schedule.kind === 'daily' && r.dueDay) at = dailyAt(new Date(`${r.dueDay}T12:00`).getTime(), 0, schedule);
    else if (schedule.kind === 'monthly' && r.nextDueAt > this.now()) at = nearestMonthly(schedule, r.nextDueAt);
    if (at === r.nextDueAt) return false;
    r.nextDueAt = at;
    return true;
  }

  /** Start the timer: a slot missed while the app was closed fires on the
   *  first look. */
  start(): void {
    this.running = true;
    this.resumeOpen();
    this.arm();
  }

  /** The runs a quit cut short, once what runs them is up. */
  private resumeOpen(): void {
    const runner = this.deps.apps?.();
    if (!runner) return;
    // A report that a quit cut short is brought now, once; an old one is not.
    for (const r of this.routines) {
      const slot = r.openRun;
      if (slot === undefined || runner.isRunning(r.id)) continue;
      const bot = this.botOf(r.botId);
      const monthly = this.slotOf(r, slot) !== undefined;
      const most = monthly ? MONTHLY_GRACE_MS : OPEN_RUN_MS;
      // Its month's run waits for its bot, as a slot does (held).
      if (monthly && r.state === 'active' && this.now() - slot <= most && !(bot && this.canRun(bot))) continue;
      if (r.state === 'paused' || this.now() - slot > most || !bot || !this.canRun(bot) || !runner.run(publicCopy(r), slot, false)) {
        delete r.openRun;
        // The next one is a month away.
        if (monthly) {
          this.card(r, { kind: 'system' }, 'Routine missed');
          this.changed([r.botId]);
        }
        // Its one run is gone, and no later slot brings it.
        if (r.state === 'done') {
          r.done = { reason: 'missed', at: this.now() };
          this.card(r, { kind: 'system' }, 'Routine missed');
          this.changed([r.botId]);
        }
      }
    }
  }

  /** How a run of a routine with apps ended (appRoutines.ts). Returns whether
   *  the owner is to be told of a failure: once, until a report came again. */
  appRunEnded(routineId: string, ended: AppRunEnd): boolean {
    const r = this.routines.find((x) => x.id === routineId);
    if (!r) return false;
    const slot = this.slotOf(r, r.openRun);
    if (ended === 'failed' && slot !== undefined) r.owed = slot;
    delete r.openRun;
    const tell = ended === 'failed' && !r.trouble;
    if (ended !== 'stopped') {
      r.lastRun = { at: this.now(), ended: ended === 'part' ? 'report' : ended };
      if (ended === 'failed') r.trouble = true;
      // The app that is missing is still to be told of only once.
      else if (ended !== 'part') delete r.trouble;
    }
    this.changed([r.botId]);
    return tell;
  }

  /** The owner takes one app from a routine. Its last one: pause or delete it. */
  dropApp(botId: string, routineId: unknown, app: unknown): RoutineResult {
    const r = this.routines.find((x) => x.id === routineId);
    if (!r?.apps || r.botId !== botId || !r.apps.includes(app as string)) return { ok: false, code: 'not_found', message: 'this routine does not read that app' };
    if (r.apps.length === 1) return bad('it reads only this app; pause or delete the routine instead');
    r.apps = r.apps.filter((x) => x !== app);
    r.updatedAt = this.now();
    const slot = r.openRun;
    const cut = this.dropQueued(r) > 0;
    this.card(r, { kind: 'human' }, 'Routine changed');
    // The report that was on its way comes from the others.
    const bot = this.botOf(r.botId);
    if (cut && slot !== undefined && bot && this.canRun(bot)) this.fire(r, bot, slot);
    this.changed([r.botId]);
    return { ok: true, routine: publicCopy(r) };
  }

  dispose(): void {
    this.running = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  flush(): Promise<void> {
    return this.save();
  }

  private changed(botIds: Iterable<string>): void {
    void this.save().catch((err) => this.log(`routines write failed: ${String(err)}`));
    for (const botId of new Set(botIds)) {
      try {
        this.deps.emit?.({ type: 'routines-changed', botId });
      } catch {
        /* a listener never breaks the store */
      }
    }
    this.arm();
    this.deps.watch?.changed();
    this.deps.page?.changed();
  }

  /** What is said of a `files` or `page` routine of this bot is another now. */
  filesCounted(botId: string): void {
    try {
      this.deps.emit?.({ type: 'routines-changed', botId });
    } catch {
      /* a listener never breaks the store */
    }
  }

  /** For a reader: a copy, with how the watch of a `files` or `page` one stands. */
  private shown(r: StoredRoutine): BotRoutine {
    const files = r.schedule.kind === 'files' ? this.deps.watch?.counts(r.id) : undefined;
    const page = r.schedule.kind === 'page' ? this.deps.page?.view(r.id) : undefined;
    return { ...publicCopy(r), ...(files ? { files } : {}), ...(page ? { page } : {}) };
  }

  /** Every routine that a page starts, for its watch. */
  pages(): WatchedPage[] {
    return this.routines.flatMap(({ id, botId, schedule: s, quietHours, state }) => {
      if (s.kind !== 'page') return [];
      const { kind: _kind, ...rule } = s;
      return [{ id, botId, rule, active: state === 'active', ...(quietHours ? { quietHours } : {}) }];
    });
  }

  /** The ids of those a newer wmux made; null while the file they are kept in
   *  cannot be read. */
  newerIds(): ReadonlySet<string> | null {
    return this.moreOff !== null ? null : new Set(this.unknown.map((u) => u.raw.id));
  }

  // ── reads ──

  /** Every routine, or one bot's, oldest first (copies). */
  list(botId?: string): BotRoutine[] {
    return this.routines.filter((r) => botId === undefined || r.botId === botId).map((r) => this.shown(r));
  }

  /** How many routines (of one bot) a newer wmux made that this one does not
   *  know: kept, neither run nor listed. */
  newer(botId?: string): number {
    return this.unknown.filter((u) => botId === undefined || u.raw.botId === botId).length;
  }

  /** routines-more.json could not be read: the routines there do not run. */
  unread(): boolean {
    return this.moreOff !== null;
  }

  /** The words of every routine kept of a bot, also of those it does not know.
   *  Throws while some cannot be read: none may be taken for gone then. */
  textsOf(botId: string): string[] {
    if (this.moreOff !== null) throw new Error(`${ROUTINES_MORE_FILENAME} is not read`);
    const unknown = this.unknown.filter((u) => u.raw.botId === botId).flatMap((u) => [u.raw.title, u.raw.prompt]);
    return [...this.routines.filter((r) => r.botId === botId).flatMap(routineTexts), ...unknown.filter((x): x is string => typeof x === 'string')];
  }

  /** The bot's routines made in these wakes, or by approving these requests. */
  madeIn(botId: string, wakeIds: ReadonlySet<string>, requestIds: ReadonlySet<string>): BotRoutine[] {
    return this.routines.filter((r) => {
      const m = /^(?:wake:(.+):r[0-9]+|approval:(.+))$/.exec(r.clientRoutineId ?? '');
      return r.botId === botId && !!m && (m[1] ? wakeIds.has(m[1]) : requestIds.has(m[2]));
    }).map(publicCopy);
  }

  get(routineId: string): BotRoutine | null {
    const r = this.routines.find((x) => x.id === routineId);
    return r ? this.shown(r) : null;
  }

  // ── writes ──

  /** set's checks of a new routine's fields as of now, without saving it:
   *  the fields as set would store them, or why not (the bot's cap too). */
  check(bot: { botId: string }, params: RoutineSetParams): { ok: true; fields: RoutineFields } | Extract<RoutineResult, { ok: false }> {
    const f = this.fields(bot.botId, params);
    if (!f.ok) return f;
    return this.atCap(bot.botId) ? tooMany() : f;
  }

  /** `had`: the routine that is changed; what the call does not name of its
   *  apps and its thread stays. */
  private fields(botId: string, params: RoutineSetParams, had?: Pick<StoredRoutine, 'apps' | 'threadId'>, fresh = params?.routineId === undefined): { ok: true; fields: RoutineFields } | Extract<RoutineResult, { ok: false }> {
    const p = (params ?? {}) as Partial<RoutineSetParams>;
    const title = oneLine(p.title, ROUTINE_LIMITS.TITLE_MAX);
    if (!title) return bad(`title is required (one line, at most ${ROUTINE_LIMITS.TITLE_MAX} characters)`);
    const prompt = textField(p.prompt, ROUTINE_LIMITS.PROMPT_MAX);
    if (!prompt) return bad(`prompt is required (at most ${ROUTINE_LIMITS.PROMPT_MAX} characters)`);
    const schedule = parseSchedule(p.schedule, this.deps.minIntervalMs ?? ROUTINE_LIMITS.MIN_INTERVAL_MS, this.now());
    if (typeof schedule === 'string') return bad(schedule);
    if (isMore(schedule) && this.moreOff !== null) return { ok: false, code: 'not_started', message: `wmux cannot read the file this kind of routine is kept in (factory/${ROUTINES_MORE_FILENAME}), or a newer wmux wrote it, so none is saved` };
    if (schedule.kind === 'files') {
      const why = this.deps.filesFolder ? this.deps.filesFolder(botId, schedule.folder) : 'schedule.kind must be interval, daily or once';
      if (why !== null) return bad(why);
    }
    if (schedule.kind === 'page') {
      const why = this.deps.pageRefusal ? this.deps.pageRefusal(botId, schedule) : 'schedule.kind must be interval, daily or once';
      if (why !== null) return bad(why);
    }
    const quietHours = parseQuietHours(p.quietHours);
    if (typeof quietHours === 'string') return bad(quietHours);
    const threadId = p.threadId === undefined ? had?.threadId : parseThreadId(p.threadId);
    if (threadId === null) return bad('threadId is not a thread id');
    const apps = parseRoutineApps(p.apps ?? had?.apps ?? []);
    if (typeof apps === 'string') return bad(apps);
    if (apps.length > 0) {
      // New files wake the bot, and a report from the apps never does.
      if (schedule.kind === 'files') return bad('a routine that new files start reads no app: make two routines');
      if (schedule.kind === 'page') return bad('a routine that a changed page starts reads no app: make two routines');
      const problem = this.deps.appsProblem ? this.deps.appsProblem(botId, apps) : 'apps are not running yet';
      if (problem) return bad(problem);
      // A shorter one is a live check's (routineMinIntervalMs).
      const { minIntervalMs: min } = this.deps;
      const floor = min !== undefined && min < ROUTINE_LIMITS.MIN_INTERVAL_MS ? min : ROUTINE_LIMITS.MIN_APPS_INTERVAL_MS;
      if (schedule.kind === 'interval' && schedule.everyMs < floor) return bad('a routine that reads apps runs at most once an hour');
      const named = ownerAddresses(`${title}\n${prompt}`);
      if (named.urls.length > 0) return bad('a routine that reads apps opens no web address: make another routine for the web');
      // The report is the owner's alone.
      return { ok: true, fields: { title, prompt, schedule, ...(quietHours ? { quietHours } : {}), threadId: dmThreadId(botId), apps } };
    }
    // A page's report is the owner's alone too (threadOf). Nor is one kept in
    // General while that is a group chat its bot is not in.
    const workspaceId = this.deps.bots()?.get(botId)?.workspaceId;
    // One that is there already goes back to it (tellMoved).
    const shut = fresh && (threadId ?? GENERAL_THREAD) === GENERAL_THREAD && workspaceId !== undefined && this.deps.closedThread?.({ id: botId, workspaceId }, GENERAL_THREAD) === 'left';
    const at = schedule.kind === 'page' || shut ? dmThreadId(botId) : threadId;
    return { ok: true, fields: { title, prompt, schedule, ...(quietHours ? { quietHours } : {}), ...(at ? { threadId: at } : {}) } };
  }

  /** A bot creates a routine, or changes one of its own (`routineId`). The
   *  caller has checked that the bot runs a turn on the owner's words.
   *  `clientRoutineId` makes a create idempotent. `web`: the owner's addresses
   *  to keep with it, given those it has; the caller's, never the bot's. */
  set(bot: { botId: string; workspaceId: string }, params: RoutineSetParams, web: (fields: RoutineFields, had?: OwnerAddresses) => RoutineWeb = (_f, had) => had): RoutineResult {
    const p = (params ?? {}) as Partial<RoutineSetParams>;
    const f = this.fields(bot.botId, params, p.routineId === undefined ? undefined : this.routines.find((x) => x.id === p.routineId && x.botId === bot.botId));
    if (!f.ok) return f;
    const { title, prompt, schedule, quietHours, threadId, apps } = f.fields;
    const now = this.now();
    if (p.clientRoutineId !== undefined && !isClientId(p.clientRoutineId)) return bad('clientRoutineId is not a valid key');
    if (p.routineId !== undefined) {
      const r = this.routines.find((x) => x.id === p.routineId);
      // A routine the owner wrote is theirs to change (ownerSet): neither a
      // bot's routine_set nor the owner's Approve on a bot's proposal (which
      // calls this too, routine.rpc.ts routineApprovalHost) rewrites it. A
      // routine saved through set is never the owner's: its text is the bot's.
      if (!r || r.botId !== bot.botId || r.author === 'owner') return { ok: false, code: 'not_found', message: `you have no routine ${String(p.routineId)}` };
      if (r.state === 'done' && this.atCap(bot.botId)) return tooMany();
      const kept = web(f.fields, r.web);
      if (kept && 'tooMany' in kept) return bad(kept.tooMany);
      if (kept) r.web = kept;
      this.change(r, f.fields, { kind: 'bot', workspaceId: r.workspaceId, botId: r.botId });
      return { ok: true, routine: publicCopy(r) };
    }
    if (p.clientRoutineId) {
      const prior = this.routines.find((x) => x.botId === bot.botId && x.clientRoutineId === p.clientRoutineId);
      if (prior) return { ok: true, routine: publicCopy(prior) };
    }
    if (this.atCap(bot.botId)) return tooMany();
    const kept = web(f.fields);
    if (kept && 'tooMany' in kept) return bad(kept.tooMany);
    const r: StoredRoutine = {
      id: this.newId(),
      botId: bot.botId,
      workspaceId: bot.workspaceId,
      title,
      prompt,
      schedule,
      ...(quietHours ? { quietHours } : {}),
      ...(threadId ? { threadId } : {}),
      state: 'active',
      createdAt: now,
      updatedAt: now,
      ...dueAfter(schedule, now),
      ...(p.clientRoutineId ? { clientRoutineId: p.clientRoutineId } : {}),
      ...(kept ? { web: kept } : {}),
      ...(apps ? { apps } : {}),
    };
    this.routines.push(r);
    this.card(r, { kind: 'bot', workspaceId: r.workspaceId, botId: r.botId }, 'Routine created', { prompt: true });
    this.changed([r.botId]);
    return { ok: true, routine: publicCopy(r) };
  }

  /** Rewrite a routine's fields. A wake of it still waiting would run the
   *  changed routine early (and a one-time routine again at its new time),
   *  so it goes; a done one-time routine given a new time runs again. */
  private change(r: StoredRoutine, fields: RoutineFields, actor: Party): void {
    let now = this.now();
    if (isMore(r.schedule) !== isMore(fields.schedule)) {
      // The one with the later change counts, should both files have it.
      now = Math.max(now, r.updatedAt + 1);
      if (!this.leaving.has(r.id)) this.leaving.set(r.id, { was: { ...r }, more: isMore(r.schedule) });
    }
    r.title = fields.title;
    r.prompt = fields.prompt;
    r.schedule = fields.schedule;
    if (fields.quietHours) r.quietHours = fields.quietHours;
    else delete r.quietHours;
    if (fields.threadId) r.threadId = fields.threadId;
    else delete r.threadId;
    if (fields.apps) r.apps = fields.apps;
    else {
      delete r.apps;
      delete r.lastRun;
    }
    delete r.trouble;
    delete r.owed;
    r.updatedAt = Math.max(now, r.updatedAt);
    this.dropQueued(r);
    if (r.state === 'done') {
      r.state = 'active';
      delete r.done;
    }
    delete r.nextDueAt;
    if (r.state === 'active') Object.assign(r, dueAfter(fields.schedule, now));
    this.card(r, actor, 'Routine changed', { prompt: true });
    this.changed([r.botId]);
  }

  /** The owner creates a routine for a bot, or changes one they wrote
   *  (`routineId`). It is marked `author: 'owner'` and always runs in the
   *  bot's 1:1 chat. The caller (routine.rpc.ts) checked that the owner asks
   *  and which bots take one. */
  ownerSet(bot: { botId: string; workspaceId: string }, params: RoutineOwnerSetParams): RoutineResult {
    const p = (params ?? {}) as Partial<RoutineOwnerSetParams>;
    const threadId = dmThreadId(bot.botId);
    const f = this.fields(bot.botId, { title: p.title, prompt: p.prompt, schedule: p.schedule, quietHours: p.quietHours, threadId } as RoutineSetParams);
    if (!f.ok) return f;
    // A page's run may open what the owner wrote here, within its limits
    // (PAGE_TURN_PICKS): they may have pasted it, so none is their own words.
    const web = f.fields.schedule.kind === 'page' ? routineWeb({ hosts: [], urls: ownerAddresses(f.fields.prompt).urls }) : undefined;
    if (web && 'tooMany' in web) return bad(web.tooMany);
    const owner: Party = { kind: 'human' };
    if (p.routineId !== undefined) {
      const r = this.routines.find((x) => x.id === p.routineId);
      if (!r || r.botId !== bot.botId || r.author !== 'owner') return { ok: false, code: 'not_found', message: `no routine ${String(p.routineId)} of yours for this bot` };
      if (r.state === 'done' && this.atCap(bot.botId)) return tooMany();
      if (web) r.web = web;
      else delete r.web;
      this.change(r, f.fields, owner);
      return { ok: true, routine: publicCopy(r) };
    }
    if (this.atCap(bot.botId)) return tooMany();
    const now = this.now();
    const { title, prompt, schedule, quietHours } = f.fields;
    const r: StoredRoutine = {
      id: this.newId(),
      botId: bot.botId,
      workspaceId: bot.workspaceId,
      title,
      prompt,
      schedule,
      ...(quietHours ? { quietHours } : {}),
      threadId,
      state: 'active',
      createdAt: now,
      updatedAt: now,
      ...dueAfter(schedule, now),
      ...(web ? { web } : {}),
      author: 'owner',
    };
    this.routines.push(r);
    this.card(r, owner, 'Routine created', { prompt: true });
    this.changed([r.botId]);
    return { ok: true, routine: publicCopy(r) };
  }

  /** The owner deletes a routine of `botId`; its wake still waiting goes too. */
  remove(botId: string, routineId: unknown): RoutineResult {
    if (typeof routineId !== 'string' || !ROUTINE_ID_RE.test(routineId)) return bad('routineId is not a routine id');
    const r = this.routines.find((x) => x.id === routineId);
    if (!r || r.botId !== botId) return { ok: false, code: 'not_found', message: `no routine ${routineId} for this bot` };
    this.dropQueued(r);
    this.routines = this.routines.filter((x) => x !== r);
    this.leaving.delete(r.id);
    this.card(r, { kind: 'human' }, 'Routine deleted');
    this.changed([r.botId]);
    return { ok: true, routine: publicCopy(r) };
  }

  /** A bot on My Hermes was not sent a wake of this routine for a reason
   *  that stays until the owner acts: an active one is paused (`refused`)
   *  rather than refused at every slot. Returns whether to tell the owner:
   *  false only for one already paused for that (a wake queued before the
   *  pause tells nothing new). A done one-time routine stays done. */
  pauseRefused(botId: string, routineId: string): boolean {
    const r = this.routines.find((x) => x.id === routineId);
    if (!r || r.botId !== botId) return true;
    if (r.state === 'paused' && r.paused?.reason === 'refused') return false;
    if (r.state === 'active') {
      this.pauseOne(r, 'refused');
      this.changed([r.botId]);
    }
    return true;
  }

  /** The folder of a `files` routine is not watched any more. */
  pauseFiles(routineId: string, why: RoutineFilesStop): void {
    const r = this.routines.find((x) => x.id === routineId);
    if (r?.schedule.kind !== 'files' || (r.state !== 'active' && r.paused?.reason !== 'park')) return;
    this.pauseOne(r, 'files');
    r.paused = { reason: 'files', at: r.updatedAt, files: why };
    this.card(r, { kind: 'system' }, 'Routine paused', { why: FILES_STOPS[why] });
    this.changed([r.botId]);
  }

  /** Its bot may not use the web any more. */
  pausePage(routineId: string): void {
    const r = this.routines.find((x) => x.id === routineId);
    if (r?.schedule.kind !== 'page' || r.state !== 'active') return;
    this.pauseOne(r, 'web');
    this.card(r, { kind: 'system' }, 'Routine paused', { why: PAGE_WEB_OFF });
    this.changed([r.botId]);
  }

  /** New files came: queue its wake `dueAt`. False: not queued. */
  fireFiles(routineId: string, dueAt: number): boolean {
    return this.fireWatched(routineId, 'files', dueAt);
  }

  /** Whether its bot runs at all now; no change is handed to one that does not. */
  mayRun(routineId: string): boolean {
    const r = this.routines.find((x) => x.id === routineId);
    const bot = r ? this.botOf(r.botId) : null;
    return bot !== null && this.canRun(bot);
  }

  /** Its page changed: the same. */
  firePage(routineId: string, dueAt: number): boolean {
    return this.fireWatched(routineId, 'page', dueAt);
  }

  private fireWatched(routineId: string, kind: 'files' | 'page', dueAt: number): boolean {
    const r = this.routines.find((x) => x.id === routineId);
    const bot = r?.schedule.kind === kind && r.state === 'active' ? this.botOf(r.botId) : null;
    if (!r || !bot || !this.canRun(bot) || !this.fire(r, bot, dueAt)) return false;
    r.lastFiredAt = this.now();
    this.changed([r.botId]);
    return true;
  }

  /** The owner runs a routine of `botId` now (with `ownerOnly`, only one
   *  they wrote): its wake is queued like a slot's (and checked like one
   *  when it runs). Refused while a wake of that routine is still queued,
   *  parked or running, so a repeated call starts one run. */
  /** The owner's Run again on a "Couldn't start" card: runNow for the
   *  routine the card names, then the card is resolved so it reads as done.
   *  Refused for any other card, or one already used. */
  runAgainFromCard(botId: string, routineId: unknown, card: { workspaceId: unknown; cardId: unknown }, opts: { ownerOnly?: boolean } = {}): RoutineResult {
    const rooms = this.deps.rooms();
    const ws = card.workspaceId;
    const id = card.cardId;
    const c = rooms?.get && typeof ws === 'string' && typeof id === 'string' ? rooms.get(ws, id) : null;
    if (!c || !isNotStartedCard(c) || c.refs?.routineId !== routineId || c.refs?.botId !== botId) {
      return bad('that card is not this routine\'s "Couldn\'t start" card');
    }
    if (c.state === 'resolved') return { ok: false, code: 'already_done', message: 'this card already ran the routine again' };
    // The card is marked used before anything is queued, so a card whose
    // mark could not be written never starts a run.
    if (!rooms?.setState?.(ws as string, id as string, 'resolved')) {
      return { ok: false, code: 'not_started', message: 'the card could not be marked as used, so the routine was not run; try again' };
    }
    // A refused run is this click's answer: no second "Couldn't start" card.
    this.cardRetry = routineId as string;
    let res: RoutineResult;
    try {
      res = this.runNow(botId, routineId, opts);
    } finally {
      this.cardRetry = null;
    }
    if (!res.ok) {
      // Not run: the card stays unused (written again with no state).
      if (!rooms.setState?.(ws as string, id as string, c.state)) this.log(`card ${String(id)} left marked used after a refused run`);
      if (res.message === RUN_NOT_QUEUED) return { ...res, message: 'the run was not queued (the bot\'s queue may be full); the card stays, so try again later' };
    }
    return res;
  }

  runNow(botId: string, routineId: unknown, opts: { ownerOnly?: boolean } = {}): RoutineResult {
    if (typeof routineId !== 'string' || !ROUTINE_ID_RE.test(routineId)) return bad('routineId is not a routine id');
    const r = this.routines.find((x) => x.id === routineId);
    if (!r || r.botId !== botId || (opts.ownerOnly === true && r.author !== 'owner')) return { ok: false, code: 'not_found', message: `no routine ${routineId} of yours for this bot` };
    if (r.schedule.kind === 'files') {
      if (r.state === 'paused') return bad('this routine is paused; resume it first');
      return this.deps.watch?.startMissed(r.id) ? { ok: true, routine: this.shown(r) } : bad('no file waits; this routine starts by itself when new ones come');
    }
    if (r.schedule.kind === 'page') {
      if (r.state === 'paused') return bad('this routine is paused; resume it first');
      return this.deps.page?.lookNow(r.id) ? { ok: true, routine: this.shown(r) } : bad('a change of this page is on its way to the bot already, or the page cannot be watched yet');
    }
    // Before the done check: a one-time routine run now is done at once.
    if (this.hasLiveWake(r)) return { ok: false, code: 'already_running', message: 'this routine is already queued or running; run it again once that run ends' };
    // A one-time report that did not come may be asked for again.
    if (r.state === 'done' && !(r.apps && r.lastRun?.ended === 'failed')) return bad('this one-time routine is done; give it a new time first');
    if (r.state === 'paused') return bad('this routine is paused; resume it first');
    const bot = this.botOf(r.botId);
    if (!bot || !this.canRun(bot)) return { ok: false, code: 'not_authorized', message: 'the bot cannot run now (it is off or parked, or bots are off)' };
    const now = this.now();
    // The month's own run is still to come, or did not: this one is for it.
    const slot = this.slotOf(r, r.openRun) ?? this.slotOf(r, r.owed);
    const dueAt = slot !== undefined && slot <= now && now - slot <= MONTHLY_GRACE_MS ? slot : now;
    if (!this.fire(r, bot, dueAt, true)) return { ok: false, code: 'not_authorized', message: RUN_NOT_QUEUED };
    delete r.owed;
    r.lastFiredAt = now;
    // A one-time routine run now has used its one run: its slot must not fire it again later.
    if (r.schedule.kind === 'once') {
      r.state = 'done';
      r.done = { reason: 'fired', at: now };
      r.updatedAt = Math.max(now, r.updatedAt);
      delete r.nextDueAt;
    }
    this.changed([r.botId]);
    return { ok: true, routine: publicCopy(r) };
  }

  /** Whether a wake of `r` is queued, parked with its bot or running. A
   *  queue that cannot list its wakes reads as none. */
  private hasLiveWake(r: StoredRoutine): boolean {
    // One that only waits to try again gives way to the owner's Run now.
    if (this.deps.apps?.()?.isReading(r.id)) return true;
    try {
      const q = this.deps.wakes();
      if (!q?.list) return false;
      const live: readonly WakeState[] = ['queued', 'parked', 'running'];
      return q.list({ botId: r.botId, states: live }).some((w) => live.includes(w.state) && w.reason.kind === 'routine' && w.reason.routineId === r.id);
    } catch (err) {
      this.log(`routine ${r.id}: wakes not listed: ${String(err)}`);
      return false;
    }
  }

  /** A done one-time routine is history, not a routine the bot keeps. */
  private atCap(botId: string): boolean {
    return this.routines.filter((x) => x.botId === botId && x.state !== 'done').length >= ROUTINE_LIMITS.MAX_PER_BOT;
  }

  /** Pause (`paused`) or resume a routine: a bot its own, the owner any. */
  pause(actor: RoutineActor, routineId: unknown, paused: unknown): RoutineResult {
    if (typeof routineId !== 'string' || !ROUTINE_ID_RE.test(routineId)) return bad('routineId is not a routine id');
    if (typeof paused !== 'boolean') return bad('paused must be true or false');
    const r = this.routines.find((x) => x.id === routineId);
    // A bot pauses or resumes its own routines, never one the owner wrote.
    if (!r || (actor.kind === 'bot' && (r.botId !== actor.botId || r.author === 'owner'))) return { ok: false, code: 'not_found', message: `you have no routine ${routineId}` };
    // Paused because My Hermes refused it, or its folder, or the web switch: only the owner resumes it.
    if (!paused && actor.kind === 'bot' && r.state === 'paused' && (r.paused?.reason === 'refused' || r.paused?.reason === 'files' || r.paused?.reason === 'web')) {
      return { ok: false, code: 'not_authorized', message: 'wmux paused this routine until the owner resumes it' };
    }
    // The owner's pause holds until the owner resumes it.
    if (!paused && actor.kind === 'bot' && r.state === 'paused' && r.paused?.reason === 'owner') {
      return { ok: false, code: 'not_authorized', message: 'the owner paused this routine; only the owner resumes it' };
    }
    if (!paused && r.state === 'done') {
      return bad(actor.kind === 'bot' || r.author !== 'owner' ? 'this one-time routine is done; give it a new time with routine_set (routineId)' : 'this one-time routine is done; give it a new time first');
    }
    const party: Party = actor.kind === 'bot' ? { kind: 'bot', workspaceId: r.workspaceId, botId: r.botId } : { kind: 'human' };
    if (paused && r.state === 'active') {
      this.pauseOne(r, actor.kind === 'bot' ? 'bot' : 'owner');
      this.card(r, party, 'Routine paused');
      this.changed([r.botId]);
    } else if (paused && actor.kind === 'owner' && r.state === 'paused' && r.paused?.reason !== 'owner') {
      // Paused for another reason (the bot's own, its off switch, a park):
      // the owner's pause takes it over, so only the owner resumes it.
      const now = this.now();
      r.paused = { reason: 'owner', at: now };
      r.updatedAt = Math.max(now, r.updatedAt);
      this.card(r, party, 'Routine paused');
      this.changed([r.botId]);
    } else if (paused && r.state === 'done' && this.cancelDone(r)) {
      this.card(r, party, 'Routine paused');
      this.changed([r.botId]);
    } else if (!paused && r.state === 'paused') {
      this.resumeOne(r);
      // resumeOne marks a one-shot past its time missed instead of active.
      if ((r.state as StoredRoutine['state']) === 'active') this.card(r, party, 'Routine resumed');
      this.changed([r.botId]);
    }
    return { ok: true, routine: publicCopy(r) };
  }

  /** The slot of a monthly routine that a run due `dueAt` is of, also when that
   *  was worked out in another time zone. None: the owner started it, and it is
   *  due when it was started. */
  private slotOf(r: StoredRoutine, dueAt: number | undefined): number | undefined {
    if (r.schedule.kind !== 'monthly' || dueAt === undefined) return undefined;
    const slot = nearestMonthly(r.schedule, dueAt);
    return slot === dueAt || (dueAt !== r.lastFiredAt && Math.abs(slot - dueAt) <= ZONES_MS) ? slot : undefined;
  }

  private pauseOne(r: StoredRoutine, reason: RoutinePauseReason, stays = false): void {
    const now = this.now();
    r.state = 'paused';
    r.paused = { reason, at: now, ...(reason === 'stop' && stays ? { stays: true as const } : {}) };
    r.updatedAt = Math.max(now, r.updatedAt);
    const taken = r.openRun !== undefined ? [r.openRun] : [];
    this.dropQueued(r, taken);
    // A parked monthly one keeps its slot, this month's again when the park took
    // that one's run back.
    if (reason !== 'park' || r.schedule.kind !== 'monthly') delete r.nextDueAt;
    else r.nextDueAt = taken.map((dueAt) => this.slotOf(r, dueAt)).find((slot) => slot !== undefined) ?? r.nextDueAt;
  }

  /** A paused routine runs no more: its wake still waiting in the queue or
   *  parked with its bot is taken back (one already running goes on to its
   *  end). `taken` gets when each was due. */
  private dropQueued(r: StoredRoutine, taken: number[] = []): number {
    let n = this.deps.apps?.()?.stop(r.id) ? 1 : 0;
    delete r.openRun;
    try {
      const q = this.deps.wakes();
      if (!q?.list || !q.drop) return n;
      for (const w of q.list({ botId: r.botId, states: ['queued', 'parked'] })) {
        if (w.reason.kind === 'routine' && w.reason.routineId === r.id && q.drop(w.id, 'withdrawn')) { n++; taken.push(w.reason.dueAt); }
      }
    } catch (err) {
      this.log(`routine ${r.id}: queued wake not dropped: ${String(err)}`);
    }
    return n;
  }

  /** A pause or stop reaches a one-time routine that fired but whose wake
   *  has not started: the wake is taken back and the routine counts as
   *  missed. Returns whether a wake was taken back. */
  private cancelDone(r: StoredRoutine): boolean {
    if (r.done?.reason !== 'fired' || this.dropQueued(r) === 0) return false;
    const now = this.now();
    r.done = { reason: 'missed', at: now };
    r.updatedAt = Math.max(now, r.updatedAt);
    return true;
  }

  /** A resumed routine counts from now, with no catch-up: a one-time
   *  routine whose time passed while paused is done as missed. */
  private resumeOne(r: StoredRoutine): void {
    const now = this.now();
    const slot = r.schedule.kind === 'monthly' && r.paused?.reason === 'park' ? r.nextDueAt : undefined;
    delete r.paused;
    r.updatedAt = Math.max(now, r.updatedAt);
    if (r.schedule.kind === 'once' && r.schedule.at <= now) {
      r.state = 'done';
      r.done = { reason: 'missed', at: now };
      delete r.nextDueAt;
      this.card(r, { kind: 'system' }, 'Routine missed');
      return;
    }
    r.state = 'active';
    Object.assign(r, slot === undefined ? dueAfter(r.schedule, now) : { nextDueAt: slot });
    this.toLocal(r);
  }

  /** Pause every active routine of one bot (or of every bot) for `reason`.
   *  `resting`: the bots the owner's Stop put to rest: their Resume brings
   *  these back, and one a park or an off switch paused keeps its own reason.
   *  Any other stop (of a bot that is off, stop_my_work, bots turned off)
   *  `stays`, and also takes over a park or off-switch pause, so lifting those later does not
   *  resume it. A stop
   *  posts one card per routine; a park or an off switch none. Returns how
   *  many it paused. */
  pauseFor(botId: string | undefined, reason: 'stop' | 'park' | 'off', resting?: ReadonlySet<string>): number {
    const takesOver = (r: StoredRoutine): boolean => reason === 'stop' && !resting?.has(r.botId) && r.state === 'paused' && (r.paused?.reason === 'park' || r.paused?.reason === 'off');
    const hit = this.routines.filter((r) => (r.state === 'active' || takesOver(r)) && (botId === undefined || r.botId === botId));
    for (const r of hit) {
      this.pauseOne(r, reason, !resting?.has(r.botId));
      if (reason === 'stop') this.card(r, { kind: 'system' }, 'Routine paused (stopped)');
    }
    // A one-time routine that fired with its wake still waiting is stopped too.
    const cancelled = this.routines.filter((r) => r.state === 'done' && (botId === undefined || r.botId === botId) && this.cancelDone(r));
    if (hit.length + cancelled.length > 0) this.changed([...hit, ...cancelled].map((r) => r.botId));
    return hit.length;
  }

  /** Resume what `reason` paused: a lifted park or off switch, or the
   *  owner's Stop when they resume the bot from its rest (`stop`: not one that
   *  `stays`; one an older build's stop paused comes back too). Every bot's
   *  (botId undefined) resumes only the bots that are on. */
  resumeFor(botId: string | undefined, reason: 'park' | 'off' | 'stop'): number {
    const on = (id: string): boolean => botId !== undefined || this.botOf(id)?.enabled === true;
    const hit = this.routines.filter((r) => r.state === 'paused' && r.paused?.reason === reason && !r.paused.stays && (botId === undefined || r.botId === botId) && on(r.botId));
    for (const r of hit) this.resumeOne(r);
    if (hit.length > 0) this.changed(hit.map((r) => r.botId));
    return hit.length;
  }

  /** A removed bot's routines go with it. */
  removeBot(botId: string): number {
    for (const r of this.routines) if (r.botId === botId && r.apps) this.dropQueued(r);
    const before = this.routines.length + this.unknown.length;
    this.routines = this.routines.filter((r) => r.botId !== botId);
    this.unknown = this.unknown.filter((u) => u.raw.botId !== botId);
    for (const [id, l] of this.leaving) if (l.was.botId === botId) this.leaving.delete(id);
    const n = before - this.routines.length - this.unknown.length;
    if (n > 0) this.changed([botId]);
    return n;
  }

  // ── firing ──

  /** Its month's slot came and its bot cannot run now: it waits for it. */
  private held(r: StoredRoutine): boolean {
    if (r.schedule.kind !== 'monthly' || r.nextDueAt === undefined || r.nextDueAt > this.now()) return false;
    const bot = this.botOf(r.botId);
    return !bot || !this.canRun(bot);
  }

  private arm(): void {
    if (!this.running) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    // A done routine is due too: it is pruned DONE_KEEP_MS after it ended.
    const due = this.routines.flatMap((r) => r.state === 'active' && r.nextDueAt !== undefined ? [(r.apps && !this.deps.apps?.()) || this.held(r) ? this.now() + TICK_MAX_MS : r.nextDueAt]
      // It has no time, and goes with its bot (tick).
      : isWatched(r.schedule) && isMore(r.schedule) ? [this.now() + TICK_MAX_MS]
      : r.done ? [r.done.at + DONE_KEEP_MS + 1] : []);
    if (due.length === 0) return;
    const wait = Math.min(TICK_MAX_MS, Math.max(TICK_MIN_MS, Math.min(...due) - this.now()));
    this.timer = this.setTimer(() => {
      this.timer = null;
      readTimeZone();
      this.tick();
    }, wait);
  }

  /** Fire every routine that is due (once each, at its latest slot) and
   *  skip the slots of bots that cannot run or that fall in quiet hours; a
   *  due one-time routine fires or is missed, and is done. Returns the ids
   *  fired. */
  tick(): string[] {
    this.resumeOpen();
    const now = this.now();
    const fired: string[] = [];
    const touched = new Set<string>();
    // Done routines kept long enough go, while the app stays open too.
    for (const r of this.routines) if (expired(r, now)) touched.add(r.botId);
    // An older wmux, which does not know routines-more.json, deleted the bot.
    const bots = this.deps.bots();
    const gone = new Set(bots ? this.routines.filter((r) => isMore(r.schedule) && !bots.get(r.botId)) : []);
    for (const r of gone) touched.add(r.botId);
    if (touched.size > 0) this.routines = this.routines.filter((r) => !expired(r, now) && !gone.has(r));
    for (const r of this.routines) if (r.state === 'active' && this.toLocal(r)) touched.add(r.botId);
    for (const r of this.routines) {
      if (r.state !== 'active' || !isTimed(r.schedule) || r.nextDueAt === undefined || r.nextDueAt > now) continue;
      // What reads the apps is not up: the slot waits for it (arm).
      if (r.apps && !this.deps.apps?.()) continue;
      touched.add(r.botId);
      const bot = this.botOf(r.botId);
      const runner = bot && this.canRun(bot) ? bot : null;
      if (r.schedule.kind === 'once') {
        // Its one slot, after a restart too: it fires when at most
        // ONCE_GRACE_MS late and its bot can run; otherwise it is missed.
        const dueAt = r.nextDueAt;
        this.firing = r.id;
        let ok: boolean;
        try {
          ok = runner !== null && now - dueAt <= ONCE_GRACE_MS && this.fire(r, runner, dueAt);
        } finally {
          this.firing = null;
        }
        r.state = 'done';
        r.done = { reason: ok ? 'fired' : 'missed', at: now };
        r.updatedAt = Math.max(now, r.updatedAt);
        delete r.nextDueAt;
        if (ok) {
          r.lastFiredAt = now;
          fired.push(r.id);
        } else if (!this.notStarted.delete(r.id)) {
          this.card(r, { kind: 'system' }, 'Routine missed');
        }
        continue;
      }
      // The latest slot due is the one that fires; the next is the slot
      // after it (after now, on the routine's own grid).
      const dueAt = latestSlot(r.schedule, r.nextDueAt, now);
      Object.assign(r, dueAfter(r.schedule, r.schedule.kind === 'monthly' ? nearestMonthly(r.schedule, dueAt) : dueAt));
      if (r.schedule.kind === 'monthly' && !runner && now - dueAt <= MONTHLY_GRACE_MS) {
        r.nextDueAt = dueAt;
        continue;
      }
      if (r.schedule.kind === 'monthly' && now - dueAt > MONTHLY_GRACE_MS) {
        const why = `It was due on ${dayAndTime(dueAt)}, more than ${MONTHLY_GRACE_MS / 86_400_000} days ago, so it did not run.`;
        this.card(r, { kind: 'system' }, 'Routine missed', { why });
        continue;
      }
      if (!runner) continue;
      if (r.quietHours && r.schedule.kind === 'interval' && (inQuietHours(r.quietHours, dueAt) || inQuietHours(r.quietHours, now))) continue;
      delete r.owed;
      if (this.fire(r, runner, dueAt)) {
        r.lastFiredAt = now;
        fired.push(r.id);
      }
    }
    if (touched.size > 0) this.changed(touched);
    else this.arm();
    return fired;
  }

  private fire(r: StoredRoutine, bot: BotProfile, dueAt: number, manual = false): boolean {
    if (r.apps) {
      // No wake and no fact: nothing of it reaches the bot.
      const before = r.openRun;
      r.openRun = dueAt;
      if (this.deps.apps?.()?.run(publicCopy(r), dueAt, manual)) return true;
      if (before === undefined) delete r.openRun;
      else r.openRun = before;
      return false;
    }
    this.tellMoved(r);
    const draft: FactDraft = {
      kind: 'schedule.fired',
      at: this.now(),
      workspaceId: bot.workspaceId,
      ref: { botId: bot.id, scheduleId: `routine:${r.id}@${dueAt}` },
      actor: { kind: 'system' },
      payload: { routineId: r.id, title: r.title, dueAt },
    };
    try {
      this.deps.factLog()?.append(draft);
    } catch (err) {
      this.log(`fact for routine ${r.id} not written: ${String(err)}`);
    }
    try {
      const item = this.deps.wakes()?.enqueue({
        botId: bot.id,
        workspaceId: bot.workspaceId,
        reason: { kind: 'routine', routineId: r.id, dueAt, ...(r.schedule.kind === 'files' ? { files: true as const } : r.schedule.kind === 'page' ? { page: true as const } : {}) },
        priority: 2,
        threadId: this.threadOf(r),
      });
      return !!item;
    } catch (err) {
      this.log(`wake for routine ${r.id} not queued: ${String(err)}`);
      return false;
    }
  }

  /** Where a routine runs and is told of. One started by new files or a page
   *  talks with the owner alone; so does one whose thread is no longer the bot's to post
   *  in. */
  threadOf(r: Pick<BotRoutine, 'botId' | 'workspaceId' | 'schedule' | 'threadId'>): ThreadId {
    return isWatched(r.schedule) || this.closedTo(r) ? dmThreadId(r.botId) : r.threadId ?? GENERAL_THREAD;
  }

  private closedTo(r: Pick<BotRoutine, 'botId' | 'workspaceId' | 'threadId'>): keyof typeof ROUTINE_MOVED | null {
    const at = (r.threadId ?? GENERAL_THREAD) as ThreadId;
    return at === dmThreadId(r.botId) ? null : this.deps.closedThread?.({ id: r.botId, workspaceId: r.workspaceId }, at) ?? null;
  }

  /** Say once in the 1:1 that a routine set elsewhere reports there from now
   *  on, and why; and once where it was set, when it is back. One started by new
   *  files or a page reported there all along. */
  private tellMoved(r: StoredRoutine): void {
    const at = (r.threadId ?? GENERAL_THREAD) as ThreadId;
    const why = isWatched(r.schedule) ? null : this.closedTo(r);
    if (why ? r.movedFrom === at : r.movedFrom === undefined) return;
    // The card first: one that could not be stored is told at the next run, and
    // one that was, by its key, never twice.
    let n = r.moves ?? 0;
    const key = `routine:${r.id}:${why ? 'moved' : 'back'}:`;
    const told = (verb: string, extra: { why?: string } = {}): boolean => {
      try {
        const rooms = this.deps.rooms();
        // The newest card of a move says what the owner knows. The count may be
        // behind the cards: an older wmux drops it, and gives its own no key.
        const ofMove = (c: RoomCard): boolean => c.refs?.routineId === r.id && c.actor.kind === 'system' && c.title.startsWith('Routine reports here ');
        const number = (c: RoomCard | null | undefined): number => Number(/^routine:.*:(?:moved|back):(\d+)$/.exec(c?.clientPostId ?? '')?.[1] ?? -1);
        const last = rooms?.find?.(r.workspaceId, ofMove, { guests: true, owner: true });
        if (last?.clientPostId?.startsWith(key) && number(last) >= n) {
          n = number(last);
          return true;
        }
        n = Math.max(n, number(rooms?.find?.(r.workspaceId, (c) => ofMove(c) && number(c) >= 0, { guests: true, owner: true })) + 1);
        return rooms?.post?.({ ...this.cardOf(r, { kind: 'system' }, verb, extra), clientPostId: `${key}${n}` }).ok === true;
      } catch (err) {
        this.log(`routine card not written: ${String(err)}`);
        return false;
      }
    };
    if (why) {
      if (!told('Routine reports here now', { why: ROUTINE_MOVED[why] })) return;
      r.movedFrom = at;
    } else {
      // Set elsewhere since, it is back nowhere.
      if (!isWatched(r.schedule) && r.movedFrom === at && !told('Routine reports here again')) return;
      delete r.movedFrom;
    }
    r.moves = n + 1;
  }

  /** Whether a routine of `bot` fires now: it is on, not parked by the
   *  owner or an error, and "Run bots" is on. */
  private canRun(bot: BotProfile): boolean {
    return bot.enabled && bot.parked?.reason !== 'human' && bot.parked?.reason !== 'error' && this.deps.factoryEnabled();
  }

  private marks(r: StoredRoutine, actor: Party): { marks?: CardMarks } {
    const own = actor.kind === 'bot' ? cardMarksOf(actor.botId) : undefined;
    const from = this.deps.foldersOf?.(r) ?? null;
    if (!from) return own ? { marks: own } : {};
    return { marks: { botId: r.botId, conversation: `routine:${r.id}`, ...own, connectedRead: fitOrigins([...(own?.connectedRead ?? []), ...from]) } };
  }

  private botOf(botId: string): BotProfile | null {
    try {
      return this.deps.bots()?.get(botId) ?? null;
    } catch {
      return null;
    }
  }

  /** The queue dropped a wake of a routine by its own rule (past its time,
   *  or the bot's queue full): one text card in the routine's thread says it
   *  did not run. A one-time routine whose slot met a full queue gets this
   *  card instead of "Routine missed". */
  couldNotStart(item: WakeItem): void {
    if (item.reason.kind !== 'routine' || item.state !== 'dropped') return;
    const code = item.dropped?.code;
    if (code !== 'expired' && code !== 'queue_full') return;
    const routineId = item.reason.routineId;
    if (this.cardRetry === routineId) return;
    const r = this.routines.find((x) => x.id === routineId && x.botId === item.botId);
    // Its files, or what is new on its page, wait and are handed over again.
    if (item.reason.page || (r && isWatched(r.schedule))) return;
    const slot = r && this.slotOf(r, item.reason.dueAt);
    if (r && slot !== undefined) {
      r.owed = slot;
      if (code === 'expired') this.changed([r.botId]);
    }
    // Only the scheduled slot this tick is firing stands in for its "Routine missed".
    if (code === 'queue_full' && r && this.firing === r.id) this.notStarted.add(r.id);
    // A wake whose earlier try started (and failed) may have done part of it.
    const retried = code === 'expired' && item.attempts > 0;
    const why = code === 'queue_full'
      ? "The bot's queue was full, so this run was not queued."
      : retried
        ? `An earlier try failed, and the retry waited more than ${Math.round(WAKE_LIMITS.FACT_TTL_MS / 3_600_000)} h, so it was dropped.`
        : `It waited more than ${Math.round(WAKE_LIMITS.FACT_TTL_MS / 3_600_000)} h while the bot was busy, parked or out of turns, so it was dropped.`;
    // A done one-time routine may be gone from the history since: the wake still names its thread.
    const title = r?.title ?? 'a routine';
    try {
      this.deps.rooms()?.append({
        workspaceId: r?.workspaceId ?? item.workspaceId,
        threadId: r ? this.threadOf(r) : item.threadId ?? GENERAL_THREAD,
        kind: 'routine',
        actor: { kind: 'system' },
        title: `${retried ? ROUTINE_NOT_STARTED_TITLE.again : ROUTINE_NOT_STARTED_TITLE.first}${title}`,
        body: why,
        refs: { routineId, botId: item.botId },
        ...(r ? this.marks(r, { kind: 'system' }) : {}),
        // No state: written open, it would be kept past the room's retention
        // and hold its thread open. Run again sets it to resolved (runAgainFromCard).
      });
    } catch (err) {
      this.log(`routine card not written: ${String(err)}`);
    }
  }

  /** Its words are the bot's: only the card that sets them has the prompt, and
   *  every one says which folders they come from. */
  private card(r: StoredRoutine, actor: Party, verb: string, extra: { prompt?: true; why?: string } = {}): void {
    try {
      const replyTo = actor.kind === 'bot' ? this.deps.replyTo?.(actor.botId, r.workspaceId, this.threadOf(r)) : undefined;
      this.deps.rooms()?.append(this.cardOf(r, actor, verb, extra), replyTo ? { replyTo } : undefined);
    } catch (err) {
      this.log(`routine card not written: ${String(err)}`);
    }
  }

  private cardOf(r: StoredRoutine, actor: Party, verb: string, extra: { prompt?: true; why?: string }): RoomCardInput {
    return {
      workspaceId: r.workspaceId,
      threadId: this.threadOf(r),
      kind: 'routine',
      actor,
      title: `${verb}: ${r.title}`,
      body: `${extra.why ? `${extra.why}\n\n` : ''}${scheduleLabel(r.schedule)}${r.quietHours && (r.schedule.kind === 'interval' || isWatched(r.schedule)) ? `, quiet ${r.quietHours.start}–${r.quietHours.end}` : ''}${r.schedule.kind === 'files' ? `\n${FILES_MAY}` : r.schedule.kind === 'page' ? `\n${PAGE_MAY}` : ''}${r.apps ? `\nReads: ${routineAppNames(r.apps)}` : ''}${extra.prompt ? `\n\n${r.prompt}` : ''}`,
      refs: { routineId: r.id, botId: r.botId },
      ...this.marks(r, actor),
    };
  }
}

function bad(message: string): Extract<RoutineResult, { ok: false }> {
  return { ok: false, code: 'invalid_argument', message };
}

function expired(r: StoredRoutine, now: number): boolean {
  return r.done !== undefined && now - r.done.at > DONE_KEEP_MS;
}

function tooMany(): Extract<RoutineResult, { ok: false }> {
  return { ok: false, code: 'too_many', message: `a bot keeps at most ${ROUTINE_LIMITS.MAX_PER_BOT} routines; change or pause one instead` };
}

let current: RoutineStore | null = null;

/** Set by the routines module's start() (null on dispose). */
export function setRoutineStore(store: RoutineStore | null): void {
  current = store;
}

export function getRoutineStore(): RoutineStore | null {
  return current;
}
