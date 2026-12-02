import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RingBuffer } from '../RingBuffer';
import { loadNativeTerminalCore } from '../../shared/nativeTerminalCore';

// readTail(from) is readAll()'s newest (end - from) bytes, read at one instant,
// on every ring kind; a dump appends only those (RingBuffer.doDumpToFile).

const RUST_PROMISED = process.env.WMUX_REQUIRE_RUST_CORE === '1';
const rustRingAvailable = (() => {
  try { loadNativeTerminalCore('ring-v1'); return true; } catch { return false; }
})();
const KINDS = [
  { name: 'node', backend: 'node', compress: false },
  { name: 'node compressed', backend: 'node', compress: true },
  { name: 'rust', backend: 'rust', compress: false },
  { name: 'rust compressed', backend: 'rust', compress: true },
] as const;

/** `n` bytes that differ by position and `tag`, so a misplaced byte cannot pass for the right one. */
function chunk(tag: number, n: number): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (tag * 31 + i * 7 + (i >> 8)) & 0xff;
  return b;
}

describe.each(KINDS)('readTail ($name ring)', ({ backend, compress }) => {
  const skip = backend === 'rust' && !rustRingAvailable && !RUST_PROMISED;
  // Several of the rust ring's 256 KiB compressed chunks, not a whole number of them.
  const capacity = 3 * 256 * 1024 + 12_345;
  const makeRing = () => new RingBuffer(capacity, backend, { compress });

  /** Every offset worth asking for equals the end of readAll(). */
  function expectTailsMatch(ring: RingBuffer): void {
    const all = ring.readAll();
    const end = ring.totalBytesWritten;
    for (const back of [0, 1, 4096, 30_000, 256 * 1024, 256 * 1024 + 1, 2 * 256 * 1024 + 7, all.length]) {
      if (back > all.length) continue;
      const tail = ring.readTail(end - back);
      expect(tail?.end).toBe(end);
      expect(tail?.data.equals(all.subarray(all.length - back))).toBe(true);
    }
  }

  it.skipIf(skip)('equals the end of readAll() as the ring fills and wraps', () => {
    const ring = makeRing();
    const sizes = [1, 5_000, 256 * 1024 - 3, 70_000, 256 * 1024 + 1, 2 * 256 * 1024, capacity + 9_000, 5, 300_000];
    sizes.forEach((n, i) => {
      ring.write(chunk(i, n));
      expectTailsMatch(ring);
    });
    expect(ring.size).toBe(capacity);
    ring.dispose();
  });

  it.skipIf(skip)('is null for bytes the ring no longer holds, and throws past the newest byte', () => {
    const ring = makeRing();
    ring.write(chunk(1, capacity + 50_000));
    const end = ring.totalBytesWritten;
    expect(ring.readTail(end - capacity - 1)).toBeNull();
    expect(ring.readTail(0)).toBeNull();
    expect(ring.readTail(end - capacity)?.data.equals(ring.readAll())).toBe(true);
    expect(() => ring.readTail(end + 1)).toThrow(RangeError);
    expect(() => ring.readTail(0.5)).toThrow(RangeError);
    ring.dispose();
  });

  it.skipIf(skip)('an empty delta is an empty read at the current end', () => {
    const ring = makeRing();
    expect(ring.readTail(0)).toEqual({ data: Buffer.alloc(0), end: 0 });
    ring.write(chunk(2, 9_000));
    const tail = ring.readTail(ring.totalBytesWritten);
    expect(tail?.end).toBe(9_000);
    expect(tail?.data.length).toBe(0);
    ring.dispose();
  });

  it.skipIf(skip)('keeps lifetime offsets across a hibernation (a rust ring is re-created on wake)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-read-tail-'));
    try {
      const ring = makeRing();
      // Wrapped first: the ring re-created on wake then starts past offset 0.
      ring.write(chunk(5, capacity + 100_000));
      expect(await ring.hibernate(path.join(dir, 'p.buf'), () => true)).toBeGreaterThan(0);
      expect(ring.isHibernated).toBe(true);
      ring.write(chunk(6, 100_000)); // wakes it
      expect(ring.isHibernated).toBe(false);
      expect(ring.readTail(capacity + 100_000)?.data.equals(chunk(6, 100_000))).toBe(true);
      expectTailsMatch(ring);
      ring.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(skip)('after clear() only the bytes written since are held', () => {
    const ring = makeRing();
    ring.write(chunk(3, 400_000));
    const before = ring.totalBytesWritten;
    ring.clear();
    expect(ring.readTail(before - 1)).toBeNull();
    expect(ring.readTail(before)?.data.length).toBe(0);
    ring.write(chunk(4, 300_000));
    expect(ring.readTail(before)?.data.equals(chunk(4, 300_000))).toBe(true);
    expectTailsMatch(ring);
    ring.dispose();
  });
});
