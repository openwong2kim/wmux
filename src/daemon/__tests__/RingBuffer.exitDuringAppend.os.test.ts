import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// An exit (shutdown timeout, uncaughtException) can run the sync exit dump
// while an async append still holds the `.buf` open. Windows refuses to rename
// over an open file; that refusal is reproduced here when the platform is
// win32: renameSync onto a `.buf` an append holds open fails with EPERM. The
// append can be paused right after it opened the file. Everything else is the
// real filesystem.
const held = vi.hoisted(() => ({ paths: new Set<string>(), gate: null as Promise<void> | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const open = (async (p: string, flags?: number) => {
    const fh = await real.open(p, flags);
    if (!p.endsWith('.buf')) return fh;
    held.paths.add(p);
    const close = fh.close.bind(fh);
    fh.close = async () => { held.paths.delete(p); await close(); };
    if (held.gate) await held.gate;
    return fh;
  }) as typeof real.open;
  return { ...real, default: { ...real, open }, open };
});
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const renameSync = ((from: string, to: string) => {
    if (process.platform === 'win32' && held.paths.has(String(to))) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    real.renameSync(from, to);
  }) as typeof real.renameSync;
  return { ...real, default: { ...real, renameSync }, renameSync };
});

import { RingBuffer } from '../RingBuffer';
import { readBufferDump } from '../bufferDumpFile';
import { loadNativeTerminalCore } from '../../shared/nativeTerminalCore';

const RUST_PROMISED = process.env.WMUX_REQUIRE_RUST_CORE === '1';
const rustRingAvailable = (() => {
  try { loadNativeTerminalCore('ring-v1'); return true; } catch { return false; }
})();

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-exit-append-'));
  file = path.join(dir, 'p1.buf');
});
const realPlatform = process.platform;
function setPlatform(p: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}
afterEach(() => {
  setPlatform(realPlatform);
  held.gate = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

function chunk(tag: number, n: number): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = 0x21 + ((tag * 7 + i) % 90);
  return b;
}

const CASES = (['node', 'rust'] as const).flatMap((engine) => (['win32', 'linux'] as const).map((platform) => ({ engine, platform })));

describe.each(CASES)('sync exit dump during an async append ($engine ring, $platform)', ({ engine, platform }) => {
  // The linux case renames over a file a handle holds, which only POSIX allows.
  it.skipIf((engine === 'rust' && !rustRingAvailable && !RUST_PROMISED) || (platform === 'linux' && realPlatform === 'win32'))(platform === 'win32'
    ? 'appends in place instead of renaming over the open file'
    : 'rewrites the file, which the append keeps open', async () => {
    setPlatform(platform);
    const ring = new RingBuffer(64 * 1024, engine);
    expect(ring.backend).toBe(engine);
    ring.write(chunk(1, 5_000));
    await ring.dumpToFile(file);
    const ino = fs.statSync(file).ino;

    let release!: () => void;
    held.gate = new Promise<void>((r) => { release = r; });
    ring.write(chunk(2, 1_000));
    const append = ring.dumpToFile(file);
    await vi.waitFor(() => expect(held.paths.has(file)).toBe(true), { timeout: 10_000 });

    ring.write(chunk(3, 300));
    ring.dumpToFileSyncAtomic(file);
    if (platform === 'win32') expect(fs.statSync(file).ino).toBe(ino);
    else expect(fs.statSync(file).ino).not.toBe(ino);
    expect(readBufferDump(file).equals(ring.readAll())).toBe(true);
    if (platform === 'win32') {
      // The append's sidecar names the file and the whole ring, so the next
      // dump can append (readBufferDump would also accept a file read whole).
      const meta = JSON.parse(fs.readFileSync(`${file}.meta`, 'utf8'));
      const st = fs.statSync(file, { bigint: true });
      expect(meta).toMatchObject({ length: Number(st.size), window: ring.readAll().length, ino: st.ino.toString() });
    } else {
      // The rewrite drops the sidecar; the next dump rewrites again.
      expect(fs.existsSync(`${file}.meta`)).toBe(false);
    }

    // Had the process lived on, the paused append finishes and the next dump
    // still leaves the file holding the ring.
    release();
    await append;
    await ring.dumpToFile(file);
    expect(readBufferDump(file).equals(ring.readAll())).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['p1.buf', 'p1.buf.meta']);
  });
});
