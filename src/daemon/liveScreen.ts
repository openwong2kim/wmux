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
 * A 'pane' screen (sizes as recorded) is not kept when its seed grows the
 * grid (a taller size after a shorter one): a grown grid keeps rows for
 * history it never shows, megabytes per screen.
 *
 * Once a ring drops its oldest bytes, a whole-ring read starts from the new
 * oldest byte, while a live screen still holds what the dropped bytes drew.
 * Its cells are then known where a replay reads them as unknown (see
 * withUnknownCells); every other cell is the same.
 *
 * Screens are made on a ring's first read and dropped after LIVE_IDLE_MS
 * without one.
 */
import type { ReplayGeometry } from './RingBuffer';
import type { TextSnapshotOutcome } from './HeadlessSnapshot';
import { enqueueSnapshotJob } from './HeadlessSnapshot';
import { loadNativeTerminalCore } from '../shared/nativeTerminalCore';
import { incompleteUtf8SuffixLength } from './util/ansiStreamScan';
import { nativeSnapshotEligible } from './TextSnapshotBackend';
import { noteScreenParse } from './screenReadCache';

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

const SLICE_BYTES = 256 * 1024;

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

/** Feed `bytes` after `carry`, holding back an unfinished UTF-8 character as the replay does. */
function feedSlices(term: LiveTerminal, carry: Buffer, bytes: Buffer): Buffer {
  const data = carry.length ? Buffer.concat([carry, bytes]) : bytes;
  let rest: Buffer = Buffer.alloc(0);
  for (let offset = 0; offset < data.length;) {
    const end = Math.min(offset + SLICE_BYTES, data.length);
    const pending = incompleteUtf8SuffixLength(data.subarray(offset, end));
    const slice = data.subarray(offset, end - pending);
    if (end === data.length) { rest = Buffer.from(data.subarray(end - pending)); offset = end; }
    else offset = end - pending;
    if (slice.length) term.feed(slice);
  }
  return rest;
}

/** A 'pane' seed's sizes in order grow the grid when one has more rows than the one before. */
function grows(sizes: Array<{ cols: number; rows: number }>): boolean {
  for (let i = 1; i < sizes.length; i++) if (sizes[i].rows > sizes[i - 1].rows) return true;
  return false;
}

function answer(term: LiveTerminal, undimmed: boolean, bytesIn: number, started: number, mark: number, marked: boolean): LiveAnswer {
  return { ok: true, ...term.textSnapshot(undimmed), bytesIn, durationMs: performance.now() - started, mark, marked };
}

/**
 * Parse `seed` into a new terminal on the snapshot queue's turn, exactly as
 * the text snapshot does (RustSnapshot: slices, sizes at their offsets, the
 * read's size last). Kept as the slot's screen unless it is a 'pane' seed
 * that grows the grid. Null when the native path cannot answer (no module,
 * input past its limits, budget, a refusal): the caller reads the replay.
 */
async function seedScreen(slot: Slot, ring: LiveRing, kind: LiveKind, req: LiveRequest, Ctor: TerminalCtor, reason: string): Promise<LiveAnswer | null> {
  return enqueueSnapshotJob(async () => {
    const started = performance.now();
    const seed = req.seed();
    if (!seed) return null;
    const request = { cols: req.cols, rows: req.rows, scrollback: 0, initial: seed.replay, geometry: seed.geometry };
    if (!nativeSnapshotEligible(request)) { noteScreenParse(`${kind}-live-skip-limits`, 0, 0); return null; }
    const sizes = [seed.geometry?.start ?? { cols: req.cols, rows: req.rows }, ...(seed.geometry?.changes ?? []), { cols: req.cols, rows: req.rows }];
    const keep = kind === 'screen' || !grows(sizes);
    let term: LiveTerminal | null = null;
    try {
      let cols = sizes[0].cols;
      let rows = sizes[0].rows;
      const created = new Ctor(cols, rows, 0);
      term = created;
      const resize = (c: number, r: number) => {
        c = Math.max(1, Math.floor(c)); r = Math.max(1, Math.floor(r));
        if (c !== cols || r !== rows) { created.resize(c, r); cols = c; rows = r; }
      };
      const budget = req.budgetMs ?? 4000;
      let carry: Buffer = Buffer.alloc(0);
      let offset = 0;
      for (const change of seed.geometry?.changes ?? []) {
        const at = Number.isFinite(change.offset) ? Math.max(offset, Math.min(seed.replay.length, Math.floor(change.offset))) : offset;
        if (at > offset) carry = feedSlices(term, carry, seed.replay.subarray(offset, at));
        offset = at;
        resize(change.cols, change.rows);
        if (performance.now() - started > budget) { term.dispose(); return null; }
      }
      if (offset < seed.replay.length) carry = feedSlices(term, carry, seed.replay.subarray(offset));
      resize(req.cols, req.rows);
      const out = answer(term, req.undimmed, seed.replay.length, started, seed.writtenAt, seed.marked);
      if (!(out.bufferType === 'normal' || out.bufferType === 'alternate') || !Array.isArray(out.rows)) { term.dispose(); return null; }
      // The whole-ring parse it stands for, counted as one.
      noteScreenParse(kind, out.durationMs, seed.replay.length);
      if (!keep) {
        term.dispose();
        noteScreenParse(`${kind}-live-skip-grows`, 0, 0);
        return out;
      }
      drop(slot, 'replaced', kind);
      slot.live = {
        term, fedTo: seed.writtenAt, carry, cols: req.cols, rows: req.rows,
        clears: ring.clearGeneration, geometry: ring.geometryGeneration, wokeAt: ring.lastWakeAt,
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
  const Ctor = terminalCtor();
  if (!Ctor) return Promise.resolve(null);
  let byKind = slots.get(owner);
  if (!byKind) slots.set(owner, (byKind = new Map()));
  let slot = byKind.get(kind);
  if (!slot) byKind.set(kind, (slot = { live: null, turn: Promise.resolve() }));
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
