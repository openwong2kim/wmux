// A live screen (liveScreen.ts) must answer what a whole-ring read of the same
// bytes answers. The oracle is the same reader on the same ring with its
// readTail hidden, which sends it down the replay path. Reads run at every
// chunk boundary of the recorded Claude Code takes, the awaiting edges
// (OSC 7501 blocked) among them, and at the edges where the live screen must
// give way to the replay: a taller size inside the window, a synchronized
// update open at the read, and a ring that drops bytes.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { RingBuffer } from '../RingBuffer';
import { generateTextSnapshot } from '../HeadlessSnapshot';
import { renderPaneScreen, type AwaitingFrame } from '../AwaitingScreenVerifier';
import { queuedScreenText, type TextReadSession } from '../queuedSessionText';
import { resetScreenReadCounters, screenParseCounters } from '../screenReadCache';
import { LIVE_IDLE_MS, liveScreenCount } from '../liveScreen';
import { loadPtyChunkFixture, ptyChunkFixtureNames } from '../__fixtures__/pty-chunks/load';
import { loadNativeTerminalCore } from '../../shared/nativeTerminalCore';

const RUST_PROMISED = process.env.WMUX_REQUIRE_RUST_CORE === '1';
const nativeAvailable = (() => {
  try { loadNativeTerminalCore('text-v1'); return true; } catch { return false; }
})();
const run = describe.skipIf(!nativeAvailable && !RUST_PROMISED);

interface Pane {
  meta: { cols: number; rows: number };
  ptyProcess: { cols: number; rows: number };
  ringBuffer: RingBuffer;
  bridge: { isMuted: boolean; outputModes: null };
}

