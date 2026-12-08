// ─── Bot memory tidy-up — state, runs and undo (main) ──────────────────────
//
// The rules are shared/botMemoryTidy.ts; the notes file, the undo row and
// the snapshot-checked write are botMemory.ts. This file keeps the per-bot
// state that must outlive a restart, in `<wmuxDir>/factory/memory-tidy.json`
// (main-owned, 0600):
//
//   enabled     the owner's Memory upkeep switch; absent: on when bots sign
//               in with the subscription, off with an API key (a nightly
//               call is billed per use there)
//   autoOff     set after FAILURES_OFF real failures in a row; the switch
//               reads off until the owner turns it on again
//   lastNight   the local date of the last night a run was tried, so a
//               night (or its catch-up) runs once
//   seenHash    the notes as the last run saw them: unchanged notes are not
//               tidied again
//   failures    real failures in a row of nightly runs (a usage limit or
//               sign-in failure is a skip, never counted)
//   skipUntil   after a skip, no nightly try before this (an hour)
//   approved    hashes of entries the owner approved on a card: never
//               touched; the hash goes when the owner removes the entry or
//               clears the notes, and the bot's state when it is deleted
//
// A run (runTidy) is one isolated model call over the bot's notes only; it
// never reads or resumes a conversation, so it neither reads nor sets a
// conversation's marks.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BOT_ID_RE } from '../../shared/bot';
import { assertNotLiveWmuxPath } from '../../shared/constants';
import { entryKey, MEMORY_TIDY_LIMITS, type TidyOutcome, type TidyStatus } from '../../shared/botMemoryTidy';
import { readTidyInput, readTidyRow } from './botMemory';

export const MEMORY_TIDY_FILENAME = 'memory-tidy.json';

interface BotTidyState {
  enabled?: boolean;
  autoOff?: true;
  lastNight?: string;
  lastRunAt?: number;
  lastOutcome?: TidyOutcome;
  seenHash?: string;
  failures?: number;
  skipUntil?: number;
  approved?: string[];
}

interface TidyFile {
  version: 1;
  bots: Record<string, BotTidyState>;
}

/** How long a skipped bot waits before its next nightly try. */
export const TIDY_SKIP_BACKOFF_MS = 60 * 60_000;

function stateFile(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', MEMORY_TIDY_FILENAME);
}

/** The state file. Missing: no state yet. Unreadable or not one: throws, so
 *  nothing writes an empty state over the owner's switches. */
function readFile(wmuxDir: string): TidyFile {
  let text: string;
  try {
    text = fs.readFileSync(stateFile(wmuxDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, bots: {} };
    throw err;
  }
  const raw = JSON.parse(text) as TidyFile;
  if (raw && raw.version === 1 && raw.bots && typeof raw.bots === 'object' && !Array.isArray(raw.bots)) return raw;
  throw new Error(`${MEMORY_TIDY_FILENAME} is not a tidy-up state file`);
}

function writeFile(wmuxDir: string, data: TidyFile): void {
  const file = stateFile(wmuxDir);
  assertNotLiveWmuxPath(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the write already failed */ }
    throw err;
  }
}

function botState(wmuxDir: string, botId: string): BotTidyState {
  return readFile(wmuxDir).bots[botId] ?? {};
}

/** Change one bot's state (a bot id that is not one changes nothing). */
export function updateTidyState(wmuxDir: string, botId: string, patch: (s: BotTidyState) => BotTidyState): void {
  if (!BOT_ID_RE.test(botId)) return;
  const data = readFile(wmuxDir);
  data.bots[botId] = patch(data.bots[botId] ?? {});
  writeFile(wmuxDir, data);
}

/** Whether the bot's tidy-up is on: the owner's switch, else on for the
 *  subscription and off for an API key; never after auto-off. */
export function tidyEnabled(s: BotTidyState, auth: 'subscription' | 'apiKey'): boolean {
  if (s.autoOff) return false;
  return s.enabled ?? auth === 'subscription';
}

/** Whether one bot's tidy-up is on (tidyEnabled over its stored state). */
export function tidyEnabledFor(wmuxDir: string, botId: string, auth: 'subscription' | 'apiKey'): boolean {
  return tidyEnabled(botState(wmuxDir, botId), auth);
}

/** One bot's state as the owner's views read it. */
export function readTidyStatus(wmuxDir: string, botId: string, auth: 'subscription' | 'apiKey', running = false): TidyStatus {
  const s = botState(wmuxDir, botId);
  const row = readTidyRow(wmuxDir, botId);
  return {
    enabled: tidyEnabled(s, auth),
    ...(s.autoOff ? { autoOff: true } : {}),
    ...(running ? { running: true } : {}),
    ...(s.lastRunAt !== undefined ? { lastRunAt: s.lastRunAt } : {}),
    ...(s.lastOutcome ? { lastOutcome: s.lastOutcome } : {}),
    ...(row ? { row } : {}),
  };
}

/** The owner's switch. Turning it on clears an auto-off and the streak. */
export function setTidyEnabled(wmuxDir: string, botId: string, enabled: boolean): void {
  updateTidyState(wmuxDir, botId, (s) => {
    const { autoOff: _a, failures: _f, ...rest } = s;
    return enabled ? { ...rest, enabled: true } : { ...s, enabled: false };
  });
}

