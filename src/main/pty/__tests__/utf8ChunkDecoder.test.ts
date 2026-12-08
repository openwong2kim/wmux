import { StringDecoder } from 'node:string_decoder';
import { describe, expect, it } from 'vitest';
import { loadPtyChunkFixture, ptyChunkFixtureNames } from '../../../daemon/__fixtures__/pty-chunks/load';
import { Utf8ChunkDecoder } from '../utf8ChunkDecoder';

// The decoder must split frames exactly as StringDecoder does, not only decode
// the same joined text: a frame is a provenance unit downstream (replay vs
// live, the replay reset gate, the renderer's resync buffer).

/** Deterministic PRNG (mulberry32), so a failure reproduces. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Each frame from both decoders, for the same chunks. */
function frames(chunks: Uint8Array[]): { expected: string[]; actual: string[] } {
  const reference = new StringDecoder('utf8');
  const decoder = new Utf8ChunkDecoder();
  return {
    expected: chunks.map((c) => reference.write(Buffer.from(c.buffer, c.byteOffset, c.byteLength))),
    actual: chunks.map((c) => decoder.write(c)),
  };
}

/** `bytes` cut at random points, each piece 1..maxLen bytes. */
function cut(bytes: Uint8Array, maxLen: number, rand: () => number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; ) {
    const end = Math.min(bytes.length, at + 1 + Math.floor(rand() * maxLen));
    out.push(bytes.subarray(at, end));
    at = end;
  }
  return out;
}

describe('Utf8ChunkDecoder', () => {
  it('splits frames like StringDecoder on 20k random and mutated inputs', () => {
    const rand = prng(0x3584);
    const randomBytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
    // Valid multi-byte text (2, 3 and 4 bytes, and a C1 control) to mutate.
    const valid = Buffer.from('a€😀한\u0080'.repeat(5));
    let mismatches = 0;
    let first: { input: string; expected: string[]; actual: string[] } | null = null;
    for (let i = 0; i < 5000; i++) {
      let input: Uint8Array;
      if (i % 2 === 0) {
        input = randomBytes(1 + (i % 200));
      } else {
        input = Uint8Array.from(valid);
        for (let m = 0; m < 1 + (i % 3); m++) input[Math.floor(rand() * input.length)] = Math.floor(rand() * 256);
      }
      for (const maxLen of [1, 3, 9, 64]) {
        const { expected, actual } = frames(cut(input, maxLen, rand));
        if (expected.some((frame, k) => frame !== actual[k])) {
          mismatches++;
          first ??= { input: Buffer.from(input).toString('hex'), expected, actual };
        }
      }
    }
    expect(first).toBeNull();
    expect(mismatches).toBe(0);
  });

  it('splits the recorded pty chunks like StringDecoder, as recorded and re-cut', () => {
    const rand = prng(42);
    for (const name of ptyChunkFixtureNames()) {
      const chunks = loadPtyChunkFixture(name).chunks.map((c) => new Uint8Array(c.bytes));
      const recorded = frames(chunks);
      expect(recorded.actual, name).toEqual(recorded.expected);
      const all = Buffer.concat(chunks);
      for (const maxLen of [1, 2, 7, 4096]) {
        const recut = frames(cut(all, maxLen, rand));
        expect(recut.actual, `${name} cut at ≤${maxLen}`).toEqual(recut.expected);
      }
    }
  });

  // An incomplete or invalid sequence at the end of one chunk, finished (or
  // not) by the next: where U+FFFD lands is the frame-split risk.
  const atChunkEnds: Array<[string, number[][]]> = [
    ['a 3-byte char split 1+2', [[0x41, 0xe2], [0x82, 0xac, 0x42]]],
    ['a 3-byte char split 2+1', [[0x41, 0xe2, 0x82], [0xac]]],
    ['a 4-byte char split 1+1+1+1', [[0xf0], [0x9f], [0x98], [0x80]]],
    ['a truncated char, then ASCII', [[0xe2, 0x82], [0x41]]],
    ['a truncated char, then a new lead byte', [[0xe2, 0x82], [0xe2, 0x82, 0xac]]],
    ['a surrogate prefix (ED A0) at the end', [[0x41, 0xed, 0xa0], [0x80, 0x42]]],
    ['an overlong prefix (E0 80) at the end', [[0xe0, 0x80], [0x80]]],
    ['F4 90 (above U+10FFFF) at the end', [[0xf4, 0x90], [0x80, 0x80]]],
    ['F5 to F7 lead bytes at the end', [[0xf5], [0x80, 0x80, 0x80]]],
    ['F8 and up at the end', [[0x41, 0xf8], [0x80]]],
    ['a lone continuation byte at the end', [[0x41, 0x80], [0x42]]],
    ['four continuation bytes at the end', [[0x80, 0x80, 0x80, 0x80], [0x41]]],
    ['continuation bytes only, across chunks', [[0x80], [0x80], [0x80]]],
    ['a lead byte, then an empty chunk', [[0xe2], [], [0x82, 0xac]]],
    ['a C0 control inside a held char', [[0xe2], [0x1b, 0x5b, 0x41]]],
    ['a lead byte that never finishes', [[0x41, 0xf0, 0x9f]]],
    ['a BOM at the start is kept', [[0xef, 0xbb, 0xbf, 0x41]]],
    ['a BOM split at the start is kept', [[0xef], [0xbb, 0xbf, 0x41]]],
  ];
  it.each(atChunkEnds)('splits %s like StringDecoder', (_name, parts) => {
    const { expected, actual } = frames(parts.map((p) => Uint8Array.from(p)));
    expect(actual).toEqual(expected);
  });
});
