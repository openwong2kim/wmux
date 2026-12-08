/**
 * A session's recovery `.buf` holds raw terminal output: one contiguous run of
 * the stream, oldest byte first. A periodic dump appends the bytes written
 * since the previous one instead of rewriting the whole ring (RingBuffer
 * doDumpToFile), so the file can start with older output the ring no longer
 * holds. The sidecar `<id>.buf.meta` then names the ring's part: the `window`
 * bytes that end at `length`. The file's inode and creation time and a
 * checksum of the bytes just before `length` tie the sidecar to the file it
 * was written for: a build that does not know the sidecar replaces or deletes
 * the `.buf` and leaves the sidecar behind, and a filesystem may hand the
 * freed inode number to the next file.
 *
 * A `.buf` with no valid sidecar is read whole, as every build has read it.
 * A full rewrite removes the sidecar before it replaces the file, so a file
 * read whole is always contiguous output: at most older scrollback than the
 * ring held.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync, unlinkSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';

const META_VERSION = 1;
/** Bytes before `length` that the sidecar's checksum covers. */
export const TAIL_CHECK_BYTES = 4096;
/** A sidecar is a few dozen bytes; anything larger is not one. */
const META_MAX_BYTES = 1024;

export interface BufferDumpMeta {
  v: number;
  /** File bytes that are committed; anything past them is an unfinished append. */
  length: number;
  /** The ring's bytes: the last `window` of the committed ones. */
  window: number;
  tailLen: number;
  /** First 16 hex digits of the SHA-256 of those bytes. */
  tailHash: string;
  /** The `.buf`'s inode (decimal; fstat with bigint). */
  ino: string;
  /** The `.buf`'s creation time in ns (decimal; 0 where the filesystem has none). */
  birth: string;
}

/** What ties a sidecar to one `.buf`: its inode and creation time. */
export type BufferFileId = Pick<BigIntStats, 'ino' | 'birthtimeNs'>;

/** node:zlib crc32 needs Node 20.15 / 22.2; a headless daemon may run on an older Node. */
function hashTail(tail: Buffer): string {
  return createHash('sha256').update(tail).digest('hex').slice(0, 16);
}

function sameFile(meta: BufferDumpMeta, st: BufferFileId): boolean {
  return meta.ino === st.ino.toString() && meta.birth === st.birthtimeNs.toString();
}

export function bufferMetaPath(bufPath: string): string {
  return `${bufPath}.meta`;
}

/**
 * The sidecar for the file `file` whose committed bytes end at `length` with
 * the ring's `window` bytes; `newest` holds at least the last
 * min(window, TAIL_CHECK_BYTES) of them.
 */
export function encodeBufferMeta(length: number, window: number, newest: Buffer, file: BufferFileId): string {
  const tailLen = Math.min(window, TAIL_CHECK_BYTES);
  if (newest.length < tailLen) throw new RangeError('encodeBufferMeta: fewer newest bytes than the checksum covers');
  const tail = newest.subarray(newest.length - tailLen);
  const meta: BufferDumpMeta = {
    v: META_VERSION, length, window, tailLen, tailHash: hashTail(tail),
    ino: file.ino.toString(), birth: file.birthtimeNs.toString(),
  };
  return JSON.stringify(meta);
}

function readMeta(bufPath: string): BufferDumpMeta | null {
  let text: string;
  try {
    const raw = readFileSync(bufferMetaPath(bufPath));
    if (raw.length > META_MAX_BYTES) return null;
    text = raw.toString('utf8');
  } catch {
    return null;
  }
  try {
    const m = JSON.parse(text) as Partial<BufferDumpMeta>;
    const ints = [m.length, m.window, m.tailLen];
    if (m.v !== META_VERSION || !ints.every((n) => Number.isSafeInteger(n) && (n as number) >= 0)) return null;
    if ([m.ino, m.birth].some((s) => typeof s !== 'string' || !/^\d+$/.test(s))) return null;
    if (typeof m.tailHash !== 'string' || !/^[0-9a-f]{16}$/.test(m.tailHash)) return null;
    const meta = m as BufferDumpMeta;
    if (meta.window > meta.length || meta.tailLen > meta.window || meta.tailLen > TAIL_CHECK_BYTES) return null;
    return meta;
  } catch {
    return null;
  }
}

function readAt(fd: number, position: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, out, got, length - got, position + got);
    if (n === 0) break;
    got += n;
  }
  return out.subarray(0, got);
}

/**
 * The scrollback a `.buf` holds: the sidecar's window when the sidecar matches
 * the file (same inode and creation time, committed bytes present, tail checksum), otherwise the
 * whole file. Without a creation time, the window runs on to the end of the
 * file. Throws like readFileSync when the `.buf` cannot be read.
 */
export function readBufferDump(bufPath: string): Buffer {
  const meta = readMeta(bufPath);
  const fd = openSync(bufPath, 'r');
  try {
    const st = fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    if (meta && sameFile(meta, st) && meta.length <= size) {
      const tail = readAt(fd, meta.length - meta.tailLen, meta.tailLen);
      if (tail.length === meta.tailLen && hashTail(tail) === meta.tailHash) {
        // Without a creation time (birth 0) the inode number alone ties the
        // sidecar to the file, and a reused one can pair it with a newer file
        // another build wrote: read on to the end, so that file's newer output
        // is kept. A half-written append is then read back too.
        const from = meta.length - meta.window;
        const to = st.birthtimeNs === 0n ? size : meta.length;
        const ring = readAt(fd, from, to - from);
        if (ring.length === to - from) return ring;
      }
    }
    return readAt(fd, 0, size);
  } finally {
    closeSync(fd);
  }
}

/** Delete a session's `.buf` and its sidecar (sidecar first). Best effort. */
export function removeBufferDump(bufPath: string): void {
  try { unlinkSync(bufferMetaPath(bufPath)); } catch { /* none, or already gone */ }
  try { unlinkSync(bufPath); } catch { /* none, or already gone */ }
}
