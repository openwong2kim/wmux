import { terminalCoreSelection } from '../shared/terminalCoreSettings';
import { open, writeFile, rename, unlink } from 'node:fs/promises';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  statSync,
  writeSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  readdirSync,
} from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';
import {
  createNativeAllocReporter,
  isNativeAllocFailure,
  loadNativeTerminalCore,
  reportNativeFallback,
  type NativeRingStorage,
  type NativeOutputChunk,
} from '../shared/nativeTerminalCore';
import { bufferMetaPath, encodeBufferMeta, readBufferDump, TAIL_CHECK_BYTES, type BufferFileId } from './bufferDumpFile';

// Pattern that identifies temporary buffer files produced by
// dumpToFile / dumpToFileSyncAtomic. Recovery / dump-readers must skip
// these; they may exist briefly between the tmp write and the rename.
const TMP_SUFFIX_RE = /\.tmp\.[0-9a-f]+$/;

// Windows-only: an antivirus real-time scan or a concurrent reader can hold a
// transient handle on the destination `.buf`, making the final rename fail
// EPERM / EACCES / EBUSY. The lock releases within tens of ms, so a bounded
// backoff retry clears it instead of leaving the session dirty (which would
// re-dump the full multi-MB ring every 30 s tick — pure churn). POSIX rename is
// atomic and never hits this, so the retry is gated on win32.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_BACKOFFS_MS = [20, 50, 100, 200]; // ≤ +370 ms, trivial vs the 30 s tick

// Per-DESTINATION serialization for the ASYNC dumps (codex #4). The rename
// retry widens a pre-existing race: the async call sites — the 30 s snapshot
// tick, the interrupted-session dump, and the async shutdown dump — can each
// dump the SAME session path, and a retry-delayed older dump could otherwise
// rename AFTER a newer one and restore stale scrollback. Atomic rename
// guarantees integrity, not freshness. Chaining dumps to the same path (keyed
// by the destination, the actual shared resource) makes the newest-enqueued
// dump land last. The map entry is deleted once the chain tail resolves, so it
// never grows unbounded.
//
// The SYNC exit path (dumpToFileSyncAtomic) is deliberately NOT chained: it is
// the terminal last-word write in the Windows process.on('exit') handler, where
// no event loop is left to await a chain, and it runs after the async shutdown
// body has settled — so it is already the freshest, final write by construction
// (GLM P3: this is a doc clarification, not a gap).
const dumpChains = new Map<string, Promise<void>>();

/**
 * Fixed-size circular byte buffer for storing ConPTY output per session.
 * Preserves raw bytes including ANSI escape sequences without any filtering.
 * When the buffer is full, the oldest data is overwritten.
 */
/**
 * Initial physical allocation for a new buffer. The ring grows from here by
 * doubling, up to its configured ceiling, so an idle session that prints
 * little holds only ~64 KB instead of the full multi-MB ceiling (the default
 * is 8 MB/session). Buffers whose ceiling is already ≤ this value allocate
 * their ceiling outright and behave as a classic fixed ring.
 */
const INITIAL_PHYSICAL_BYTES = 64 * 1024;

/** A PTY size change at a point in the byte stream. `at` is a lifetime
 *  offset (totalBytesWritten when the change took effect). */
interface GeometryMark {
  at: number;
  cols: number;
  rows: number;
}

/**
 * The sizes the stored bytes were written at, relative to a readAll() copy:
 * `start` applies from byte 0, and each change applies from its `offset` on.
 * A replay that parses the whole ring at one width re-wraps history written
 * at another — cursor-up redraws (Claude Code's inline TUI) then land on the
 * wrong rows and stack into garbled frames. Replaying each stretch at its own
 * width and resizing after (which reflows like the live terminal did) avoids it.
 */
export interface ReplayGeometry {
  start: { cols: number; rows: number };
  changes: Array<{ offset: number; cols: number; rows: number }>;
}

/** Bound on remembered size changes inside the ring window. A divider drag
 *  sends a burst of them; past this the oldest in-window ones are merged into
 *  the start size (a replay of that stretch is no worse than before this log). */
const MAX_GEOMETRY_MARKS = 256;

/** Raw size of one closed chunk of a compressed ring (see `compress`). Terminal
 *  output shrinks ~11× at this size; smaller chunks compress worse. */
const RING_CHUNK_BYTES = 256 * 1024;
/**
 * The most bytes a `.buf` append reads with readTail, on the JS thread (a
 * compressed rust ring decompresses them there, about 1 ms for 2 MiB). A
 * bigger delta is read whole with readAllAsync, decompressed in a worker.
 */
export const SYNC_TAIL_MAX_BYTES = 2 * 1024 * 1024;
// Quality 1: ~900 MB/s to compress and ~1.2 GB/s to read back, so a write
// pays well under a millisecond per chunk and an 8 MB readAll() a few.
const RING_CHUNK_BROTLI = {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 1,
    [zlibConstants.BROTLI_PARAM_SIZE_HINT]: RING_CHUNK_BYTES,
  },
};

export class RingBuffer {
  // A rust ring holds its bytes here, except while hibernated: then this is
  // undefined and the node fields below describe the ring (see hibernate()).
  private native?: NativeRingStorage;
  private NativeRing?: new (capacity: number, compress?: boolean) => NativeRingStorage; // re-creates it on wake
  // Lifetime offset of the native ring's first byte: a ring re-created on wake
  // counts from 0, so this keeps totalBytesWritten monotonic across wakes.
  private nativeBase = 0;
  private disposed = false;
  readonly backend: 'node' | 'rust';
  private buffer: Buffer;
  private readonly capacity: number;  // logical ceiling — the max this ring will ever hold
  private lastWrite = 0;              // performance.now() of the last write (lastWriteAt)
  private physical: number;           // bytes currently allocated (<= capacity), grown on demand
  private writePos: number;   // next write position (0..physical-1)
  private length: number;     // bytes currently stored (<= physical)
  private totalWritten: number; // monotonic lifetime count (used as byte offset for PromptEventLog)
  private geometry: GeometryMark[] = []; // size changes, oldest first (see ReplayGeometry)
  /** The newest mark is provisional: the next mark replaces it (see noteGeometry). */
  private geometryTailProvisional = false;
  // Idle hibernation (see BufferHibernation.ts): while
  // `hibernatedPath` is set, `buffer` is released and the stored bytes live
  // only in that `.buf`. `length`, `totalWritten` and `geometry` stay in
  // memory, so every offset consumer is unaffected; the bytes come back
  // synchronously on the first read or write (wake()).
  private hibernatedPath: string | null = null;
  private hibernatedFileBytes = 0; // what that `.buf` held when it was released
  private releasedBytes = 0;
  // Output that arrived while the `.buf` could not be read back: it follows
  // the file's bytes and joins them on the next successful wake. Always fewer
  // than `capacity` bytes (it replaces the file once it fills the ring), and
  // kept even after a dump writes it to the file (`appendedBytes` of it).
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private appendedBytes = 0;
  private wakeFailing = false; // the current failure episode is counted
  private nextWriteWakeAt = 0; // output retries a failing wake at most this often
  // The ALLOC_FAILED error of the last wake when the native ring refused its
  // allocation (not when the file could not be read); null otherwise. A
  // reader rethrows it, a dump inside the backoff skips the wake.
  private wakeRefusal: unknown = null;
  private wokeAt = 0;
  private mutations = 0; // bumps on every content change, including clear()
  private clears = 0; // bumps on every clear(); see clearGeneration
  private geometryGen = 0; // bumps on every size call; see geometryGeneration
  private lastDump: { path: string; mutations: number } | null = null;
  // What the `.buf` this ring last dumped to holds: the stream bytes
  // [end - fileBytes, end), with a sidecar naming the ring's part when `meta`
  // (bufferDumpFile.ts). Null when unknown: the next dump rewrites the file.
  private dumpFile: { path: string; fileBytes: number; end: number; clears: number; meta: boolean } | null = null;
  // The `.buf` an async append holds open; see dumpToFileSyncAtomic.
  private appendingTo: string | null = null;
  // `config.session.ringCompression` on the node backend: the stored bytes are
  // closed `chunkSize` chunks, brotli-compressed, oldest first, then an open
  // uncompressed tail in `buffer` [0..writePos). `length` still counts raw
  // bytes; the first `chunkSkip` raw bytes of the first chunk are already
  // outside the window. A rust ring compresses inside the native ring instead
  // (`nativeCompress`, ring_pack.rs); every read returns the same raw bytes.
  private readonly compress: boolean;
  private readonly nativeCompress: boolean;
  private readonly chunkSize: number;
  private chunks: Buffer[] = [];
  private chunkSkip = 0;
  private chunkBytes = 0; // compressed bytes held in `chunks`
  // A native call that refused an allocation (isNativeAllocFailure) left the
  // native ring as it was. Output it refused is counted here and is not in the
  // ring: no offset moves for it, so every reader's offsets stay exact.
  private allocDropped = 0;
  // While set (epoch ms), a full `pending` is trimmed instead of re-trying the
  // native ring a refused allocation just failed to re-create (writeWhileAsleep).
  private allocRetryAt = 0;
  // The `.buf` of a sleeping ring holds bytes the ring no longer counts (see
  // keepNewestPending): the next dump rewrites it even with nothing pending.
  private fileRewriteDue = false;
  /** Names the session in log lines (see options.label). */
  label: string | undefined;
  private readonly reportAllocFailure = createNativeAllocReporter('ring', () => this.label);