/** The ring as the replay path sees it: no readTail, so no live screen. */
function replayOnly(ring: RingBuffer): RingBuffer {
  return new Proxy(ring, {
    get(target, prop) {
      if (prop === 'readTail') return undefined;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function panes(ring: RingBuffer, cols: number, rows: number, oracleRing: RingBuffer = replayOnly(ring)): { live: Pane; oracle: Pane; resize(c: number, r: number): void } {
  const live: Pane = { meta: { cols, rows }, ptyProcess: { cols, rows }, ringBuffer: ring, bridge: { isMuted: false, outputModes: null } };
  const oracle: Pane = { meta: { cols, rows }, ptyProcess: { cols, rows }, ringBuffer: oracleRing, bridge: { isMuted: false, outputModes: null } };
  return {
    live, oracle,
    resize(c, r) {
      for (const p of [live, oracle]) { p.meta = { cols: c, rows: r }; p.ptyProcess = { cols: c, rows: r }; }
      ring.noteGeometry(c, r);
    },
  };
}

/** A fresh closure each call: the oracle's reads always replay (no live screen for an injected snapshot). */
const replaySnapshot: typeof generateTextSnapshot = (req) => generateTextSnapshot(req);

async function frames(p: { live: Pane; oracle: Pane }): Promise<{ live: AwaitingFrame | null; oracle: AwaitingFrame | null }> {
  const live = await renderPaneScreen(() => p.live, generateTextSnapshot);
  const oracle = await renderPaneScreen(() => p.oracle, replaySnapshot);
  return { live, oracle };
}

async function screens(p: { live: Pane; oracle: Pane }, undimmed: boolean, keepUnknown: boolean) {
  const table = (pane: Pane) => ({ getSession: (id: string): TextReadSession | undefined => (id === 'p' ? pane as unknown as TextReadSession : undefined) });
  const live = await queuedScreenText(table(p.live), 'p', undimmed, { keepUnknown });
  const oracle = await queuedScreenText(table(p.oracle), 'p', undimmed, { keepUnknown });
  const strip = (o: typeof live) => (o?.ok ? { rows: o.rows, bufferType: o.bufferType, rowsBelowCursor: o.rowsBelowCursor } : o);
  return { live: strip(live), oracle: strip(oracle) };
}

function expectSameFrame(f: { live: AwaitingFrame | null; oracle: AwaitingFrame | null }, at: string): void {
  expect(f.live, at).not.toBeNull();
  expect(f.live, at).toEqual(f.oracle);
}

beforeEach(() => resetScreenReadCounters());

run.each(ptyChunkFixtureNames())('live screen parity on %s', (name) => {
  it('equals the whole-ring read at every chunk boundary, from one seed', async () => {
    const fixture = loadPtyChunkFixture(name);
    const { cols, rows } = fixture.header;
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(cols, rows);
    const p = panes(ring, cols, rows);
    let blockedEdges = 0;
    for (const [i, chunk] of fixture.chunks.entries()) {
      ring.write(chunk.bytes);
      if (chunk.bytes.includes('state=blocked')) blockedEdges++;
      expectSameFrame(await frames(p), `${name} chunk ${i}`);
      const plain = await screens(p, false, false);
      expect(plain.live, `${name} chunk ${i} screen`).toEqual(plain.oracle);
      const composer = await screens(p, true, true);
      expect(composer.live, `${name} chunk ${i} composer`).toEqual(composer.oracle);
    }
    if (name.includes('permission')) expect(blockedEdges).toBeGreaterThan(0);
    const parses = screenParseCounters();
    // One seed per kind; every other read fed only the new bytes.
    expect(parses['pane-live']?.parses).toBe(fixture.chunks.length - 1);
    expect(parses['pane-live-seed-first']?.parses).toBe(1);
    expect(parses['screen-live-seed-first']?.parses).toBe(1);
    expect(Object.keys(parses).filter((k) => k.includes('-drop-'))).toEqual([]);
  });
});

run('live screen fallback edges', () => {
  const fixture = loadPtyChunkFixture('rustpty-claude-permission.jsonl.gz');
  const half = Math.floor(fixture.chunks.length / 2);

  it('a taller size inside the window: the pane screen, built at its tallest size, still agrees', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    for (const chunk of fixture.chunks.slice(0, half)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'before');
    p.resize(118, 40);
    expectSameFrame(await frames(p), 'shorter');
    // The read's size moved before the size call is checked.
    expect(screenParseCounters()['pane-live-drop-size']?.parses).toBe(1);
    for (const chunk of fixture.chunks.slice(half, half + 20)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'after the shorter size');
    p.resize(118, 44);
    for (const chunk of fixture.chunks.slice(half + 20)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'taller');
    // Kept this time, and fed from there.
    for (const chunk of fixture.chunks.slice(-5)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'after the taller size');
    expect(screenParseCounters()['pane-live-seed-size']?.parses).toBe(2);
    expect(screenParseCounters()['pane-live']?.parses).toBe(2);
    const composer = await screens(p, true, true);
    expect(composer.live).toEqual(composer.oracle);
  });

  it('a pane born small and grown before the agent drew (every real pane): live at every chunk, from one seed', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(80, 24);
    // More lines than 24 rows hold: what scrolled away depends on the first size.
    ring.write(Buffer.from(Array.from({ length: 30 }, (_, i) => `line ${i}\r\n`).join('') + '% claude\r\n'));
    const p = panes(ring, 80, 24);
    expectSameFrame(await frames(p), 'born small');
    p.resize(118, 44);
    for (const [i, chunk] of fixture.chunks.entries()) {
      ring.write(chunk.bytes);
      expectSameFrame(await frames(p), `chunk ${i}`);
    }
    expect(screenParseCounters()['pane-live-seed-first']?.parses).toBe(1);
    expect(screenParseCounters()['pane-live-seed-size']?.parses).toBe(1);
    expect(screenParseCounters()['pane-live']?.parses).toBe(fixture.chunks.length - 1);
  });

  it('a size and back between two reads: the bytes written at the other size are replayed at it', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    for (const chunk of fixture.chunks.slice(0, half)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'before');
    // Narrower and back, at the same row count (no growth): only the size call shows it.
    ring.noteGeometry(60, 44);
    for (const chunk of fixture.chunks.slice(half)) ring.write(chunk.bytes);
    ring.noteGeometry(118, 44);
    expectSameFrame(await frames(p), 'after');
    expect(screenParseCounters()['pane-live-drop-marks']?.parses).toBe(1);
  });

  it('a synchronized update open at the read, then closed', async () => {
    const ring = new RingBuffer(1024 * 1024, 'rust');
    ring.noteGeometry(80, 24);
    const p = panes(ring, 80, 24);
    const steps = [
      'prompt> \r\n',
      '\x1b[?2026h\x1b[H\x1b[2Jframe one, line 1\r\nline 2',
      '\r\nline 3\x1b[?2026l',
      '\x1b[?2026h\x1b[3;1H\x1b[2Kframe two\x1b[5;1Hpartial',
      ' rest\x1b[?2026l\r\nafter',
      '\x1b[?25;2026h\x1b[1;1Hx\x1b[?2026;25l',
    ];
    for (const [i, step] of steps.entries()) {
      ring.write(Buffer.from(step));
      expectSameFrame(await frames(p), `step ${i}`);
      const composer = await screens(p, true, true);
      expect(composer.live, `step ${i} composer`).toEqual(composer.oracle);
    }
    expect(screenParseCounters()['pane-live']?.parses).toBe(steps.length - 1);
  });

  it('a ring that drops bytes while the screen follows it matches a replay of everything written', async () => {
    const small = new RingBuffer(8 * 1024, 'rust');
    const whole = new RingBuffer(8 * 1024 * 1024, 'rust');
    small.noteGeometry(118, 44);
    whole.noteGeometry(118, 44);
    const p = panes(small, 118, 44, replayOnly(whole));
    for (const [i, chunk] of fixture.chunks.entries()) {
      small.write(chunk.bytes);
      whole.write(chunk.bytes);
      const live = await renderPaneScreen(() => p.live, generateTextSnapshot);
      const oracle = await renderPaneScreen(() => p.oracle, replaySnapshot);
      expect(live?.rows, `chunk ${i}`).toEqual(oracle?.rows);
    }
    expect(small.totalBytesWritten).toBeGreaterThan(small.size);
    expect(screenParseCounters()['pane-live-seed-first']?.parses).toBe(1);
  });

  it('more bytes than the ring holds between reads: the screen is seeded again from the replay', async () => {
    const ring = new RingBuffer(8 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    ring.write(fixture.chunks[0].bytes);
    expectSameFrame(await frames(p), 'first');
    for (const chunk of fixture.chunks.slice(1)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'after the gap');
    expect(screenParseCounters()['pane-live-drop-evicted']?.parses).toBe(1);
    expect(screenParseCounters()['pane-live-seed-evicted']?.parses).toBe(1);
  });

  it('a seed of a large ring yields to the event loop while it parses, as the replay does', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    for (let k = 0; ring.size < 3 * 1024 * 1024; k++) ring.write(fixture.chunks[k % fixture.chunks.length].bytes);
    const p = panes(ring, 118, 44);
    const order: string[] = [];
    const read = renderPaneScreen(() => p.live, generateTextSnapshot).then(() => order.push('read'));
    setImmediate(() => order.push('tick'));
    await read;
    expect(order[0]).toBe('tick');
    expect(screenParseCounters()['pane-live-seed-first']?.parses).toBe(1);
  });

  it('a clear or a size call while a seed parses: the next read seeds again', async () => {
    for (const change of ['clear', 'size'] as const) {
      const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
      ring.noteGeometry(118, 44);
      for (let k = 0; ring.size < 3 * 1024 * 1024; k++) ring.write(fixture.chunks[k % fixture.chunks.length].bytes);
      const p = panes(ring, 118, 44);
      const read = renderPaneScreen(() => p.live, generateTextSnapshot);
      // Runs while the seed yields (see the test above).
      setImmediate(() => {
        if (change === 'clear') ring.clear();
        else { ring.noteGeometry(100, 44); ring.write(Buffer.from('at 100 columns\r\n')); ring.noteGeometry(118, 44); }
      });
      await read;
      ring.write(Buffer.from('after\r\n'));
      expectSameFrame(await frames(p), `after a ${change} during the seed`);
    }
  });

  it('a cleared ring is seeded again', async () => {
    const ring = new RingBuffer(1024 * 1024, 'rust');
    ring.noteGeometry(80, 24);
    const p = panes(ring, 80, 24);
    ring.write(Buffer.from('before the clear\r\n'));
    expectSameFrame(await frames(p), 'before');
    ring.clear();
    expectSameFrame(await frames(p), 'cleared, nothing since');
    ring.write(Buffer.from('after\r\n'));
    expectSameFrame(await frames(p), 'after');
    expect(screenParseCounters()['pane-live-drop-cleared']?.parses).toBe(1);
    expect(liveScreenCount()).toBeGreaterThan(0);
  });

  it('a screen with no read for LIVE_IDLE_MS is dropped, and the next read seeds one', async () => {
    const ring = new RingBuffer(1024 * 1024, 'rust');
    ring.noteGeometry(80, 24);
    const p = panes(ring, 80, 24);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      ring.write(Buffer.from('idle pane\r\n'));
      await frames(p);
      const open = liveScreenCount();
      vi.advanceTimersByTime(LIVE_IDLE_MS + 1);
      expect(liveScreenCount()).toBe(open - 1);
      expect(screenParseCounters()['pane-live-drop-idle']?.parses).toBe(1);
      ring.write(Buffer.from('later\r\n'));
      expectSameFrame(await frames(p), 'after the drop');
      expect(screenParseCounters()['pane-live-seed-first']?.parses).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
