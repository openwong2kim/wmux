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
//   failures    real failures in a row (a usage limit or sign-in failure is
//               a skip, never counted)
//   approved    keys of entries the owner approved on a card: never touched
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
import { readTidyRow } from './botMemory';

export const MEMORY_TIDY_FILENAME = 'memory-tidy.json';

interface BotTidyState {
  enabled?: boolean;
  autoOff?: true;
  lastNight?: string;
  lastRunAt?: number;
  lastOutcome?: TidyOutcome;
  seenHash?: string;
  failures?: number;
  approved?: string[];
}

interface TidyFile {
  version: 1;
  bots: Record<string, BotTidyState>;
}

const MAX_APPROVED = 64;

function stateFile(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', MEMORY_TIDY_FILENAME);
}

function readFile(wmuxDir: string): TidyFile {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(wmuxDir), 'utf8')) as TidyFile;
    if (raw && raw.version === 1 && raw.bots && typeof raw.bots === 'object' && !Array.isArray(raw.bots)) return raw;
  } catch {
    /* missing or unreadable: no state yet */
  }
  return { version: 1, bots: {} };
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

/** An entry the owner approved on a card (`bot_memory`): never tidied. */
export function recordApprovedEntry(wmuxDir: string, botId: string, text: string): void {
  updateTidyState(wmuxDir, botId, (s) => {
    const keys = [...new Set([...(s.approved ?? []), entryKey(text)])].slice(-MAX_APPROVED);
    return { ...s, approved: keys };
  });
}

export function approvedKeys(wmuxDir: string, botId: string): Set<string> {
  return new Set(botState(wmuxDir, botId).approved ?? []);
}

/** The notes' hash, as a run records what it saw. */
export function notesHash(snapshot: string): string {
  return createHash('sha256').update(snapshot).digest('hex');
}

/** Record how a run ended. A real failure adds to the streak and, at
 *  FAILURES_OFF, turns the bot's tidy-up off (`true` returned then); a skip
 *  never counts; any other outcome clears the streak. */
export function recordTidyOutcome(wmuxDir: string, botId: string, outcome: TidyOutcome, at: number, night: string, seenHash?: string): boolean {
  let turnedOff = false;
  updateTidyState(wmuxDir, botId, (s) => {
    const failures = outcome === 'failed' ? (s.failures ?? 0) + 1 : outcome === 'skipped' ? s.failures ?? 0 : 0;
    turnedOff = outcome === 'failed' && failures >= MEMORY_TIDY_LIMITS.FAILURES_OFF && !s.autoOff;
    const { failures: _f, ...rest } = s;
    return {
      ...rest,
      ...(outcome === 'skipped' ? {} : { lastNight: night }),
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
export function tidyScheduleState(wmuxDir: string, botId: string): Pick<BotTidyState, 'lastNight' | 'seenHash'> {
  const s = botState(wmuxDir, botId);
  return { ...(s.lastNight ? { lastNight: s.lastNight } : {}), ...(s.seenHash ? { seenHash: s.seenHash } : {}) };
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