  constructor(
    capacityBytes: number,
    backend: 'node' | 'rust' = terminalCoreSelection() === 'rust' ? 'rust' : 'node',
    options: { compress?: boolean; label?: string } = {},
  ) {
    if (capacityBytes <= 0 || !Number.isInteger(capacityBytes)) {
      throw new Error('capacityBytes must be a positive integer');
    }
    this.capacity = capacityBytes;
    this.label = options.label;
    if (backend === 'rust') {
      try {
        this.NativeRing = loadNativeTerminalCore('ring-v1').NativeRing;
        this.native = new this.NativeRing(capacityBytes, options.compress === true);
      }
      catch { reportNativeFallback('ring'); }
    }
    this.backend = this.native ? 'rust' : 'node';
    this.compress = options.compress === true && this.backend === 'node';
    this.nativeCompress = options.compress === true && this.backend === 'rust';
    this.chunkSize = Math.min(RING_CHUNK_BYTES, capacityBytes);
    this.physical = Math.min(INITIAL_PHYSICAL_BYTES, capacityBytes);
    this.buffer = Buffer.alloc(this.native ? 0 : this.physical);
    this.writePos = 0;
    this.length = 0;
    this.totalWritten = 0;
  }

  /**
   * Grow the physical allocation so it can hold at least `needed` bytes
   * linearly, doubling each step and clamping at the ceiling. No-op once the
   * allocation already covers `needed` or has reached the ceiling. Existing
   * contents are copied in logical order (oldest→newest) into the new buffer,
   * which also un-wraps the ring (writePos = length) — safe because after a
   * grow the stored length is strictly below the new physical size.
   */
  private ensureCapacity(needed: number): void {
    if (this.physical >= this.capacity || needed <= this.physical) return;
    let next = this.physical;
    while (next < needed && next < this.capacity) next *= 2;
    next = Math.min(next, this.capacity);
    if (next === this.physical) return;

    const grown = Buffer.alloc(next);
    // Copy directly into the new allocation: readAll() would allocate and
    // copy the entire history once more during every growth step.
    const start = this.length < this.physical ? 0 : this.writePos;
    const tailLength = Math.min(this.length, this.physical - start);
    this.buffer.copy(grown, 0, start, start + tailLength);
    if (tailLength < this.length) {
      this.buffer.copy(grown, tailLength, 0, this.length - tailLength);
    }
    this.buffer = grown;
    this.physical = next;
    this.writePos = this.length; // length < next, so no wrap
  }

  /**
   * Write data into the ring buffer.
   * If data exceeds capacity, only the last `capacity` bytes are preserved.
   */
  write(data: Buffer): void {
    if (this.disposed) throw new Error('Ring disposed');
    const dataLen = data.length;
    if (dataLen === 0) return;
    this.lastWrite = performance.now();
    if (!this.wake(false)) { this.writeWhileAsleep(data); return; }
    this.mutations++;
    if (this.native) {
      try { this.native.write(data); }
      catch (error) { this.dropRefused(error, dataLen); }
      return;
    }

    this.totalWritten += dataLen;
    if (this.compress) { this.writeCompressed(data); return; }

    // Grow toward the ceiling so this write lands without prematurely
    // overwriting still-young data. Once at the ceiling the ring wraps.
    this.ensureCapacity(this.length + dataLen);

    // If incoming data is larger than the current allocation, only keep the tail
    if (dataLen >= this.physical) {
      const offset = dataLen - this.physical;
      data.copy(this.buffer, 0, offset, dataLen);
      this.writePos = 0;
      this.length = this.physical;
      return;
    }

    // How much space from writePos to end of buffer
    const spaceToEnd = this.physical - this.writePos;

    if (dataLen <= spaceToEnd) {
      // Fits without wrapping
      data.copy(this.buffer, this.writePos);
    } else {
      // Wraps around
      data.copy(this.buffer, this.writePos, 0, spaceToEnd);
      data.copy(this.buffer, 0, spaceToEnd, dataLen);
    }

    this.writePos = (this.writePos + dataLen) % this.physical;
    this.length = Math.min(this.length + dataLen, this.physical);
  }

  /**
   * write() for a compressed ring: append to the open tail, compress it into a
   * closed chunk each time it fills, then drop the oldest raw bytes past
   * `capacity` (whole chunks, then a skip into the first one).
   */
  private writeCompressed(data: Buffer): void {
    // Only the newest `capacity` bytes can survive this write.
    if (data.length > this.capacity) data = data.subarray(data.length - this.capacity);
    let done = 0;
    while (done < data.length) {
      const want = Math.min(this.writePos + data.length - done, this.chunkSize);
      if (want > this.physical) {
        // The tail grows like the plain ring, by doubling, up to one chunk.
        let next = this.physical;
        while (next < want) next *= 2;
        const grown = Buffer.alloc(Math.min(next, this.chunkSize));
        this.buffer.copy(grown, 0, 0, this.writePos);
        this.buffer = grown;
        this.physical = grown.length;
      }
      const n = Math.min(this.physical - this.writePos, data.length - done);
      data.copy(this.buffer, this.writePos, done, done + n);
      this.writePos += n;
      done += n;
      if (this.writePos === this.chunkSize) {
        const chunk = brotliCompressSync(this.buffer, RING_CHUNK_BROTLI);
        this.chunks.push(chunk);
        this.chunkBytes += chunk.length;
        this.writePos = 0;
      }
    }
    // The tail is under one chunk, never more than `capacity`, so the excess
    // always lies inside the closed chunks.
    let excess = this.chunks.length * this.chunkSize - this.chunkSkip + this.writePos - this.capacity;
    while (excess > 0 && excess >= this.chunkSize - this.chunkSkip) {
      excess -= this.chunkSize - this.chunkSkip;
      this.chunkBytes -= this.chunks[0].length;
      this.chunks.shift();
      this.chunkSkip = 0;
    }
    if (excess > 0) this.chunkSkip += excess;
    this.length = this.chunks.length * this.chunkSize - this.chunkSkip + this.writePos;
  }

