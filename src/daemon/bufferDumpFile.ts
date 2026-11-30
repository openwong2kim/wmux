/**
 * A session's recovery `.buf` holds raw terminal output: one contiguous run of
 * the stream, oldest byte first. A periodic dump appends the bytes written
 * since the previous one instead of rewriting the whole ring (RingBuffer
 * doDumpToFile), so the file can start with older output the ring no longer
 * holds. The sidecar `<id>.buf.meta` then names the ring's part: the `window`
 * bytes that end at `length`. The file's inode and a checksum of the bytes
 * just before `length` tie the sidecar to the file it was written for: a
 * build that does not know the sidecar replaces the `.buf` by rename (a new
 * inode), and leaves the sidecar behind.
 *
 * A `.buf` with no valid sidecar is read whole, as every build has read it.
 * A full rewrite removes the sidecar before it replaces the file, so a file
 * read whole is always contiguous output: at most older scrollback than the
 * ring held.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync, unlinkSync } from 'node:fs';
import { crc32 } from 'node:zlib';

const META_VERSION = 1;
/** Bytes before `length` that the sidecar's checksum covers. */
const TAIL_CHECK_BYTES = 4096;
/** A sidecar is a few dozen bytes; anything larger is not one. */
const META_MAX_BYTES = 1024;

export interface BufferDumpMeta {
  v: number;
  /** File bytes that are committed; anything past them is an unfinished append. */
  length: number;
  /** The ring's bytes: the last `window` of the committed ones. */
  window: number;
  tailLen: number;
  tailCrc: number;
  /** The `.buf`'s inode (decimal; fstat with bigint). */
  ino: string;
}

export function bufferMetaPath(bufPath: string): string {
  return `${bufPath}.meta`;
}

/** The sidecar for the file `ino` whose committed bytes end with `ring` (the whole window). */
export function encodeBufferMeta(length: number, ring: Buffer, ino: bigint): string {
  const tail = ring.subarray(Math.max(0, ring.length - TAIL_CHECK_BYTES));
  const meta: BufferDumpMeta = { v: META_VERSION, length, window: ring.length, tailLen: tail.length, tailCrc: crc32(tail), ino: ino.toString() };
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
    const ints = [m.length, m.window, m.tailLen, m.tailCrc];
    if (m.v !== META_VERSION || !ints.every((n) => Number.isSafeInteger(n) && (n as number) >= 0)) return null;
    if (typeof m.ino !== 'string' || !/^\d+$/.test(m.ino)) return null;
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
 * the file (same inode, committed bytes present, tail checksum), otherwise the
 * whole file. Throws like readFileSync when the `.buf` cannot be read.
 */
export function readBufferDump(bufPath: string): Buffer {
  const meta = readMeta(bufPath);
  const fd = openSync(bufPath, 'r');
  try {
    const st = fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    if (meta && meta.ino === st.ino.toString() && meta.length <= size) {
      const tail = readAt(fd, meta.length - meta.tailLen, meta.tailLen);
      if (tail.length === meta.tailLen && crc32(tail) === meta.tailCrc) {
        const ring = readAt(fd, meta.length - meta.window, meta.window);
        if (ring.length === meta.window) return ring;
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
