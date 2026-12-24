// A worker's steps, counted from the START of its transcript: the number is
// the same after a daemon restart, and never falls because a watcher skipped
// ahead. Read on request only (a panel or a row on screen asks), and only what
// was appended since the last request.

import { WORKER_STEPS_SHOWN, workerStep, type WorkerStep, type WorkerStepsReply } from '../../shared/workerNow';
import { readRange, statTranscript } from './readTail';
import { PARSERS, type ParseLine } from './TranscriptActivityWatcher';

/** The daemon carries every terminal's output, so a read holds it for a slice
 *  only and goes on after a pause; the clock is looked at after each record. */
export const SLICE_MS = 10;
const PAUSE_MS = 30;
const CHUNK_BYTES = 256 * 1024;
/** A record longer than this is passed over (a picture, a huge result). */
const RECORD_BYTES = 1024 * 1024;
/** Transcripts remembered between requests. */
const MAX_FILES = 64;

interface Tally { ino: number; offset: number; /** Inside a record being passed over. */ skipping?: boolean; count: number; startedAt?: number; lastAt?: number; recent: WorkerStep[] }

export class WorkerStepReader {
  private readonly tallies = new Map<string, Tally>();
  /** Files being read to their end in slices, one at a time. */
  private readonly behind = new Map<string, ParseLine>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** The steps in `path`; null when it cannot be read or is not an agent's we
   *  can count, `reading` before its end is reached (no half number): the rest
   *  is read on its own, so a later call has it. `ms`: the longest to take. */
  read(path: string, agent: string, ms = SLICE_MS): WorkerStepsReply {
    const parse = Object.hasOwn(PARSERS, agent) ? PARSERS[agent] : undefined;
    if (!parse) return null;
    if (this.behind.has(path)) return 'reading';
    const state = this.slice(path, parse, Math.min(ms, SLICE_MS));
    if (state === 'more') {
      this.behind.set(path, parse);
      this.goOn();
      return 'reading';
    }
    const tally = state && this.tallies.get(path);
    if (!tally) return null;
    const { count, startedAt, lastAt, recent } = tally;
    return { count, ...(startedAt !== undefined ? { startedAt } : {}), ...(lastAt !== undefined ? { lastAt } : {}), recent: [...recent] };
  }

  private goOn(): void {
    if (this.timer || this.behind.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const [path, parse] = this.behind.entries().next().value as [string, ParseLine];
      if (this.slice(path, parse, SLICE_MS) !== 'more') this.behind.delete(path);
      this.goOn();
    }, PAUSE_MS);
    this.timer.unref?.();
  }

  /** Reads on for `ms`: `end` once everything whole is read, null when the
   *  file cannot be read. At least one record, so it always gets on. */
  private slice(path: string, parse: ParseLine, ms: number): 'end' | 'more' | null {
    const until = performance.now() + ms;
    const stat = statTranscript(path);
    if (!stat) return null;
    let tally = this.tallies.get(path);
    // Another file under the name, or a shorter one: count it afresh.
    if (!tally || tally.ino !== stat.ino || stat.size < tally.offset) tally = { ino: stat.ino, offset: 0, count: 0, recent: [] };
    this.tallies.delete(path);
    this.tallies.set(path, tally);
    if (this.tallies.size > MAX_FILES) this.tallies.delete(this.tallies.keys().next().value as string);

    let length = CHUNK_BYTES;
    while (tally.offset < stat.size) {
      const raw = readRange(path, tally.offset, Math.min(length, stat.size - tally.offset));
      if (!raw || raw.length === 0) return null;
      const end = raw.lastIndexOf(0x0a);
      if (end < 0 && !tally.skipping && raw.length < RECORD_BYTES) {
        // The last record is still being written, or is longer than a chunk.
        if (tally.offset + raw.length >= stat.size) break;
        length *= 2;
        continue;
      }
      if (end < 0) {
        tally.skipping = true;
        tally.offset += raw.length;
      } else {
        let from = tally.skipping ? raw.indexOf(0x0a) + 1 : 0;
        tally.skipping = false;
        // Record by record: a chunk can hold hundreds, and one takes a while.
        while (from <= end) {
          const stop = raw.indexOf(0x0a, from);
          if (stop > from) this.note(tally, parse(raw.toString('utf8', from, stop), 0));
          from = stop + 1;
          if (performance.now() >= until) break;
        }
        tally.offset += from;
      }
      length = CHUNK_BYTES;
      if (performance.now() >= until && tally.offset < stat.size) return 'more';
    }
    return 'end';
  }

  private note(tally: Tally, events: ReturnType<ParseLine>): void {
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