function approvedHash(text: string): string {
  return createHash('sha256').update(entryKey(text)).digest('hex');
}

/** An entry the owner approved on a card (`bot_memory`): never tidied. Kept
 *  as a hash, so no text the owner later removes stays here. */
export function recordApprovedEntry(wmuxDir: string, botId: string, text: string): void {
  updateTidyState(wmuxDir, botId, (s) => {
    // Kept for every note still there; a hash whose note is gone goes.
    const live = new Set((readTidyInput(wmuxDir, botId)?.entries ?? []).map(approvedHash));
    const keys = [...new Set([...(s.approved ?? []).filter((h) => live.has(h)), approvedHash(text)])];
    return { ...s, approved: keys };
  });
}

/** The owner removed one entry (`text`) or cleared the notes (none): its
 *  approval goes with it. */
export function forgetApprovedEntry(wmuxDir: string, botId: string, text?: string): void {
  const s = botState(wmuxDir, botId);
  if (!s.approved?.length) return;
  updateTidyState(wmuxDir, botId, (cur) => {
    const { approved, ...rest } = cur;
    const keep = text === undefined ? [] : (approved ?? []).filter((h) => h !== approvedHash(text));
    return keep.length > 0 ? { ...rest, approved: keep } : rest;
  });
}

/** The keys (entryKey) of those `entries` the owner approved on a card. */
export function approvedKeys(wmuxDir: string, botId: string, entries: readonly string[]): Set<string> {
  const stored = new Set(botState(wmuxDir, botId).approved ?? []);
  return new Set(entries.filter((e) => stored.has(approvedHash(e))).map(entryKey));
}

/** Forget one deleted bot's state. */
export function forgetTidyStateOf(wmuxDir: string, botId: string): void {
  const data = readFile(wmuxDir);
  if (!(botId in data.bots)) return;
  delete data.bots[botId];
  writeFile(wmuxDir, data);
}

/** The notes' hash, as a run records what it saw. */
export function notesHash(snapshot: string): string {
  return createHash('sha256').update(snapshot).digest('hex');
}

/** Record how a run ended. A real failure of a nightly run (`counted`) adds
 *  to the streak and, at FAILURES_OFF, turns the bot's tidy-up off (`true`
 *  returned then); a skip never counts and holds the next nightly try off
 *  for an hour; an applied or unchanged run clears the streak. */
export function recordTidyOutcome(wmuxDir: string, botId: string, outcome: TidyOutcome, at: number, night: string, seenHash?: string, counted = true): boolean {
  let turnedOff = false;
  updateTidyState(wmuxDir, botId, (s) => {
    const failures = outcome === 'failed' ? (s.failures ?? 0) + (counted ? 1 : 0) : outcome === 'applied' || outcome === 'unchanged' ? 0 : s.failures ?? 0;
    turnedOff = outcome === 'failed' && counted && failures >= MEMORY_TIDY_LIMITS.FAILURES_OFF && !s.autoOff;
    const { failures: _f, skipUntil: _s, ...rest } = s;
    return {
      ...rest,
      ...(outcome === 'skipped' ? { skipUntil: at + TIDY_SKIP_BACKOFF_MS } : { lastNight: night }),
      lastRunAt: at,
      lastOutcome: outcome,
      ...(seenHash ? { seenHash } : {}),
      ...(failures > 0 ? { failures } : {}),
      ...(turnedOff || s.autoOff ? { autoOff: true as const } : {}),
    };
  });
  return turnedOff;
}

/** The state a scheduler reads for one bot. */
export function tidyScheduleState(wmuxDir: string, botId: string): Pick<BotTidyState, 'lastNight' | 'seenHash' | 'skipUntil'> {
  const s = botState(wmuxDir, botId);
  return { ...(s.lastNight ? { lastNight: s.lastNight } : {}), ...(s.seenHash ? { seenHash: s.seenHash } : {}), ...(s.skipUntil !== undefined ? { skipUntil: s.skipUntil } : {}) };
}

/** The notes as they are now count as seen: an Undo is not tidied again
 *  until they change. */
export function markNotesSeen(wmuxDir: string, botId: string, snapshot: string): void {
  updateTidyState(wmuxDir, botId, (s) => ({ ...s, seenHash: notesHash(snapshot) }));
}

/** Forget the state of bots that no longer exist. */
export function forgetTidyStateOfRemovedBots(wmuxDir: string, has: (botId: string) => boolean): number {
  const data = readFile(wmuxDir);
  const gone = Object.keys(data.bots).filter((id) => !has(id));
  if (gone.length === 0) return 0;
  for (const id of gone) delete data.bots[id];
  writeFile(wmuxDir, data);
  return gone.length;
}

// ── The run, wired by the runner once it starts ───────────────────────────

type TidyRunner = { run: (botId: string) => Promise<{ ok: true } | { ok: false; error: string }>; running: (botId: string) => boolean };
let runner: TidyRunner | null = null;

/** The runner (botMemoryTidyRun.ts) registers itself here. */
export function setTidyRunner(next: TidyRunner | null): void {
  runner = next;
}

export function getTidyRunner(): TidyRunner | null {
  return runner;
}

/** The local date a night belongs to, `YYYY-MM-DD`. Pure. */
export function localNight(at: Date): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
