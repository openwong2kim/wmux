// ─── The Inbox's Catch up view (shared/inboxCatchUp.ts), main's half ───────
//
// Reads the daemon's run history READ-ONLY: the daemon's RunHistoryStore is
// its only writer, so main never builds one (its constructor and list() can
// save). The same file, the same base validation (daemon/history/
// runHistoryFile.ts), and the same .bak fallback the store loads with.
//
// Main keeps one thing of its own: the "seen up to" marker, in
// <wmuxDir>/inbox-catch-up.json. A marker that cannot be read counts as
// never opened.

import fs from 'node:fs';
import path from 'node:path';
import {
  isRunHistoryEntry, RUN_HISTORY_CAP, RUN_HISTORY_FILE, RUN_HISTORY_MAX_BYTES, RUN_HISTORY_SUMMARY_MAX,
} from '../../daemon/history/runHistoryFile';
import { storedTurnFailureOf } from '../../shared/phoneTurnFailure';
import {
  parseCatchUpSeen, selectCatchUp,
  type CatchUpListResult, type CatchUpSeen, type CatchUpSourceEntry,
} from '../../shared/inboxCatchUp';
import { writeFileAtomic } from '../surfaces/safeWrite/atomicWrite';

export const CATCH_UP_FILE = 'inbox-catch-up.json';
const CATCH_UP_FILE_VERSION = 1;

/** The run history's entries, oldest first; [] with no file yet; null when unreadable. */
export async function readRunHistory(wmuxDir: string): Promise<CatchUpSourceEntry[] | null> {
  const file = path.join(wmuxDir, RUN_HISTORY_FILE);
  let missing = 0;
  for (const candidate of [file, `${file}.bak`]) {
    let raw: string;
    try {
      const stat = await fs.promises.stat(candidate);
      if (stat.size > RUN_HISTORY_MAX_BYTES) continue;
      raw = await fs.promises.readFile(candidate, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') missing += 1;
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) continue;
      return parsed.entries.filter(isRunHistoryEntry).slice(-RUN_HISTORY_CAP).map((e) => {
        const failure = e.outcome === 'failed' ? storedTurnFailureOf(e.failure) : undefined;
        return {
          id: e.id, sessionId: e.sessionId, workspace: e.workspace, agent: e.agent,
          outcome: e.outcome, at: e.at, summary: e.summary, ...(failure ? { failure } : {}),
        };
      });
    } catch { /* a torn or foreign file: try the backup */ }
  }
  return missing === 2 ? [] : null;
}

/** The saved marker and when it was saved; nulls when never opened or unreadable. */
export function readSeen(wmuxDir: string): { seen: CatchUpSeen | null; lookedAt: number | null } {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(wmuxDir, CATCH_UP_FILE), 'utf8')) as { version?: unknown; seen?: unknown; lookedAt?: unknown };
    if (raw.version !== CATCH_UP_FILE_VERSION) return { seen: null, lookedAt: null };
    const seen = parseCatchUpSeen(raw.seen);
    const lookedAt = seen && typeof raw.lookedAt === 'number' && Number.isFinite(raw.lookedAt) ? raw.lookedAt : null;
    return { seen, lookedAt };
  } catch {
    return { seen: null, lookedAt: null };
  }
}

/** Saves the marker: the newest entry shown, and `lookedAt`, when the owner looked. */
export function writeSeen(wmuxDir: string, seen: CatchUpSeen, lookedAt: number): void {
  writeFileAtomic(path.join(wmuxDir, CATCH_UP_FILE), JSON.stringify({ version: CATCH_UP_FILE_VERSION, seen, lookedAt }));
}

/** What Catch up shows now: the new turns since the saved marker. */
export async function listCatchUp(wmuxDir: string, now: number): Promise<CatchUpListResult> {
  const entries = await readRunHistory(wmuxDir);
  if (!entries) return { ok: false, code: 'unavailable', message: 'The run history could not be read.' };
  const { seen, lookedAt } = readSeen(wmuxDir);
  const { turns, more, newest } = selectCatchUp(entries, seen, now, RUN_HISTORY_SUMMARY_MAX);
  return { ok: true, turns, more, seen, lookedAt, newest };
}
