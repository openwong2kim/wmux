// A worker's steps, counted from the START of its transcript: the number is
// the same after a daemon restart, and never falls because a watcher skipped
// ahead. Read on request only (a panel or a row on screen asks), and only what
// was appended since the last request.

import { WORKER_STEPS_SHOWN, workerStep, type WorkerStep, type WorkerStepsReply } from '../../shared/workerNow';
import { readRange, statTranscript } from './readTail';
import { PARSERS } from './TranscriptActivityWatcher';

/** Read at a time, and at most in one request: a longer file is caught up
 *  over the next ones. */
const CHUNK_BYTES = 1024 * 1024;
const REQUEST_BYTES = 8 * CHUNK_BYTES;
/** A record longer than this is passed over (a picture, a huge result). */
const RECORD_BYTES = 4 * CHUNK_BYTES;
/** Transcripts remembered between requests. */
const MAX_FILES = 64;

interface Tally { ino: number; offset: number; /** Inside a record being passed over. */ skipping?: boolean; count: number; startedAt?: number; lastAt?: number; recent: WorkerStep[] }

export class WorkerStepReader {
  private readonly tallies = new Map<string, Tally>();

  /** The steps in `path`; null when it cannot be read or is not an agent's we
   *  can count, `reading` before its end is reached (no half number). */
  read(path: string, agent: string): WorkerStepsReply {
    const parse = Object.hasOwn(PARSERS, agent) ? PARSERS[agent] : undefined;
    const stat = parse && statTranscript(path);
    if (!parse || !stat) return null;
    let tally = this.tallies.get(path);
    // Another file under the name, or a shorter one: count it afresh.
    if (!tally || tally.ino !== stat.ino || stat.size < tally.offset) tally = { ino: stat.ino, offset: 0, count: 0, recent: [] };
    this.tallies.delete(path);
    this.tallies.set(path, tally);
    if (this.tallies.size > MAX_FILES) this.tallies.delete(this.tallies.keys().next().value as string);

    let length = CHUNK_BYTES;
    for (let spent = 0; tally.offset < stat.size; spent += length) {
      if (spent >= REQUEST_BYTES) return 'reading';
      const raw = readRange(path, tally.offset, Math.min(length, stat.size - tally.offset));
      if (!raw || raw.length === 0) return null;
      const end = raw.lastIndexOf(0x0a);
      if (end < 0) {
        // The last record is still being written, or is longer than a chunk.
        if (tally.skipping || raw.length >= RECORD_BYTES) {
          tally.skipping = true;
          tally.offset += raw.length;
          continue;
        }
        if (tally.offset + raw.length >= stat.size) break;
        length *= 2;
        continue;
      }
      const from = tally.skipping ? raw.indexOf(0x0a) : 0;
      tally.skipping = false;
      for (const line of raw.subarray(from, Math.max(from, end)).toString('utf8').split('\n')) if (line) this.note(tally, parse(line, 0));
      tally.offset += end + 1;
      length = CHUNK_BYTES;
    }
    const { count, startedAt, lastAt, recent } = tally;
    return { count, ...(startedAt !== undefined ? { startedAt } : {}), ...(lastAt !== undefined ? { lastAt } : {}), recent: [...recent] };
  }

  private note(tally: Tally, events: ReturnType<(typeof PARSERS)[string]>): void {
    for (const event of events) {
      if (event.ts !== undefined) { tally.startedAt ??= event.ts; tally.lastAt = event.ts; }
      if (event.kind !== 'tool_use') continue;
      tally.count += 1;
      const step = workerStep(event.argSummary);
      if (!step) continue;
      tally.recent.push(step);
      if (tally.recent.length > WORKER_STEPS_SHOWN) tally.recent.shift();
    }
  }
}
