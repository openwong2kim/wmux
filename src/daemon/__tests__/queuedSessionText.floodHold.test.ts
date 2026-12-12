// A display read (Fleet's preview, a terminal read, StallWatch) answers its
// previous read while the pane floods, and parses again once output pauses.
// Gate readers are untouched: they parse on every read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RingBuffer } from '../RingBuffer';
import { OutputModeTracker } from '../util/outputModeTracker';
import { resetTailReadCounters, tailReadCounters } from '../guardedTailRead';
import { identityTag, screenReadCounters } from '../screenReadCache';
import {
  FLOOD_PAUSE_MS, FLOOD_REFRESH_MS, holdWhileFlooding, queuedScreenTail, queuedScreenText, queuedTextSnapshot, queuedTextTail,
  type TextReadSession,
} from '../queuedSessionText';

const RING = 64 * 1024;
let clock = 1_000;
let frame = 0;

beforeEach(() => {
  clock = 1_000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  resetTailReadCounters();
});
afterEach(() => { vi.restoreAllMocks(); });

function session(): TextReadSession {
  const ringBuffer = new RingBuffer(RING);
  return { meta: { cols: 80, rows: 24 }, ringBuffer, bridge: { outputModes: new OutputModeTracker() } };
}
const table = (s: TextReadSession) => ({ getSession: (id: string) => (id === 'pane' ? s : undefined) });

/** One screenful naming `frame` after `kib` KiB of redraw: 600 KiB per 100 ms or per 750 ms poll is a flood. */
function flood(s: TextReadSession, kib = 600): number {
  frame++;
  const screen = `\x1b[H\x1b[2Jframe ${frame}\r\n`;
  const pad = `\x1b[5;1H${'y'.repeat(70)}`.repeat(Math.ceil((kib * 1024) / 77));
  const bytes = Buffer.from(pad + screen, 'utf8');
  s.ringBuffer.write(bytes);
  (s.bridge.outputModes as OutputModeTracker).feed(bytes.toString('utf8'), s.ringBuffer.totalBytesWritten);
  return frame;
}
const firstRow = (o: { ok: boolean; rows?: Array<{ text: string }> } | null): string => o?.rows?.[0]?.text.trim() ?? '';

describe('display reads while a pane floods', () => {
  it('answer the previous read while output streams, and read again the moment it pauses', async () => {
    const s = session();
    const first = flood(s);
    expect(firstRow(await queuedTextTail(table(s), 'pane', 0, 'fleet'))).toBe(`frame ${first}`);
    const held = screenReadCounters()['text-tail']?.held ?? 0;

    clock += 100;
    flood(s);
    // Still flooding: the kept answer, no parse.
    expect(firstRow(await queuedTextTail(table(s), 'pane', 0, 'fleet'))).toBe(`frame ${first}`);
    expect(screenReadCounters()['text-tail'].held).toBe(held + 1);
    expect(tailReadCounters().fleet.reads).toBe(1);

    // Output pauses: the next read is fresh.
    const last = flood(s);
    clock += FLOOD_PAUSE_MS;
    expect(firstRow(await queuedTextTail(table(s), 'pane', 0, 'fleet'))).toBe(`frame ${last}`);
    expect(tailReadCounters().fleet.reads).toBe(2);
  });

  it('does not hold a Fleet preview from before a ring clear during a flood', async () => {
    const s = session();
    const first = flood(s);
    expect(firstRow(await queuedTextTail(table(s), 'pane', 0, 'fleet'))).toBe(`frame ${first}`);
    clock += 100;
    s.ringBuffer.clear();
    const next = flood(s);
    expect(firstRow(await queuedTextTail(table(s), 'pane', 0, 'fleet'))).toBe(`frame ${next}`);
  });

  it('parse once per FLOOD_REFRESH_MS under a steady flood instead of once per poll', async () => {
    const s = session();
    const polls = Math.ceil(FLOOD_REFRESH_MS / 750) + 1; // Fleet polls every 750 ms; the last lands past the window
    for (let i = 0; i < polls; i++) {
      flood(s);
      await queuedTextTail(table(s), 'pane', 0, 'fleet');
      await queuedScreenTail(table(s), 'pane', 'stallwatch');
      clock += 750;
    }
    // Before: one parse per poll per reader. Now: the first poll, then one after FLOOD_REFRESH_MS.
    expect(tailReadCounters().fleet.reads).toBe(2);
    expect(tailReadCounters().stallwatch.reads).toBe(2);
  });

  it('never hold a gate read: whole-ring screen and text reads parse on every poll', async () => {
    const s = session();
    const misses = () => (screenReadCounters().screen?.misses ?? 0) + (screenReadCounters().text?.misses ?? 0);
    const before = misses();
    for (let i = 0; i < 3; i++) {
      const n = flood(s);
      expect(firstRow(await queuedScreenText(table(s), 'pane'))).toBe(`frame ${n}`);
      expect(firstRow(await queuedTextSnapshot(table(s), 'pane', 0))).toBe(`frame ${n}`);
      clock += 100;
    }
    expect(misses() - before).toBe(6);
  });
});