  /** Retain a transport-owned chunk without sending its bytes back through JS. */
  writeNativeChunk(chunk: NativeOutputChunk): void {
    if (this.disposed) throw new Error('Ring disposed');
    // Hibernated (no native ring): write() wakes it, or holds the bytes.
    if (chunk.byteLength === 0) return;
    this.lastWrite = performance.now();
    if (this.native?.writeChunk) {
      this.mutations++;
      try { this.native.writeChunk(chunk); }
      catch (error) { this.dropRefused(error, chunk.byteLength); }
      return;
    }
    let bytes: Buffer;
    try { bytes = chunk.readBytes(); }
    catch (error) { this.dropRefused(error, chunk.byteLength); return; }
    this.write(bytes);
  }

  /**
   * Output the native ring refused to store (a refused allocation): counted,
   * logged (rate-limited) and dropped. Any other error is rethrown as before.
   */
  private dropRefused(error: unknown, bytes: number): void {
    if (!isNativeAllocFailure(error)) throw error;
    this.allocDropped += bytes;
    RingBuffer.allocDroppedBytes += bytes;
    this.reportAllocFailure(error, `${bytes} bytes of output not stored (${this.allocDropped} in all)`);
  }

  /** Output this ring dropped because the native ring refused an allocation. */
  get droppedBytes(): number {
    return this.allocDropped;
  }

  /** Every ring's dropped output, daemon-wide (diagnostics). */
  static allocDroppedBytes = 0;

  /**
   * Total bytes ever written to this buffer over its lifetime (monotonic).
   * Used by PromptEventLog as a stable offset even after the ring wraps.
   */
  get totalBytesWritten(): number {
    if (this.native) return this.nativeBase + this.native.totalBytesWritten;
    return this.totalWritten;
  }

  /**
   * Bumps on every clear(). The history restarts there while
   * totalBytesWritten does not move, so a reader that locates bytes by the
   * lifetime counter across an await (SessionPipe's attach flush) compares
   * this too: a changed generation means the bytes before it are gone.
   */
  get clearGeneration(): number {
    return this.clears;
  }

  /** Capture inside the shared snapshot slot; callers own the frozen copy. */
  freezeNative() {
    let frozen: ReturnType<NativeRingStorage['freeze']> | undefined;
    try {
      if (this.backend === 'rust') this.wakeForRead();
      frozen = this.native?.freeze();
    } catch (error) {
      // No frozen copy: the caller takes its plain read path instead.
      if (!isNativeAllocFailure(error)) throw error;
      this.reportAllocFailure(error, 'snapshot copy not made');
      return undefined;
    }
    // Lifetime offset, like readAllWithGeometry(). An own property shadows the
    // native getter, so the object stays the native instance feedFrozen needs.
    if (frozen && this.nativeBase > 0) Object.defineProperty(frozen, 'writtenAt', { value: this.nativeBase + frozen.writtenAt });
    return frozen;
  }

  /** Release native storage on explicit session removal, independently of GC. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.native?.dispose();
    this.buffer = Buffer.alloc(0); this.length = 0; this.physical = 0; this.writePos = 0;
    this.chunks = []; this.chunkSkip = 0; this.chunkBytes = 0;
    this.geometry = [];
    this.geometryTailProvisional = false;
    this.hibernatedPath = null;
    this.pending = []; this.pendingBytes = 0; this.appendedBytes = 0;
  }

  /**
   * Record that the PTY now writes at `cols`×`rows`. Bytes written from here
   * on were produced at this size.
   *
   * `applied`: a viewer that shows this pane's content took the size, or no
   * viewer is waiting for its replay (the spawn size, a CLI, a phone while the
   * desk is away): every terminal that holds the content resized, so the mark
   * is kept, even with no bytes at it (an alternate screen narrowed and
   * widened back comes back cut, as it was). Not applied (provisional): a
   * viewer is attached but its replay has not been flushed yet, so nothing
   * shows that size yet; the next mark replaces it, bytes or not, and
   * settleGeometry() keeps it once the replay is out.
   *
   * Only the newest mark can be provisional. A repeat of the current size is
   * ignored, except that an applied repeat makes a provisional tail applied.
   * A provisional mark that is the window's only size stays (as its start).
   *
   * A run of sizes with no bytes between them (a divider drag on a terminal
   * that writes nothing on resize) keeps two marks: the one with the fewest
   * rows (what the viewer's terminal lost) and the newest.
   */
  noteGeometry(cols: number, rows: number, applied = true): void {
    if (this.disposed) throw new Error('Ring disposed');
    this.geometryGen++;
    if (this.native) {
      if (cols > 0 && rows > 0) {
        // A refused mark leaves the previous size in force for later bytes.
        try { this.native.noteGeometry(cols, rows, applied); }
        catch (error) {
          if (!isNativeAllocFailure(error)) throw error;
          this.reportAllocFailure(error, `size mark ${cols}x${rows} not recorded`);
        }
      }
      return;
    }
    if (!(cols > 0 && rows > 0)) return;
    let last = this.geometry[this.geometry.length - 1];
    if (last && last.cols === cols && last.rows === rows) {
      if (applied) this.geometryTailProvisional = false;
      return;
    }
    if (this.geometryTailProvisional) {
      this.pruneGeometry();
      if (this.geometry.length > 1) {
        this.geometry.pop();
        last = this.geometry[this.geometry.length - 1];
        this.geometryTailProvisional = false;
        if (last && last.cols === cols && last.rows === rows) return;
      }
      this.geometryTailProvisional = false;
    }
    this.geometry.push({ at: this.totalWritten, cols, rows });
    this.geometryTailProvisional = !applied;
    this.compactGeometryRun();
    this.pruneGeometry();
  }

  /** A run of marks at the newest mark's offset keeps the one with the fewest rows and the newest (see noteGeometry). */
  private compactGeometryRun(): void {
    const g = this.geometry;
    const at = g[g.length - 1].at;
    let start = g.length - 1;
    while (start > 0 && g[start - 1].at === at) start--;
    if (g.length - start <= 2) return;
    let keep = start;
    for (let i = start + 1; i < g.length - 1; i++) {
      if (g[i].rows < g[keep].rows || (g[i].rows === g[keep].rows && g[i].cols < g[keep].cols)) keep = i;
    }
    g.splice(start, g.length - 1 - start, g[keep]);
  }

