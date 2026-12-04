import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RingBuffer, SYNC_TAIL_MAX_BYTES } from '../RingBuffer';
import { StateWriter } from '../StateWriter';
import { bufferMetaPath, readBufferDump, removeBufferDump } from '../bufferDumpFile';
import { loadNativeTerminalCore } from '../../shared/nativeTerminalCore';

// A periodic dump appends what was written since the previous one; the
// `.buf.meta` sidecar names the ring's part of the file (bufferDumpFile.ts).

const RUST_PROMISED = process.env.WMUX_REQUIRE_RUST_CORE === '1';
const rustRingAvailable = (() => {
  try { loadNativeTerminalCore('ring-v1'); return true; } catch { return false; }
})();
const ENGINES = ['node', 'rust'] as const;

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-append-dump-'));
  file = path.join(dir, 'p1.buf');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** `n` bytes of distinct output, so a misplaced byte cannot pass for the right one. */
function chunk(tag: number, n: number): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = 0x21 + ((tag * 7 + i) % 90);
  return b;
}

describe.each(ENGINES)('incremental .buf dumps (%s ring)', (engine) => {
  const skip = engine === 'rust' && !rustRingAvailable && !RUST_PROMISED;
  const makeRing = (capacity: number) => new RingBuffer(capacity, engine);

  it.skipIf(skip)('appends only the new bytes; the file stays one run of the stream and the sidecar names the ring', async () => {
    const ring = makeRing(64 * 1024);
    let stream = chunk(1, 10_000);
    ring.write(stream);
    await ring.dumpToFile(file);
    expect(fs.readFileSync(file).equals(stream)).toBe(true);

    const more = chunk(2, 3_000);
    ring.write(more);
    stream = Buffer.concat([stream, more]);
    const before = fs.statSync(file);
    await ring.dumpToFile(file);
    const after = fs.statSync(file);

    expect(after.ino).toBe(before.ino); // appended in place, not replaced
    expect(after.size).toBe(13_000);
    expect(fs.readFileSync(file).equals(stream)).toBe(true);
    expect(readBufferDump(file).equals(ring.readAll())).toBe(true);
    expect(JSON.parse(fs.readFileSync(bufferMetaPath(file), 'utf8'))).toMatchObject({ v: 1, length: 13_000, window: 13_000 });
  });

  it.skipIf(skip || engine !== 'rust')('an append reads only the new bytes from the native ring up to the bound, and a bigger delta whole off the JS thread', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust', { compress: true });
    ring.write(chunk(1, 3 * 1024 * 1024));
    await ring.dumpToFile(file);
    const native = (ring as unknown as { native: { readAll(): Buffer; readAllAsync(): Promise<Buffer>; readTail(from: number): unknown } }).native;
    const readAll = vi.spyOn(native, 'readAll');
    const readAllAsync = vi.spyOn(native, 'readAllAsync');
    const readTail = vi.spyOn(native, 'readTail');
    const ino = fs.statSync(file).ino;

    ring.write(chunk(2, SYNC_TAIL_MAX_BYTES)); // at the bound: readTail
    await ring.dumpToFile(file);
    expect(readTail).toHaveBeenCalledTimes(1);
    expect(readAllAsync).not.toHaveBeenCalled();
    expect(readAll).not.toHaveBeenCalled();
    expect(readBufferDump(file).equals(ring.readAll())).toBe(true);

    readTail.mockClear();
    readAll.mockClear();
    ring.write(chunk(3, SYNC_TAIL_MAX_BYTES + 1)); // past it: readAllAsync, still an append
    await ring.dumpToFile(file);
    expect(readAllAsync).toHaveBeenCalledTimes(1);
    expect(readTail).not.toHaveBeenCalled();
    expect(readAll).not.toHaveBeenCalled();
    expect(fs.statSync(file).ino).toBe(ino);
    expect(readBufferDump(file).equals(ring.readAll())).toBe(true);
    vi.restoreAllMocks();
    ring.dispose();
  });

  it.skipIf(skip)('keeps the file under twice the ring and rewrites it once the older bytes fill a window', async () => {
    const capacity = 8 * 1024;
    const ring = makeRing(capacity);
    const stream: Buffer[] = [];
    let compacted = 0;
    for (let i = 0; i < 40; i++) {
      const c = chunk(i, 1_500);
      ring.write(c);
      stream.push(c);
      await ring.dumpToFile(file);
      const size = fs.statSync(file).size;
      expect(size).toBeLessThan(2 * ring.size);
      if (size === ring.size && i > 6) compacted++;
      const all = Buffer.concat(stream);
      // What an older build reads: the whole file, which is the newest run of the stream.
      expect(all.subarray(all.length - size).equals(fs.readFileSync(file))).toBe(true);
      expect(readBufferDump(file).equals(ring.readAll())).toBe(true);
    }
    expect(compacted).toBeGreaterThan(0);
  });

  it.skipIf(skip)('rewrites the file whole when the ring dropped bytes the file never got', async () => {
    const capacity = 8 * 1024;
    const ring = makeRing(capacity);
    ring.write(chunk(1, 4_000));
    await ring.dumpToFile(file);
    ring.write(chunk(2, capacity + 100)); // more than the ring holds between two dumps
    await ring.dumpToFile(file);
    expect(fs.readFileSync(file).equals(ring.readAll())).toBe(true);
    expect(fs.statSync(file).size).toBe(capacity);
  });

  it.skipIf(skip)('rewrites the file whole after clear()', async () => {
    const ring = makeRing(64 * 1024);
    ring.write(chunk(1, 500));
    await ring.dumpToFile(file);
    ring.clear();
    // Larger than what came before, so only clear() can call for the rewrite.
    const after = chunk(2, 3_000);
    ring.write(after);
    await ring.dumpToFile(file);
    expect(fs.readFileSync(file).equals(after)).toBe(true);
    expect(readBufferDump(file).equals(after)).toBe(true);
  });

  it.skipIf(skip)('a clean ring is not written again', async () => {
    const ring = makeRing(64 * 1024);
    ring.write(chunk(1, 5_000));
    await ring.dumpToFile(file);
    ring.write(chunk(2, 500));
    await ring.dumpToFile(file);
    // Mark the file: a dump that wrote anything would replace or overwrite the mark.
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, Buffer.from('#'), 0, 1, 0);
    fs.closeSync(fd);
    await ring.dumpToFile(file); // the forced snapshot of a clean ring
    expect(fs.readFileSync(file)[0]).toBe('#'.charCodeAt(0));
  });

  it.skipIf(skip)('a half-written append is never read back, and the next dump writes over it', async (ctx) => {
    const ring = makeRing(64 * 1024);
    ring.write(chunk(1, 5_000));
    await ring.dumpToFile(file);
    // Without a creation time the reader reads on to the end (bufferDumpFile.noBirth.test.ts).
    if (fs.statSync(file, { bigint: true }).birthtimeNs === 0n) ctx.skip();
    ring.write(chunk(2, 1_000));
    await ring.dumpToFile(file);
    const committed = ring.readAll();
    // A crash in the middle of the next append: bytes past the committed end,
    // the sidecar not moved yet.
    fs.appendFileSync(file, Buffer.from('torn'));
    expect(readBufferDump(file).equals(committed)).toBe(true);

    // That append, retried: the file's state no longer matches, so the dump
    // rewrites it, and the torn bytes are gone.
    ring.write(chunk(3, 200));
    await ring.dumpToFile(file);
    expect(fs.readFileSync(file).equals(ring.readAll())).toBe(true);
    expect(readBufferDump(file).equals(ring.readAll())).toBe(true);
  });

  it.skipIf(skip)('a sidecar that does not match the file is ignored and the file is read whole', async () => {
    const ring = makeRing(64 * 1024);
    ring.write(chunk(1, 5_000));
    await ring.dumpToFile(file);
    ring.write(chunk(2, 1_000));
    await ring.dumpToFile(file);
    const whole = fs.readFileSync(file);
    // The file replaced by another writer (an older build's full rewrite) behind the sidecar's back.
    const other = Buffer.from(whole);
    other[other.length - 1] ^= 0xff;
    fs.writeFileSync(file, other);
    expect(readBufferDump(file).equals(other)).toBe(true);
    fs.writeFileSync(bufferMetaPath(file), '{not json');
    expect(readBufferDump(file).equals(other)).toBe(true);
    fs.writeFileSync(bufferMetaPath(file), JSON.stringify({ v: 1, length: other.length + 10, window: 5, tailLen: 5, tailHash: '0000000000000000' }));
    expect(readBufferDump(file).equals(other)).toBe(true);
  });

  it.skipIf(skip)('a sidecar left behind by a build that does not know it is ignored once that build replaced the file', async () => {
    const ring = makeRing(64 * 1024);
    const first = chunk(1, 5_000);
    ring.write(first);
    await ring.dumpToFile(file);
    expect(fs.existsSync(bufferMetaPath(file))).toBe(true);
    // An older build restores the pane, keeps writing, and dumps tmp + rename:
    // the same bytes first, so the sidecar's tail checksum still matches.
    const later = Buffer.concat([first, chunk(2, 2_000)]);
    const tmp = `${file}.tmp.0123abcd`;
    fs.writeFileSync(tmp, later);
    fs.renameSync(tmp, file);
    expect(readBufferDump(file).equals(later)).toBe(true);
  });

  it.skipIf(skip)('a sidecar that cannot be written or removed does not stop a save', async () => {
    fs.mkdirSync(bufferMetaPath(file)); // unlink and rename fail on it, as on a locked file
    const ring = makeRing(64 * 1024);
    ring.write(chunk(1, 5_000));
    await ring.dumpToFile(file);
    expect(fs.readFileSync(file).equals(ring.readAll())).toBe(true);
    // The append lands, its sidecar cannot: the dump falls back to a full rewrite.
    ring.write(chunk(3, 300));
    await ring.dumpToFile(file);
    expect(fs.readFileSync(file).equals(ring.readAll())).toBe(true);
    ring.write(chunk(2, 1_000));
    ring.dumpToFileSyncAtomic(file);
    expect(fs.readFileSync(file).equals(ring.readAll())).toBe(true);
    expect(readBufferDump(file).equals(ring.readAll())).toBe(true);
  });

  it.skipIf(skip)('a left-behind sidecar is ignored even when the new file reuses the old inode number', async (ctx) => {
    const ring = makeRing(64 * 1024);
    const first = chunk(1, 5_000);
    ring.write(first);
    await ring.dumpToFile(file);
    const old = fs.statSync(file, { bigint: true });
    // An older build deletes the .buf after restoring it, then dumps a new
    // file that starts with the same bytes; the filesystem hands it the freed
    // inode number (stood in for by rewriting the sidecar's inode).
    fs.unlinkSync(file);
    const later = Buffer.concat([first, chunk(2, 2_000)]);
    fs.writeFileSync(file, later);
    const now = fs.statSync(file, { bigint: true });
    if (now.birthtimeNs === old.birthtimeNs) ctx.skip(); // no creation time on this filesystem
    const meta = JSON.parse(fs.readFileSync(bufferMetaPath(file), 'utf8'));
    fs.writeFileSync(bufferMetaPath(file), JSON.stringify({ ...meta, ino: now.ino.toString() }));
    expect(readBufferDump(file).equals(later)).toBe(true);
  });

  it.skipIf(skip)('a file deleted between dumps is written whole again', async () => {
    const ring = makeRing(64 * 1024);
    ring.write(chunk(1, 5_000));
    await ring.dumpToFile(file);
    fs.unlinkSync(file);
    ring.write(chunk(2, 100));
    await ring.dumpToFile(file);
    expect(fs.readFileSync(file).equals(ring.readAll())).toBe(true);
  });

  it.skipIf(skip)('hibernation leaves the file exactly the ring with no sidecar, and wakes to the same bytes', async () => {
    const ring = makeRing(16 * 1024);
    for (let i = 0; i < 12; i++) {
      ring.write(chunk(i, 1_500));
      await ring.dumpToFile(file);
    }
    const bytes = ring.readAll();
    expect(fs.statSync(file).size).toBeGreaterThan(ring.size);
    expect(await ring.hibernate(file, () => true)).toBeGreaterThan(0);
    expect(fs.existsSync(bufferMetaPath(file))).toBe(false);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect(ring.readAll().equals(bytes)).toBe(true);
  });

  it.skipIf(skip)('hibernation right after a dump that left the file whole only drops the sidecar', async () => {
    const ring = makeRing(64 * 1024);
    ring.write(chunk(1, 5_000));
    await ring.dumpToFile(file);
    expect(fs.existsSync(bufferMetaPath(file))).toBe(true);
    const ino = fs.statSync(file).ino;
    expect(await ring.hibernate(file, () => true)).toBeGreaterThan(0);
    expect(fs.statSync(file).ino).toBe(ino);
    expect(fs.existsSync(bufferMetaPath(file))).toBe(false);
  });

  it.skipIf(skip)('the sync exit dump rewrites the file whole and leaves no sidecar', async () => {
    const ring = makeRing(16 * 1024);
    for (let i = 0; i < 12; i++) {
      ring.write(chunk(i, 1_500));
      await ring.dumpToFile(file);
    }
    ring.write(chunk(99, 300));
    ring.dumpToFileSyncAtomic(file);
    expect(fs.existsSync(bufferMetaPath(file))).toBe(false);
    expect(fs.readFileSync(file).equals(ring.readAll())).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['p1.buf']);
  });
});

describe('.buf.meta housekeeping', () => {
  it('removeBufferDump deletes the .buf and its sidecar', () => {
    fs.writeFileSync(file, 'x');
    fs.writeFileSync(bufferMetaPath(file), '{}');
    removeBufferDump(file);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(() => removeBufferDump(file)).not.toThrow();
  });

  it('cleanOrphanedBuffers removes an orphan sidecar with its .buf and keeps an active one', () => {
    const writer = new StateWriter(path.join(dir, 'sessions.json'));
    writer.ensureBufferDir();
    const buffers = writer.getBufferDir();
    for (const name of ['live.buf', 'live.buf.meta', 'gone.buf', 'gone.buf.meta', 'lonely.buf.meta']) {
      fs.writeFileSync(path.join(buffers, name), 'x');
    }
    writer.cleanOrphanedBuffers(new Set(['live']));
    expect(fs.readdirSync(buffers).sort()).toEqual(['live.buf', 'live.buf.meta']);
    writer.dispose();
  });
});