describe('a gate read of an idle pane', () => {
  it('is still answered from the cache when nothing moved (the live screen and the replay name one fence)', async () => {
    const s = session();
    const screen = Buffer.from('\x1b[H\x1b[2Jidle prompt\r\n$ ', 'utf8');
    s.ringBuffer.write(screen);
    (s.bridge.outputModes as OutputModeTracker).feed(screen.toString('utf8'), s.ringBuffer.totalBytesWritten);
    const hits = () => screenReadCounters().screen?.hits ?? 0;
    expect(firstRow(await queuedScreenText(table(s), 'pane', true, { keepUnknown: true }))).toBe('idle prompt');
    const before = hits();
    expect(firstRow(await queuedScreenText(table(s), 'pane', true, { keepUnknown: true }))).toBe('idle prompt');
    expect(hits()).toBe(before + 1);
  });
});

describe('holdWhileFlooding', () => {
  it('holds only for a fast, large flood, at the kept size and screen, inside the refresh window, before a pause', () => {
    const s = session();
    flood(s);
    const keptAt = clock;
    const keptFence = `${s.ringBuffer.totalBytesWritten}:80x24:${identityTag(s.bridge.outputModes)}:main:${s.ringBuffer.clearGeneration}`;
    // Nothing written since the kept read: parse (it is a cache hit anyway).
    expect(holdWhileFlooding(s, keptFence, keptAt, clock)).toBe(false);
    clock += 750;
    flood(s, 4); // 4 KiB in 750 ms: an agent typing, not a flood
    expect(holdWhileFlooding(s, keptFence, keptAt, clock)).toBe(false);
    flood(s, 300); // 304 KiB: fast, but under the floor, so a read again is cheap
    expect(holdWhileFlooding(s, keptFence, keptAt, clock)).toBe(false);
    flood(s); // 904 KiB in 750 ms
    expect(holdWhileFlooding(s, keptFence, keptAt, clock)).toBe(true);
    expect(holdWhileFlooding(s, keptFence, keptAt, clock + FLOOD_PAUSE_MS)).toBe(false);
    expect(holdWhileFlooding(s, keptFence, keptAt, keptAt + FLOOD_REFRESH_MS)).toBe(false);
    s.meta.cols = 100;
    expect(holdWhileFlooding(s, keptFence, keptAt, clock)).toBe(false);
  });

  it('reads again when the pane switches to the alternate screen mid-flood', () => {
    const s = session();
    flood(s);
    const keptAt = clock;
    const keptFence = `${s.ringBuffer.totalBytesWritten}:80x24:${identityTag(s.bridge.outputModes)}:main:${s.ringBuffer.clearGeneration}`;
    clock += 100;
    flood(s);
    expect(holdWhileFlooding(s, keptFence, keptAt, clock)).toBe(true);
    const alt = Buffer.from('\x1b[?1049h', 'utf8');
    s.ringBuffer.write(alt);
    (s.bridge.outputModes as OutputModeTracker).feed(alt.toString('utf8'), s.ringBuffer.totalBytesWritten);
    expect(holdWhileFlooding(s, keptFence, keptAt, clock)).toBe(false);
  });
});

describe('RingBuffer.lastWriteAt', () => {
  it('is stamped by a native transport chunk, the path live output takes', () => {
    const ring = new RingBuffer(RING, 'node');
    const writes: unknown[] = [];
    // A native ring that takes chunks itself, as the Rust backend does: the bytes never pass write().
    (ring as unknown as { native: object }).native = { writeChunk: (c: unknown) => { writes.push(c); }, totalBytesWritten: 0, size: 0 };
    clock = 4_321;
    ring.writeNativeChunk({ byteLength: 10, readBytes: () => Buffer.alloc(10) } as unknown as Parameters<RingBuffer['writeNativeChunk']>[0]);
    expect(writes).toHaveLength(1);
    expect(ring.lastWriteAt).toBe(4_321);
  });
});