  /**
   * The replay of a viewer that attached is out (the session pipe's flush
   * finished): the size it holds now is applied, so a provisional newest
   * mark is kept.
   *
   * Leaves geometryGeneration alone: the marks a read returns are the same
   * before and after (a provisional mark is read like any other), and every
   * viewer attach ends here, at whatever size it holds.
   */
  settleGeometry(): void {
    if (this.disposed) return;
    if (this.native) { this.native.settleGeometry?.(); return; }
    this.geometryTailProvisional = false;
  }

  /**
   * Bumps on every noteGeometry() call, whether or not it changed a mark. A
   * reader that keeps a screen parsed up to some byte compares it, without
   * copying the ring: an unchanged value means no size mark was added or
   * dropped since. settleGeometry() does not move it (see there).
   */
  get geometryGeneration(): number {
    return this.geometryGen;
  }

  /** Whether the newest geometry mark is provisional (tests and diagnostics). */
  get geometryPending(): boolean {
    if (this.native) return this.native.geometryTailProvisional === true;
    return this.geometryTailProvisional;
  }

  /**
   * readAll() plus the sizes its bytes were written at, and the lifetime
   * byte count at the read (`writtenAt`) so a later read can locate exactly
   * the bytes that arrived since. `geometry` is undefined when no size was
   * ever recorded.
   */
  readAllWithGeometry(): { data: Buffer; geometry: ReplayGeometry | undefined; writtenAt: number } {
    // Still hibernated: serve the newest bytes, as readAll() does.
    if (this.backend === 'rust' && !this.wakeForRead()) return { data: Buffer.concat(this.pending), geometry: undefined, writtenAt: this.totalWritten };
    if (this.native) {
      const snapshot = this.native.readAllWithGeometry();
      return { ...snapshot, writtenAt: this.nativeBase + snapshot.writtenAt, geometry: snapshot.geometry ?? undefined };
    }
    const data = this.readAll();
    const writtenAt = this.totalWritten;
    this.pruneGeometry();
    // Still hibernated: `data` is only the newest bytes, which the marks
    // (kept for the full window) do not line up with.
    if (this.geometry.length === 0 || this.hibernatedPath !== null) return { data, geometry: undefined, writtenAt };
    const windowStart = this.totalWritten - data.length;
    const [first, ...rest] = this.geometry;
    return {
      data,
      writtenAt,
      geometry: {
        start: { cols: first.cols, rows: first.rows },
        changes: rest.map((m) => ({ offset: m.at - windowStart, cols: m.cols, rows: m.rows })),
      },
    };
  }

  /** Drop marks wholly before the stored window, keeping the one that applies
   *  at the window's first byte, and merge past MAX_GEOMETRY_MARKS. */
  private pruneGeometry(): void {
    const windowStart = this.totalWritten - this.length;
    let firstApplying = 0;
    while (firstApplying + 1 < this.geometry.length && this.geometry[firstApplying + 1].at <= windowStart) {
      firstApplying++;
    }
    if (firstApplying > 0) this.geometry.splice(0, firstApplying);
    // Past the cap, the oldest marks after the first go: the first is the
    // size the window's first bytes were written at.
    if (this.geometry.length > MAX_GEOMETRY_MARKS) {
      this.geometry.splice(1, this.geometry.length - MAX_GEOMETRY_MARKS);
    }
  }

  /**
   * The stored bytes from lifetime offset `fromTotal` (as totalBytesWritten
   * counts) to the newest, and the offset after the last of them, read at one
   * instant: a dump takes only what its file lacks instead of a copy of the
   * whole ring. Null when some of those bytes are no longer stored (evicted,
   * or before a clear()) or the `.buf` cannot be read back right now. An
   * offset past the newest byte throws.
   */
  readTail(fromTotal: number): { data: Buffer; end: number } | null {
    if (!this.wakeForRead()) return null;
    const end = this.totalBytesWritten;
    if (!Number.isSafeInteger(fromTotal) || fromTotal > end) {
      throw new RangeError(`readTail: ${fromTotal} is not an offset this ring has written`);
    }
    if (fromTotal < end - this.size) return null;
    if (this.native?.readTail) {
      // The native ring counts from its own creation (see nativeBase).
      const tail = this.native.readTail(fromTotal - this.nativeBase);
      return tail && { data: tail.data, end: this.nativeBase + tail.end };
    }
    const all = this.readAll();
    return { data: all.subarray(all.length - (end - fromTotal)), end };
  }

  /**
   * Read all stored data in order (oldest first, newest last).
   * Returns a new Buffer copy; the internal buffer is not modified.
   */
  readAll(): Buffer {
    // The `.buf` is unreadable right now: serve the newest bytes, keep the file.
    if (!this.wakeForRead()) return Buffer.concat(this.pending);
    if (this.native) return this.native.readAll();
    if (this.length === 0) {
      return Buffer.alloc(0);
    }

    if (this.compress) {
      const parts: Buffer[] = this.chunks.map((chunk) => brotliDecompressSync(chunk));
      if (parts.length > 0) parts[0] = parts[0].subarray(this.chunkSkip);
      parts.push(this.buffer.subarray(0, this.writePos));
      return Buffer.concat(parts, this.length);
    }

    if (this.length < this.physical) {
      // Buffer has not wrapped yet; data is at [0..length)
      return Buffer.from(this.buffer.subarray(0, this.length));
    }

    // Buffer is full and has wrapped.
    // writePos points to the oldest byte (it's where the next write will go).
    // Order: [writePos..physical) + [0..writePos)
    const tail = this.buffer.subarray(this.writePos, this.physical);
    const head = this.buffer.subarray(0, this.writePos);
    return Buffer.concat([tail, head]);
  }

  /** Clear the buffer, resetting all pointers and zeroing sensitive data. */
  clear(): void {
    if (this.disposed) throw new Error('Ring disposed');
    if (this.hibernatedPath !== null) {
      try { this.restore(Buffer.alloc(0)); } // nothing to read back
      catch (error) {
        if (!isNativeAllocFailure(error)) throw error;
        // Still asleep, now holding nothing: the next wake reads no file
        // bytes and re-creates an empty native ring.
        this.reportAllocFailure(error, 'cleared while asleep');
        this.mutations++;
        this.clears++;
        this.pending = []; this.pendingBytes = 0; this.appendedBytes = 0;
        this.hibernatedFileBytes = 0;
        this.length = 0;
        this.lastDump = null;
        this.fileRewriteDue = true;
        return;
      }
    }
    this.mutations++;
    this.clears++;
    if (this.native) { this.native.clear(); return; }
    this.buffer.fill(0);
    for (const chunk of this.chunks) chunk.fill(0);
    this.chunks = []; this.chunkSkip = 0; this.chunkBytes = 0;
    this.writePos = 0;
    this.length = 0;
    // totalWritten is intentionally NOT reset — it represents the stream's
    // lifetime byte count, which PromptEventLog consumers may still hold
    // references to.
  }

  /** Number of bytes currently stored. */
  get size(): number {
    if (this.native) return this.native.size;
    return this.length;
  }

  /** Logical ceiling in bytes — the most this ring will ever store. */
  get totalCapacity(): number {
    return this.capacity;
  }

  /** performance.now() of the last write that carried bytes; 0 before the first. */
  get lastWriteAt(): number {
    return this.lastWrite;
  }

