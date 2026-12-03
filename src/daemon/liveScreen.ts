/**
 * A pane's visible screen kept parsed between reads, so a screen read parses
 * only the bytes written since the last one instead of the whole ring.
 *
 * A live screen is a native terminal (no history) that was seeded with the
 * same replay a whole-ring read parses, and is fed the ring's newer bytes in
 * order (RingBuffer.readTail). The text snapshot feeds a ring in slices cut
 * anywhere, carrying only an unfinished UTF-8 character across them, so a
 * terminal fed the same bytes in other slices ends on the same grid: a live
 * read answers what a whole-ring read of the same bytes answers.
 *
 * It holds only while the replay it stands for would feed those bytes the same
 * way, so it is dropped and seeded again (one whole-ring parse) when:
 * - the read is at another size, or a size call reached the ring
 *   (geometryGeneration): a replay feeds bytes at the sizes recorded for them;
 * - the ring was cleared, woke from hibernation, or dropped bytes the screen
 *   has not read yet (readTail answers null);
 * - the pane's mode tracker is another one (its preamble leads the replay).
 * A terminal that grows taller allocates rows by the thousand (the vendored
 * grid's cache), megabytes per screen that it never shows. A seed whose sizes
 * grow is therefore built at its tallest size and shrunk to its first before a
 * byte is fed: the rows it later grows into are already there.
 *
 * Once a ring drops bytes a live screen already read, the two part ways. The
 * live screen is the terminal every byte written has reached; a whole-ring
 * read replays from the new oldest byte, without what the dropped bytes set:
 * the cells they drew (read as unknown, see withUnknownCells), and also the
 * cursor position, scroll region or modes they left. A live screen answers
 * what the pane's terminal shows; the replay, what can be rebuilt from the
 * ring alone.
 *
 * A read right after a lone ESC: the native text read hands an ESC it holds
 * to the parser, and the replay's next parse would read it with the byte after
 * it (IND or NEL as xterm runs them). So a feed's trailing ESC, and any DEL
 * after it, waits with the unfinished UTF-8 suffix instead (heldSuffixLength).
 * An ESC followed by another C0 control at a read is not held: the native
 * feed runs that control at once, so holding it back would differ too; its
 * IND or NEL may then end with another `wrapped` flag than the replay's.
 *
 * Screens are made on a ring's first read and dropped after LIVE_IDLE_MS
 * without one, or when their session ends (dropLiveScreens).
 */
import type { ReplayGeometry } from './RingBuffer';
import type { TextSnapshotOutcome } from './HeadlessSnapshot';
import { enqueueSnapshotJob } from './HeadlessSnapshot';
import { loadNativeTerminalCore } from '../shared/nativeTerminalCore';
import { incompleteUtf8SuffixLength } from './util/ansiStreamScan';
import { nativeSnapshotEligible, nativeTextSnapshotSelected } from './TextSnapshotBackend';
import { noteScreenParse } from './screenReadCache';
import { SNAPSHOT_YIELD_AFTER_MS } from './RustSnapshot';

/** 'pane': each stretch at the size it was written at. 'screen': the whole ring at the read's size. */
export type LiveKind = 'pane' | 'screen';

/** What a live screen reads from a ring. */
export interface LiveRing {
  readonly totalBytesWritten: number;
  readonly clearGeneration: number;
  readonly geometryGeneration: number;
  readonly lastWakeAt: number;
  readTail(fromTotal: number): { data: Buffer; end: number } | null;
}

/** The replay a whole-ring read parses, taken when a seed's turn comes. */
export interface LiveSeed {
  replay: Buffer;
  /** Sizes inside `replay` ('pane'); undefined parses it all at the read's size. */
  geometry: ReplayGeometry | undefined;
  /** The ring's lifetime byte count the replay ends at. */
  writtenAt: number;
  /** The replay draws UNKNOWN_CELL where no byte wrote. */
  marked: boolean;
}

export interface LiveRequest {
  cols: number;
  rows: number;
  undimmed: boolean;
  /** Names the pane's mode tracker (identityTag). */
  modes: string;
  /** Called on the snapshot queue when the screen is (re)seeded. */
  seed: () => LiveSeed | null;
  budgetMs?: number;
  /**
   * Read only a screen that is already open and has no UNKNOWN_CELL fill:
   * for a reader whose replay has no fill, which a filled screen does not
   * stand for. Null (the replay) otherwise; nothing is seeded.
   */
  unmarkedOnly?: boolean;
}

