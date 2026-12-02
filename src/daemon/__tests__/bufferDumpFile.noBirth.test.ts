import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A filesystem without creation times reports birthtimeNs 0, and the sidecar
// then records birth 0. fstatSync (what readBufferDump uses) is made to report
// that here; everything else is the real filesystem.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const fstatSync = ((fd: number, opts?: { bigint?: boolean }) => {
    const st = real.fstatSync(fd, opts as never);
    return opts?.bigint ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { birthtimeNs: 0n }) : st;
  }) as typeof real.fstatSync;
  return { ...real, default: { ...real, fstatSync }, fstatSync };
});

import { bufferMetaPath, encodeBufferMeta, readBufferDump } from '../bufferDumpFile';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-nobirth-'));
  file = path.join(dir, 'p1.buf');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function chunk(tag: number, n: number): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = 0x21 + ((tag * 7 + i) % 90);
  return b;
}

/** The sidecar this build writes for `file`, on a filesystem without creation times. */
function writeMeta(length: number, ring: Buffer): void {
  const { ino } = fs.statSync(file, { bigint: true });
  fs.writeFileSync(bufferMetaPath(file), encodeBufferMeta(length, ring.length, ring, { ino, birthtimeNs: 0n }));
}

describe('.buf sidecar without a creation time', () => {
  it('names the ring while the file ends at its length', () => {
    const older = chunk(1, 3_000);
    const ring = chunk(2, 5_000);
    fs.writeFileSync(file, Buffer.concat([older, ring]));
    writeMeta(8_000, ring);
    expect(readBufferDump(file).equals(ring)).toBe(true);
  });

  it('reads on from the window to the end of the file', () => {
    const older = chunk(1, 3_000);
    const ring = chunk(2, 5_000);
    const after = chunk(3, 100);
    fs.writeFileSync(file, Buffer.concat([older, ring, after]));
    writeMeta(8_000, ring);
    expect(readBufferDump(file).equals(Buffer.concat([ring, after]))).toBe(true);
  });

  it('a left-behind sidecar is ignored when the new file reuses the old inode number', () => {
    const first = chunk(1, 5_000);
    fs.writeFileSync(file, first);
    writeMeta(5_000, first);
    // An older build deletes the .buf after restoring it, then dumps a new
    // file that starts with the same bytes; the filesystem hands it the freed
    // inode number (stood in for by rewriting the sidecar's inode).
    fs.unlinkSync(file);
    const later = Buffer.concat([first, chunk(2, 2_000)]);
    fs.writeFileSync(file, later);
    const meta = JSON.parse(fs.readFileSync(bufferMetaPath(file), 'utf8'));
    fs.writeFileSync(bufferMetaPath(file), JSON.stringify({ ...meta, ino: fs.statSync(file, { bigint: true }).ino.toString() }));
    expect(readBufferDump(file).equals(later)).toBe(true);
  });
});