  /** Bytes currently committed for backing storage (grows on demand toward the ceiling). */
  get allocatedBytes(): number {
    if (this.native) return this.native.allocatedBytes;
    return this.physical + this.chunkBytes + this.pendingBytes;
  }

  /** Whether replay needs resize-aware parsing, without copying the byte buffer. */
  get hasGeometryChanges(): boolean {
    if (this.native) return this.native.hasGeometryChanges;
    this.pruneGeometry();
    return this.geometry.length > 1;
  }

  /**
   * Save the buffer contents to `filePath`, the session's recovery `.buf`.
   *
   * When the file already holds this ring's output up to some byte that is
   * still in the ring, only the bytes written since are appended (positional
   * write, truncate), then the sidecar is replaced to name the new end
   * (bufferDumpFile.ts). A reader therefore never takes a half-written append
   * for scrollback: the sidecar moves only after the bytes are written. (On a
   * filesystem without creation times it does; see readBufferDump.)
   *
   * Otherwise the file is rewritten whole: the first dump of this ring, after
   * clear(), once the ring has dropped bytes the file never got, once the
   * older output before the ring's window is as large as the window (so the
   * file stays under twice the ring), when an append fails (its sidecar could
   * not be written, say), and when `full` is asked (hibernation:
   * the file is then the ring, with no sidecar). A rewrite is atomic (Phase A
   * — A4): tmp in the same directory, then rename, so a reader never observes
   * a partial file. The sidecar is removed before the rename, since it would
   * describe the old file. On failure the tmp is best-effort cleaned up;
   * recovery also sweeps stale tmps via {@link cleanupStaleTmpFiles}.
   */
  async dumpToFile(filePath: string, options: { full?: boolean } = {}): Promise<void> {
    // Serialize on the destination path so a retry-delayed older dump can never
    // rename after a newer one (codex #4). A prior dump's rejection must NOT
    // skip this dump, so we chain off a swallowed copy of the previous promise.
    const prev = dumpChains.get(filePath) ?? Promise.resolve();
    const run = prev
      .catch(() => { /* a prior dump's failure must not skip this one */ })
      .then(() => this.doDumpToFile(filePath, options.full === true));
    dumpChains.set(filePath, run);
    try {
      await run;
    } finally {
      // Only clear when we are still the chain tail — a dump enqueued after us
      // owns the entry now, and deleting it would break its serialization.
      if (dumpChains.get(filePath) === run) dumpChains.delete(filePath);
    }
  }