export type LiveAnswer = Extract<TextSnapshotOutcome, { ok: true }> & {
  /** The ring's lifetime byte count the answer describes. */
  mark: number;
  /** The screen's cells include UNKNOWN_CELL fill. */
  marked: boolean;
};

interface LiveTerminal {
  feed(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  textSnapshot(undimmed: boolean): Omit<Extract<TextSnapshotOutcome, { ok: true }>, 'ok' | 'bytesIn' | 'durationMs'>;
  dispose(): void;
}
type TerminalCtor = new (cols: number, rows: number, scrollback: number) => LiveTerminal;

/** A screen with no read for this long is dropped. */
export const LIVE_IDLE_MS = 10 * 60_000;

/** Newer bytes past this are parsed as a new seed instead: a slice this size already costs what a replay does. */
export const LIVE_FEED_MAX_BYTES = 1024 * 1024;

/** After a seed ran out of budget, reads of that screen use the replay for this long instead of paying a seed's budget first. */
export const LIVE_SEED_RETRY_MS = 60_000;

const SLICE_BYTES = 256 * 1024;

/** As the native feed holds an ESC still waiting for its final byte (MAX_HELD in native_core.rs). */
const MAX_HELD_ESC = 256;

interface Live {
  term: LiveTerminal;
  fedTo: number;
  carry: Buffer;
  cols: number;
  rows: number;
  clears: number;
  geometry: number;
  wokeAt: number;
  modes: string;
  marked: boolean;
  idle: NodeJS.Timeout | null;
}

interface Slot {
  live: Live | null;
  /** Reads of one screen run one at a time. */
  turn: Promise<unknown>;
  /** No seed before this (performance.now()): the last one ran out of budget. */
  seedAfter: number;
}

const slots = new WeakMap<object, Map<LiveKind, Slot>>();
let open = 0;

function terminalCtor(): TerminalCtor | null {
  try {
    const core = loadNativeTerminalCore('text-v1') as unknown as { NativeTerminal?: TerminalCtor };
    return typeof core.NativeTerminal === 'function' ? core.NativeTerminal : null;
  } catch {
    return null;
  }
}

/** Live screens open now, daemon-wide (diagnostics and tests). */
export function liveScreenCount(): number {
  return open;
}

function drop(slot: Slot, reason: string, kind: LiveKind): void {
  const live = slot.live;
  if (!live) return;
  slot.live = null;
  open--;
  if (live.idle) clearTimeout(live.idle);
  try { live.term.dispose(); } catch { /* already gone */ }
  noteScreenParse(`${kind}-live-drop-${reason}`, 0, 0);
}

function touch(slot: Slot, kind: LiveKind): void {
  const live = slot.live;
  if (!live) return;
  if (live.idle) clearTimeout(live.idle);
  live.idle = setTimeout(() => { if (slot.live === live) drop(slot, 'idle', kind); }, LIVE_IDLE_MS);
  live.idle.unref?.();
}

/** Why `live` no longer stands for a replay of `ring` at this request, or null. */
function staleReason(live: Live, ring: LiveRing, kind: LiveKind, req: LiveRequest): string | null {
  if (live.cols !== req.cols || live.rows !== req.rows) return 'size';
  if (live.clears !== ring.clearGeneration) return 'cleared';
  if (live.wokeAt !== ring.lastWakeAt) return 'woke';
  if (kind === 'pane' && live.geometry !== ring.geometryGeneration) return 'marks';
  if (live.modes !== req.modes) return 'modes';
  return null;
}

/**
 * The bytes at the end of `slice` a feed holds for the next one: an unfinished
 * UTF-8 character, as the replay does, or a trailing ESC with only DEL after
 * it (see the top of this file).
 */
function heldSuffixLength(slice: Buffer): number {
  const utf8 = incompleteUtf8SuffixLength(slice);
  if (utf8) return utf8;
  let at = slice.length;
  while (at > 0 && slice[at - 1] === 0x7f) at--;
  return at > 0 && slice[at - 1] === 0x1b && slice.length - (at - 1) <= MAX_HELD_ESC ? slice.length - (at - 1) : 0;
}

/** Feed `bytes` after `carry`, holding back what heldSuffixLength names. */
function feedSlices(term: LiveTerminal, carry: Buffer, bytes: Buffer): Buffer {
  const data = carry.length ? Buffer.concat([carry, bytes]) : bytes;
  let rest: Buffer = Buffer.alloc(0);
  for (let offset = 0; offset < data.length;) {
    const end = Math.min(offset + SLICE_BYTES, data.length);
    const pending = heldSuffixLength(data.subarray(offset, end));
    const slice = data.subarray(offset, end - pending);
    if (end === data.length) { rest = Buffer.from(data.subarray(end - pending)); offset = end; }
    else offset = end - pending;
    if (slice.length) term.feed(slice);
  }
  return rest;
}

/**
 * feedSlices for a seed, which parses a whole ring: after each slice, `pace`
 * yields to the event loop as the text snapshot does, and answers false once
 * the budget is spent (null: stop).
 */
async function feedSeed(term: LiveTerminal, carry: Buffer, bytes: Buffer, pace: () => Promise<boolean>): Promise<Buffer | null> {
  const data = carry.length ? Buffer.concat([carry, bytes]) : bytes;
  let rest: Buffer = Buffer.alloc(0);
  for (let offset = 0; offset < data.length;) {
    const end = Math.min(offset + SLICE_BYTES, data.length);
    const pending = heldSuffixLength(data.subarray(offset, end));
    const slice = data.subarray(offset, end - pending);
    if (end === data.length) { rest = Buffer.from(data.subarray(end - pending)); offset = end; }
    else offset = end - pending;
    if (slice.length) {
      term.feed(slice);
      if (!(await pace())) return null;
    }
  }
  return rest;
}

function answer(term: LiveTerminal, undimmed: boolean, bytesIn: number, started: number, mark: number, marked: boolean): LiveAnswer {
  return { ok: true, ...term.textSnapshot(undimmed), bytesIn, durationMs: performance.now() - started, mark, marked };
}

/**
 * Parse `seed` into a new terminal on the snapshot queue's turn, exactly as
 * the text snapshot does (RustSnapshot: slices, sizes at their offsets, the
 * read's size last), and kept as the slot's screen. Null when the native path cannot answer (no module,
 * input past its limits, budget, a refusal): the caller reads the replay.
 */
async function seedScreen(slot: Slot, ring: LiveRing, kind: LiveKind, req: LiveRequest, Ctor: TerminalCtor, reason: string): Promise<LiveAnswer | null> {
  return enqueueSnapshotJob(async () => {
    const started = performance.now();
    const seed = req.seed();
    if (!seed) return null;
    // What the replay describes, taken in the same step as its copy: the parse
    // below yields, and a clear or a size call meanwhile must still make the
    // next read seed again.
    const at = { clears: ring.clearGeneration, geometry: ring.geometryGeneration, wokeAt: ring.lastWakeAt };
    const request = { cols: req.cols, rows: req.rows, scrollback: 0, initial: seed.replay, geometry: seed.geometry };
    if (!nativeSnapshotEligible(request)) { noteScreenParse(`${kind}-live-skip-limits`, 0, 0); return null; }
    const sizes = [seed.geometry?.start ?? { cols: req.cols, rows: req.rows }, ...(seed.geometry?.changes ?? []), { cols: req.cols, rows: req.rows }];
    let term: LiveTerminal | null = null;
    try {
      let cols = sizes[0].cols;
      // Built at the tallest size, then shrunk before any byte: see the top of this file.
      let rows = Math.max(...sizes.map((size) => Math.max(1, Math.floor(size.rows))));
      const created = new Ctor(cols, rows, 0);
      term = created;
      const resize = (c: number, r: number) => {
        c = Math.max(1, Math.floor(c)); r = Math.max(1, Math.floor(r));
        if (c !== cols || r !== rows) { created.resize(c, r); cols = c; rows = r; }
      };
      resize(sizes[0].cols, sizes[0].rows);
      const budget = req.budgetMs ?? 4000;
      // As the text snapshot paces its parse (RustSnapshot, #3510).
      let since = performance.now();
      const pace = async (): Promise<boolean> => {
        if (performance.now() - since >= SNAPSHOT_YIELD_AFTER_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          since = performance.now();
        }
        return performance.now() - started <= budget;
      };
      const overBudget = (): null => {
        created.dispose();
        // The replay the caller reads next has a budget of its own: later reads
        // go straight to it for a while instead of paying both each time.
        slot.seedAfter = performance.now() + LIVE_SEED_RETRY_MS;
        noteScreenParse(`${kind}-live-skip-budget`, 0, 0);
        return null;
      };
      let carry: Buffer | null = Buffer.alloc(0);
      let offset = 0;
      for (const change of seed.geometry?.changes ?? []) {
        const at = Number.isFinite(change.offset) ? Math.max(offset, Math.min(seed.replay.length, Math.floor(change.offset))) : offset;
        if (at > offset) carry = await feedSeed(created, carry, seed.replay.subarray(offset, at), pace);
        if (!carry) return overBudget();
        offset = at;
        resize(change.cols, change.rows);
      }
      if (offset < seed.replay.length) carry = await feedSeed(created, carry, seed.replay.subarray(offset), pace);
      if (!carry) return overBudget();
      resize(req.cols, req.rows);
      const out = answer(term, req.undimmed, seed.replay.length, started, seed.writtenAt, seed.marked);
      if (!(out.bufferType === 'normal' || out.bufferType === 'alternate') || !Array.isArray(out.rows)) { term.dispose(); return null; }
      // The whole-ring parse it stands for, counted as one.
      noteScreenParse(kind, out.durationMs, seed.replay.length);
      drop(slot, 'replaced', kind);
      slot.live = {
        term, fedTo: seed.writtenAt, carry, cols: req.cols, rows: req.rows,
        clears: at.clears, geometry: at.geometry, wokeAt: at.wokeAt,
        modes: req.modes, marked: seed.marked, idle: null,
      };
      open++;
      noteScreenParse(`${kind}-live-seed-${reason}`, 0, 0);
      touch(slot, kind);
      return out;
    } catch {
      try { term?.dispose(); } catch { /* already gone */ }
      noteScreenParse(`${kind}-live-skip-error`, 0, 0);
      return null;
    }
  });
}

/**
 * The visible grid of `ring` at the request's size, from its live screen,
 * fed the bytes written since its last read, or seeded when it has none or no
 * longer stands for the replay. Null when the native path cannot answer: the
 * caller reads the replay as before.
 */
export function readLiveScreen(owner: object, ring: LiveRing, kind: LiveKind, req: LiveRequest): Promise<LiveAnswer | null> {
  // Only where the replay reads natively too (WMUX_RUST_SNAPSHOT, the module's circuit).
  if (!nativeTextSnapshotSelected()) return Promise.resolve(null);
  const Ctor = terminalCtor();
  if (!Ctor) return Promise.resolve(null);
  let byKind = slots.get(owner);
  if (!byKind) slots.set(owner, (byKind = new Map()));
  let slot = byKind.get(kind);
  if (!slot) byKind.set(kind, (slot = { live: null, turn: Promise.resolve(), seedAfter: 0 }));
  const s = slot;
  const run = s.turn.then(async (): Promise<LiveAnswer | null> => {
    const live = s.live;
    if (req.unmarkedOnly && (!live || live.marked)) {
      noteScreenParse(`${kind}-live-skip-${live ? 'marked' : 'none'}`, 0, 0);
      return null;
    }
    let reason = 'first';
    if (live) {
      const stale = staleReason(live, ring, kind, req);
      if (stale) {
        reason = stale;
        drop(s, stale, kind);
      } else {
        const started = performance.now();
        const tail = ring.readTail(live.fedTo);
        if (!tail) {
          reason = 'evicted';
          drop(s, reason, kind);
        } else if (tail.data.length > LIVE_FEED_MAX_BYTES) {
          reason = 'large';
          drop(s, reason, kind);
        } else {
          try {
            live.carry = feedSlices(live.term, live.carry, tail.data);
            live.fedTo = tail.end;
            const out = answer(live.term, req.undimmed, tail.data.length, started, tail.end, live.marked);
            noteScreenParse(`${kind}-live`, out.durationMs, tail.data.length);
            touch(s, kind);
            return out;
          } catch {
            reason = 'error';
            drop(s, reason, kind);
          }
        }
      }
    }
    if (req.unmarkedOnly) return null;
    if (performance.now() < s.seedAfter) {
      noteScreenParse(`${kind}-live-skip-budget-held`, 0, 0);
      return null;
    }
    return seedScreen(s, ring, kind, req, Ctor, reason);
  });
  s.turn = run.catch(() => undefined);
  return run;
}

/** Drop `owner`'s live screens now (a session that went away). */
export function dropLiveScreens(owner: object): void {
  const byKind = slots.get(owner);
  if (!byKind) return;
  for (const [kind, slot] of byKind) drop(slot, 'closed', kind);
  slots.delete(owner);
}