  /** The append or the tmp-write + atomic-rename, run inside the per-path chain. */
  private async doDumpToFile(filePath: string, full: boolean): Promise<void> {
    // A queued dump can outlive explicit session removal. Never replace a
    // valid dump with the now-disposed ring's empty storage.
    if (this.disposed) return;
    // Hibernated to this very file: it already holds the bytes. Reading them
    // back would wake the ring on every forced snapshot tick.
    if (this.hibernatedPath === filePath && this.appendedBytes === this.pendingBytes && !this.fileRewriteDue) return;
    if (!this.wakeForDump()) { this.appendPendingTo(filePath); return; }
    // Captured here (inside the chain) rather than at enqueue time: a slightly
    // fresher snapshot is never wrong for recovery, and the snapshotRunner's
    // dirty-tracking captures totalBytesWritten BEFORE calling us, so a fresher
    // readAll at worst leaves the session marked dirty for one extra tick.
    // `end` is read in the same synchronous step as the copy below, so it is
    // the lifetime offset of the copy's last byte.
    let mutations = this.mutations;
    let clears = this.clears;
    let end = this.totalBytesWritten;
    const file = this.dumpFile?.path === filePath && this.dumpFile.clears === clears ? this.dumpFile : null;
    // The file is still as the last dump left it (not deleted or cut meanwhile).
    const intact = file !== null && RingBuffer.fileSize(filePath) === file.fileBytes;
    const whole = file !== null && file.fileBytes === this.size;
    if (file && intact && file.end === end && (whole || (!full && file.meta))) {
      // Nothing was written since: the file already holds every byte (a forced
      // dump of a clean ring costs a stat). A full dump that finds it holding
      // exactly the ring drops the sidecar instead of writing it again.
      if (full && file.meta) {
        await RingBuffer.removeMeta(filePath);
        file.meta = false;
      }
      this.lastDump = { path: filePath, mutations };
      return;
    }
    const fresh = file ? end - file.end : -1;
    const window = this.size;
    if (!full && file && intact && fresh > 0 && fresh <= window && file.fileBytes + fresh < 2 * window) {
      // Only the bytes the file lacks, and enough of the newest for the
      // sidecar's checksum, read with `end` (same synchronous step). A big
      // delta, or a core without readTail, is read whole off the JS thread.
      const from = Math.min(file.end, end - Math.min(window, TAIL_CHECK_BYTES));
      let newest: Buffer | null;
      if (this.native?.readAllAsync && (!this.native.readTail || end - from > SYNC_TAIL_MAX_BYTES)) {
        const all = await this.native.readAllAsync();
        if (this.disposed) return;
        newest = all.subarray(all.length - (end - from));
      } else {
        // Null while the `.buf` cannot be read back (readTail).
        newest = this.readTail(from)?.data ?? null;
      }
      if (newest) {
        try {
          await this.appendDump(filePath, file, newest, fresh, window, end, mutations);
          return;
        } catch {
          // appendDump forgot the file's state: rewrite it whole, as of now.
          mutations = this.mutations;
          clears = this.clears;
          end = this.totalBytesWritten;
        }
      }
    }
    // A rust ring takes its copy now and decompresses it in a worker: a
    // compressed 256 MB ring would otherwise hold the JS thread ~180 ms.
    const data = this.native?.readAllAsync ? await this.native.readAllAsync() : this.readAll();
    // Destroying a session disposes the ring, then deletes its .buf without
    // waiting for a dump in flight: a dump that lands after that is an orphan.
    if (this.disposed) return;
    const tmpPath = `${filePath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    try {
      // mode is a no-op on Windows; use icacls for NTFS ACLs.
      await writeFile(tmpPath, data, { mode: 0o600 });
      if (this.disposed) {
        await unlink(tmpPath);
        return;
      }
      this.dumpFile = null;
      // Best effort: the renamed file is a new inode, so a sidecar left behind no longer matches it.
      try { await RingBuffer.removeMeta(filePath); } catch { /* see above */ }
      await RingBuffer.renameWithRetry(tmpPath, filePath);
      this.dumpFile = { path: filePath, fileBytes: data.length, end, clears, meta: false };
      this.lastDump = { path: filePath, mutations };
    } catch (err) {
      try { await unlink(tmpPath); } catch { /* tmp may already be gone */ }
      throw err;
    }
    // A sidecar now covers the next append's window of exposure; the file is
    // whole without it, so failing to write one fails nothing.
    if (full || data.length === 0 || this.disposed) return;
    try {
      await this.writeMeta(filePath, data.length, data.length, data, statSync(filePath, { bigint: true }));
      if (this.dumpFile?.path === filePath && this.dumpFile.end === end) this.dumpFile.meta = true;
    } catch { /* the next append writes it */ }
  }

  /**
   * Append the `fresh` newest bytes of `newest` (the ring's newest bytes,
   * ending at lifetime offset `end`; the ring holds `window`) after the
   * `file.fileBytes` bytes the file holds. The write
   * is positional and the file is truncated after it, so a retry after a
   * partial write overwrites rather than repeats it. The sidecar is replaced
   * only once the bytes are written, so until then a reader keeps reading the
   * previous window. A failure forgets the file's state: the next dump
   * rewrites it whole.
   */
  private async appendDump(
    filePath: string,
    file: NonNullable<RingBuffer['dumpFile']>,
    newest: Buffer,
    fresh: number,
    window: number,
    end: number,
    mutations: number,
  ): Promise<void> {
    const bytes = newest.subarray(newest.length - fresh);
    const offset = file.fileBytes;
    let id: BufferFileId;
    try {
      this.appendingTo = filePath;
      try {
        // No create: a file deleted meanwhile is not brought back holding only the new bytes.
        const fh = await open(filePath, fsConstants.O_WRONLY);
        try {
          let done = 0;
          while (done < bytes.length) {
            done += (await fh.write(bytes, done, bytes.length - done, offset + done)).bytesWritten;
          }
          await fh.truncate(offset + bytes.length);
          // No fsync before the sidecar moves. The sidecar's checksum covers only
          // the last 4 KiB of the window, so after a power loss that kept the
          // sidecar but not an appended block, that block can come back as NUL
          // bytes. The rewrite path (tmp + rename, no fsync) has the same
          // durability.
          id = await fh.stat({ bigint: true });
        } finally {
          await fh.close();
        }
      } finally {
        this.appendingTo = null;
      }
      if (this.disposed) return;
      await this.writeMeta(filePath, offset + bytes.length, window, newest, id);
    } catch (err) {
      this.dumpFile = null;
      throw err;
    }
    this.dumpFile = { path: filePath, fileBytes: offset + bytes.length, end, clears: file.clears, meta: true };
    this.lastDump = { path: filePath, mutations };
  }

  /**
   * Replace the sidecar of `filePath` (the file `id`): its committed bytes end
   * at `length` with the ring's `window` bytes, the newest of which `newest` holds.
   */
  private async writeMeta(filePath: string, length: number, window: number, newest: Buffer, id: BufferFileId): Promise<void> {
    const metaPath = bufferMetaPath(filePath);
    const tmpPath = `${metaPath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, encodeBufferMeta(length, window, newest, id), { mode: 0o600 });
      await RingBuffer.renameWithRetry(tmpPath, metaPath);
    } catch (err) {
      try { await unlink(tmpPath); } catch { /* tmp may already be gone */ }
      throw err;
    }
    // Session removal deletes the .buf and its sidecar without waiting for a
    // dump in flight: a sidecar that lands after that would be an orphan.
    if (this.disposed) await RingBuffer.removeMeta(filePath);
  }

  /** Remove the sidecar of `filePath`; a missing one is fine, any other failure throws. */
  private static async removeMeta(filePath: string): Promise<void> {
    try { await unlink(bufferMetaPath(filePath)); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; }
  }

  /**
   * rename with a bounded win32-only backoff retry for transient handle-lock
   * failures (AV scan / concurrent reader). Non-win32, non-transient codes, and
   * exhausted retries all throw exactly as a bare rename would — the caller's
   * catch still runs (tmp cleanup + rethrow), so the dirty-retry contract holds.
   */
  private static async renameWithRetry(from: string, to: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(from, to);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? '';
        if (
          process.platform === 'win32' &&
          RENAME_RETRY_CODES.has(code) &&
          attempt < RENAME_RETRY_BACKOFFS_MS.length
        ) {
          await new Promise((r) => setTimeout(r, RENAME_RETRY_BACKOFFS_MS[attempt]));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Synchronous atomic dump. Used by the Windows process.on('exit')
   * handler as a last-resort save when the daemon has no time to await
   * the async path. Same tmp + rename invariants as a full rewrite in
   * {@link dumpToFile}: the sidecar goes first, and no fsync is added.
   */
  dumpToFileSyncAtomic(filePath: string): void {
    if (this.disposed) return;
    if (this.hibernatedPath === filePath && this.appendedBytes === this.pendingBytes && !this.fileRewriteDue) return; // see doDumpToFile
    if (!this.wakeForDump()) { this.appendPendingTo(filePath); return; }
    const end = this.totalBytesWritten;
    const data = this.readAll();
    // An exit during an async append (shutdown timeout, uncaughtException):
    // that append still holds the `.buf` open, and Windows cannot rename over
    // an open file. Append after the same committed bytes instead. Elsewhere
    // the rename is safe (the append keeps the replaced file), while an append
    // here could still meet the async append's truncate if it is already
    // queued on the thread pool.
    if (process.platform === 'win32' && this.appendingTo === filePath && this.appendSync(filePath, data, end)) return;
    const tmpPath = `${filePath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    try {
      writeFileSync(tmpPath, data, { mode: 0o600 });
      this.dumpFile = null;
      // Best effort, as in doDumpToFile: a failure must not cost the exit save.
      try { unlinkSync(bufferMetaPath(filePath)); } catch { /* none, or the renamed file no longer matches it */ }
      renameSync(tmpPath, filePath);
      this.dumpFile = { path: filePath, fileBytes: data.length, end, clears: this.clears, meta: false };
      this.lastDump = { path: filePath, mutations: this.mutations };
    } catch (err) {
      try { unlinkSync(tmpPath); } catch { /* tmp may already be gone */ }
      throw err;
    }
  }

  /**
   * appendDump, synchronously: write the bytes since the last dump at the
   * committed length, truncate, then replace the sidecar. False when the file
   * cannot take an append (state unknown, bytes evicted) or the append fails;
   * the caller then rewrites the file whole. The file can pass twice the ring
   * here; the next dump rewrites it.
   */
  private appendSync(filePath: string, data: Buffer, end: number): boolean {
    const file = this.dumpFile;
    if (!file || file.path !== filePath || file.clears !== this.clears) return false;
    const fresh = end - file.end;
    if (fresh <= 0 || fresh > data.length) return false;
    const bytes = data.subarray(data.length - fresh);
    const length = file.fileBytes + fresh;
    const metaPath = bufferMetaPath(filePath);
    const tmpPath = `${metaPath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    try {
      const fd = openSync(filePath, fsConstants.O_WRONLY);
      let id: BufferFileId;
      try {
        let done = 0;
        while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done, file.fileBytes + done);
        ftruncateSync(fd, length);
        id = fstatSync(fd, { bigint: true });
      } finally {
        closeSync(fd);
      }
      writeFileSync(tmpPath, encodeBufferMeta(length, data.length, data, id), { mode: 0o600 });
      renameSync(tmpPath, metaPath);
    } catch {
      try { unlinkSync(tmpPath); } catch { /* never written, or renamed */ }
      return false;
    }
    this.dumpFile = { path: filePath, fileBytes: length, end, clears: file.clears, meta: true };
    this.lastDump = { path: filePath, mutations: this.mutations };
    return true;
  }

  /** True while the stored bytes live only in the `.buf` (see hibernate). */
  get isHibernated(): boolean {
    return this.hibernatedPath !== null;
  }

  /** Bytes of backing storage the current hibernation released (0 when awake). */
  get hibernatedBytes(): number {
    return this.releasedBytes;
  }

  /**
   * Move the stored bytes to `filePath` (the session's recovery `.buf`, via
   * the same atomic dump) and release the backing storage. Returns the bytes
   * released, or 0 when nothing was released.
   *
   * Race-free by construction: the ring stays fully in memory until the dump
   * has landed, and the release happens synchronously right after, only if no
   * byte was written or cleared meanwhile and `stillIdle()` (re-checked at
   * that instant) holds. A reader during the write reads memory; a reader
   * after it wakes the ring from the file. A failed dump throws and releases
   * nothing. A rust ring hands its bytes, offsets and sizes to the node
   * fields and disposes its native storage; restore() re-creates it.
   */
  async hibernate(filePath: string, stillIdle: () => boolean): Promise<number> {
    if (this.disposed || this.hibernatedPath !== null || this.size === 0) return 0;
    const mark = this.mutations;
    // A full dump: the file must be exactly the ring, with no sidecar, since
    // wake() and appendPendingTo() address it by the ring's byte count. It
    // skips the write when the file already is that (a periodic snapshot, or
    // the dump of an earlier hibernation that a read woke from).
    await this.dumpToFile(filePath, { full: true });
    if (this.disposed || this.hibernatedPath !== null || this.mutations !== mark || this.size === 0) return 0;
    if (this.lastDump?.path !== filePath || this.lastDump.mutations !== mark) return 0;
    if (!stillIdle()) return 0;
    const released = this.native ? this.releaseNative(this.native) : this.physical + this.chunkBytes;
    this.hibernatedPath = filePath;
    this.hibernatedFileBytes = this.length;
    this.releasedBytes = released;
    this.buffer = Buffer.alloc(0);
    this.physical = 0;
    this.writePos = 0;
    this.chunks = []; this.chunkSkip = 0; this.chunkBytes = 0;
    return released;
  }

  /**
   * Bring hibernated bytes back from the `.buf`. Every read and write calls
   * this first; call it directly before deleting that `.buf`. Synchronous, so
   * no caller can observe a half-woken ring. Returns false, and stays
   * hibernated with the file untouched, when the file exists but cannot be
   * read right now (EMFILE, a sharing violation): the next access retries,
   * and PTY output (`retryNow` false) at most once a second. The same when
   * the native ring refused its allocation; readers see that refusal
   * (wakeForRead), dumps inside the second skip the wake (wakeForDump).
   * A file that is gone cannot come back, so the ring wakes without it.
   */
  wake(retryNow = true): boolean {
    const file = this.hibernatedPath;
    if (file === null) return true;
    if (!retryNow && this.wakeFailing && Date.now() < this.nextWriteWakeAt) return false;
    // Only the bytes the ring can still hold are read: the newest part of the
    // released history, up to `capacity` with the output held since.
    const base = this.hibernatedFileBytes;
    const want = Math.min(base, this.capacity - this.pendingBytes);
    let stored: Buffer;
    let fileBytes: number;
    try {
      const fd = openSync(file, 'r');
      try {
        fileBytes = fstatSync(fd).size;
        const end = Math.min(base, fileBytes);
        stored = Buffer.alloc(Math.min(want, end));
        let got = 0;
        while (got < stored.length) {
          const n = readSync(fd, stored, got, stored.length - got, end - stored.length + got);
          if (n === 0) break;
          got += n;
        }
        stored = stored.subarray(0, got);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if (!this.wakeFailing) RingBuffer.wakeFailures++;
      this.wakeRefusal = null;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.wakeFailing = true;
        this.nextWriteWakeAt = Date.now() + 1000;
        return false;
      }
      stored = Buffer.alloc(0);
      fileBytes = 0;
    }
    // Read before restore() resets `appendedBytes`.
    const fileShort = fileBytes < base + this.appendedBytes;
    try {
      this.restore(this.pendingBytes > 0 ? Buffer.concat([stored, ...this.pending]) : stored);
    } catch (error) {
      if (!isNativeAllocFailure(error)) throw error;
      // The native ring could not be re-created: stay asleep with the file
      // untouched, exactly as for an unreadable file, and retry later.
      this.reportAllocFailure(error, 'buffer stays on disk');
      this.wakeFailing = true;
      this.wakeRefusal = error;
      this.nextWriteWakeAt = Date.now() + 1000;
      return false;
    }
    if (fileShort) {
      if (fileBytes > 0) RingBuffer.wakeFailures++;
      this.lastDump = null;
      this.dumpFile = null;
    }
    this.wakeFailing = false;
    this.wakeRefusal = null;
    this.wokeAt = Date.now();
    return true;
  }

  /**
   * wake() for a reader: retried at once, and a refused native allocation
   * throws its ALLOC_FAILED error (the caller declines, e.g. tryReadRing),
   * so a reader never takes the held output alone for the ring's history.
   * False only when the `.buf` cannot be read right now (served as before).
   */
  private wakeForRead(): boolean {
    if (this.wake()) return true;
    if (this.wakeRefusal !== null) throw this.wakeRefusal;
    return false;
  }

  /**
   * wake() for a dump. A ring still asleep after a refused allocation does
   * not need waking to be dumped (its `.buf` is the dump, held output is
   * appended): inside the backoff the dump neither reads the file back nor
   * asks for the allocation again.
   */
  private wakeForDump(): boolean {
    if (this.hibernatedPath !== null && this.wakeRefusal !== null && Date.now() < this.nextWriteWakeAt) return false;
    return this.wake();
  }

  /** When the ring last came back from its `.buf` (epoch ms; 0 = never). */
  get lastWakeAt(): number {
    return this.wokeAt;
  }

  /**
   * Move a rust ring's state into the node fields that describe a hibernated
   * ring (`length`, `totalWritten`, lifetime geometry marks) and dispose its
   * native storage. Returns the bytes released.
   */
  private releaseNative(native: NativeRingStorage): number {
    const { data, geometry, writtenAt } = native.readAllWithGeometry();
    const tailProvisional = native.geometryTailProvisional === true;
    const released = native.allocatedBytes;
    this.totalWritten = this.nativeBase + writtenAt;
    this.length = data.length;
    const windowStart = this.totalWritten - this.length;
    this.geometry = geometry
      ? [{ at: windowStart, ...geometry.start }, ...geometry.changes.map((c) => ({ at: windowStart + c.offset, cols: c.cols, rows: c.rows }))]
      : [];
    this.geometryTailProvisional = tailProvisional && this.geometry.length > 0;
    native.dispose();
    this.native = undefined;
    this.physical = 0;
    return released;
  }

  /**
   * Re-create a woken rust ring holding `data`, which ends at `totalWritten`.
   * The geometry marks are replayed between the writes, so each lands at the
   * same byte it was recorded at.
   */
  private restoreNative(data: Buffer): void {
    const NativeRing = this.NativeRing;
    if (!NativeRing) throw new Error('rust ring without its native class');
    const native = new NativeRing(this.capacity, this.nativeCompress);
    const windowStart = this.totalWritten - data.length;
    let written = 0;
    try {
      this.geometry.forEach((mark, i) => {
        const at = Math.max(0, mark.at - windowStart);
        if (at > written) { native.write(data.subarray(written, at)); written = at; }
        // Only the newest mark can be provisional.
        native.noteGeometry(mark.cols, mark.rows, !(this.geometryTailProvisional && i === this.geometry.length - 1));
      });
      if (written < data.length) native.write(data.subarray(written));
    } catch (error) {
      // Nothing below has changed yet: the ring is still exactly as asleep as before.
      try { native.dispose(); } catch { /* already unusable */ }
      throw error;
    }
    this.native = native;
    this.nativeBase = windowStart;
    this.geometry = [];
    this.geometryTailProvisional = false;
  }

  /** Leave hibernation holding exactly `data` (its newest `capacity` bytes). */
  private restore(data: Buffer): void {
    if (data.length > this.capacity) data = data.subarray(data.length - this.capacity);
    if (this.backend === 'rust') this.restoreNative(data); // before the state below is dropped
    this.hibernatedPath = null;
    this.releasedBytes = 0;
    this.pending = [];
    this.pendingBytes = 0;
    this.appendedBytes = 0;
    this.fileRewriteDue = false;
    if (this.backend === 'rust') return;
    if (this.compress) {
      this.chunks = []; this.chunkSkip = 0; this.chunkBytes = 0;
      this.buffer = Buffer.alloc(Math.min(INITIAL_PHYSICAL_BYTES, this.capacity));
      this.physical = this.buffer.length;
      this.writePos = 0;
      this.writeCompressed(data);
      return;
    }
    let physical = Math.min(INITIAL_PHYSICAL_BYTES, this.capacity);
    while (physical < data.length && physical < this.capacity) physical *= 2;
    physical = Math.min(physical, this.capacity);
    this.buffer = Buffer.alloc(physical);
    data.copy(this.buffer, 0);
    this.physical = physical;
    this.length = data.length;
    this.writePos = data.length % physical;
  }

  /**
   * A dump while the `.buf` cannot be read back: that file is the only full
   * copy, so it is never replaced with the partial bytes readAll() serves.
   * The output held since is written after the released history instead, so
   * the file (and a recovery from it) still holds every byte. The write is
   * positional at the committed length: a retry after a partial write
   * overwrites it rather than repeating it. The file stays under
   * 2 × capacity, since `pending` replaces it once it fills the ring.
   * When `pending` replaced the file's history (fileRewriteDue), the file is
   * replaced whole instead: written next to it, synced, renamed over it, so a
   * failed or interrupted write leaves the previous `.buf` as it was.
   * Throws when the write fails, like any failed dump.
   */
  private appendPendingTo(filePath: string): void {
    if (this.hibernatedPath !== filePath) throw new Error('hibernated ring buffer could not be read back');
    // The file no longer matches what the last dump left (the next awake dump rewrites it).
    this.dumpFile = null;
    if (this.fileRewriteDue) { this.rewritePendingTo(filePath); return; }
    const unwritten = Buffer.concat(this.pending).subarray(this.appendedBytes);
    const offset = this.hibernatedFileBytes + this.appendedBytes;
    const fd = openSync(filePath, fsConstants.O_WRONLY); // no read access needed, no truncate, no append mode
    try {
      let done = 0;
      while (done < unwritten.length) {
        done += writeSync(fd, unwritten, done, unwritten.length - done, offset + done);
      }
      // Drop anything a failed attempt left past the end.
      ftruncateSync(fd, offset + unwritten.length);
    } finally {
      closeSync(fd);
    }
    this.appendedBytes = this.pendingBytes;
    this.fileRewriteDue = false;
  }

  /**
   * appendPendingTo when `pending` is the whole history (the file's bytes
   * were dropped: hibernatedFileBytes is 0): temp file, fsync, rename.
   */
  private rewritePendingTo(filePath: string): void {
    const data = Buffer.concat(this.pending);
    const tmpPath = `${filePath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    try {
      const fd = openSync(tmpPath, 'w', 0o600);
      try {
        let done = 0;
        while (done < data.length) done += writeSync(fd, data, done, data.length - done);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, filePath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch { /* tmp may already be gone */ }
      throw err;
    }
    this.hibernatedFileBytes = 0;
    this.appendedBytes = this.pendingBytes;
    this.fileRewriteDue = false;
  }

  /** Output for a ring whose `.buf` cannot be read back right now. */
  private writeWhileAsleep(data: Buffer): void {
    this.mutations++;
    this.totalWritten += data.length;
    this.length = Math.min(this.length + data.length, this.capacity);
    this.pending.push(Buffer.from(data));
    this.pendingBytes += data.length;
    // Once the new bytes alone fill the ring, the file holds nothing that
    // would survive a wake: stop depending on it. The next dump replaces it.
    if (this.pendingBytes < this.capacity) return;
    if (Date.now() >= this.allocRetryAt) {
      try { this.restore(Buffer.concat(this.pending)); return; }
      catch (error) {
        if (!isNativeAllocFailure(error)) throw error;
        this.reportAllocFailure(error, 'held output stays in memory');
        this.allocRetryAt = Date.now() + 1000;
      }
    }
    this.keepNewestPending();
  }

  /**
   * A full `pending` that could not become the native ring: keep its newest
   * `capacity` bytes as the whole history. The file then contributes nothing
   * to a wake (its byte count is zeroed) and the next dump rewrites it from
   * offset 0 with exactly these bytes (appendPendingTo), so a wake, a read and
   * a dump all agree on what the ring holds.
   */
  private keepNewestPending(): void {
    while (this.pending.length > 1 && this.pendingBytes - this.pending[0].length >= this.capacity) {
      this.pendingBytes -= this.pending[0].length;
      this.pending.shift();
    }
    if (this.pendingBytes > this.capacity) {
      this.pending[0] = this.pending[0].subarray(this.pendingBytes - this.capacity);
      this.pendingBytes = this.capacity;
    }
    this.hibernatedFileBytes = 0;
    this.appendedBytes = 0;
    this.lastDump = null;
    this.fileRewriteDue = true;
  }

  /** Wakes whose `.buf` was missing or did not hold the expected bytes. */
  static wakeFailures = 0;

  private static fileSize(filePath: string): number {
    try { return statSync(filePath).size; } catch { return -1; }
  }

  /** Create a RingBuffer pre-filled with data loaded from a file. */
  static loadFromFile(filePath: string, capacityBytes: number): RingBuffer {
    const data = readBufferDump(filePath);
    const rb = new RingBuffer(capacityBytes);
    if (data.length > 0) {
      rb.write(data);
    }
    return rb;
  }

  /**
   * Best-effort cleanup of stale `.tmp.<hex>` files in the buffer directory.
   *
   * tmp files only exist between the write and rename steps of an atomic
   * dump. Under normal operation rename either succeeds (no tmp left) or
   * the catch handler unlinks the tmp. A power loss or SIGKILL between
   * the two steps can leave a tmp behind. Recovery + dump-readers must
   * ignore them (test the filename against {@link TMP_SUFFIX_RE}); this
   * helper unlinks them so the buffer directory does not accumulate
   * orphans. Errors are swallowed — cleanup is best-effort.
   */
  static cleanupStaleTmpFiles(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // dir does not exist yet — nothing to clean.
    }
    for (const name of entries) {
      if (TMP_SUFFIX_RE.test(name)) {
        try {
          unlinkSync(path.join(dir, name));
        } catch {
          // file may have been removed by another process; ignore.
        }
      }
    }
  }

  /** True if the filename is a tmp companion of an atomic dump. */
  static isTmpFile(name: string): boolean {
    return TMP_SUFFIX_RE.test(name);
  }
}
