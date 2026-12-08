// A live screen (liveScreen.ts) must answer what a whole-ring read of the same
// bytes answers. The oracle is the same reader on the same ring with its
// readTail hidden, which sends it down the replay path. Reads run at every
// chunk boundary of the recorded Claude Code takes, the awaiting edges
// (OSC 7501 blocked) among them, and at the edges where the live screen must
// give way to the replay: a taller size inside the window, a synchronized
// update open at the read, and a ring that drops bytes.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RingBuffer } from '../RingBuffer';
import { enqueueSnapshotJob, generateTextSnapshot } from '../HeadlessSnapshot';
import { OutputModeTracker } from '../util/outputModeTracker';
import { renderPaneScreen, type AwaitingFrame } from '../AwaitingScreenVerifier';
import { queuedScreenText, type TextReadSession } from '../queuedSessionText';
import { resetScreenReadCounters, screenParseCounters } from '../screenReadCache';
import { LIVE_FEED_MAX_BYTES, LIVE_IDLE_MS, dropLiveScreens, liveScreenCount, readLiveScreen } from '../liveScreen';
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
  bridge: { isMuted: boolean; outputModes: OutputModeTracker | null };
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

const table = (pane: Pane) => ({ getSession: (id: string): TextReadSession | undefined => (id === 'p' ? pane as unknown as TextReadSession : undefined) });
const strip = (o: Awaited<ReturnType<typeof queuedScreenText>>) => (o?.ok ? { rows: o.rows, bufferType: o.bufferType, rowsBelowCursor: o.rowsBelowCursor } : o);

async function screens(p: { live: Pane; oracle: Pane }, undimmed: boolean, keepUnknown: boolean) {
  const live = await queuedScreenText(table(p.live), 'p', undimmed, { keepUnknown });
  const oracle = await queuedScreenText(table(p.oracle), 'p', undimmed, { keepUnknown });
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

  /** Seeds and drops by reason, and nothing else. */
  const seedsAndDrops = () => Object.fromEntries(Object.entries(screenParseCounters())
    .filter(([k]) => k.startsWith('pane-live-seed-') || k.startsWith('pane-live-drop-')).map(([k, c]) => [k, c.parses]));

  it("a viewer attaching at the pane's size (the pipe's settle) keeps the screen, which reads what a fresh seed reads", async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    for (const chunk of fixture.chunks.slice(0, half)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'before the attach');
    ring.settleGeometry();
    for (const chunk of fixture.chunks.slice(half)) ring.write(chunk.bytes);
    const kept = await frames(p);
    expectSameFrame(kept, 'after the attach');
    expect(seedsAndDrops()).toEqual({ 'pane-live-seed-first': 1 });
    expect(screenParseCounters()['pane-live']?.parses).toBe(1);
    // Another pane object is another owner: its first read seeds from the ring as it is now.
    const other: Pane = { ...p.live };
    const fresh = await renderPaneScreen(() => other, generateTextSnapshot);
    expect(seedsAndDrops()).toEqual({ 'pane-live-seed-first': 2 });
    expect(fresh).not.toBeNull();
    expect(kept.live).toEqual(fresh);
  });

  it('a viewer whose size was provisional until its replay went out: kept through the settle, seeded again by the next size call', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    for (const chunk of fixture.chunks.slice(0, half)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'before');
    // The new viewer's size, sent before its replay is out.
    for (const pane of [p.live, p.oracle]) { pane.meta = { cols: 100, rows: 44 }; pane.ptyProcess = { cols: 100, rows: 44 }; }
    ring.noteGeometry(100, 44, false);
    ring.write(Buffer.from('\x1b[1;1Hat 100 columns'));
    expectSameFrame(await frames(p), 'provisional');
    ring.settleGeometry();
    for (const chunk of fixture.chunks.slice(half, half + 20)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'settled');
    expect(seedsAndDrops()).toEqual({ 'pane-live-seed-first': 1, 'pane-live-drop-size': 1, 'pane-live-seed-size': 1 });
    p.resize(118, 44);
    for (const chunk of fixture.chunks.slice(half + 20)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'after the next size');
    expect(seedsAndDrops()).toEqual({ 'pane-live-seed-first': 1, 'pane-live-drop-size': 2, 'pane-live-seed-size': 2 });
  });

  it('a same-size attach, then a resize: only the resize seeds again', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    for (const chunk of fixture.chunks.slice(0, half)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'before');
    ring.settleGeometry();
    ring.write(fixture.chunks[half].bytes);
    expectSameFrame(await frames(p), 'after the attach');
    p.resize(118, 40);
    for (const chunk of fixture.chunks.slice(half + 1)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'after the resize');
    expect(seedsAndDrops()).toEqual({ 'pane-live-seed-first': 1, 'pane-live-drop-size': 1, 'pane-live-seed-size': 1 });
  });

  it('a same-size attach, then more bytes than the ring holds: only the gap seeds again', async () => {
    const ring = new RingBuffer(8 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    ring.write(fixture.chunks[0].bytes);
    expectSameFrame(await frames(p), 'first');
    ring.settleGeometry();
    ring.write(fixture.chunks[1].bytes);
    expectSameFrame(await frames(p), 'after the attach');
    for (const chunk of fixture.chunks.slice(2)) ring.write(chunk.bytes);
    expectSameFrame(await frames(p), 'after the gap');
    expect(seedsAndDrops()).toEqual({ 'pane-live-seed-first': 1, 'pane-live-drop-evicted': 1, 'pane-live-seed-evicted': 1 });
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
      // The whole frame: rows, wrapped flags, mark, no unknown cells.
      expectSameFrame(await frames(p), `chunk ${i}`);
      const composer = await screens(p, true, true);
      expect(composer.live, `chunk ${i} composer`).toEqual(composer.oracle);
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

run("live screen: reads that wait, modes, and the screen's lifetime", () => {
  const fixture = loadPtyChunkFixture('rustpty-claude-permission.jsonl.gz');

  it("a 'screen' read waiting for its turn while the pane resizes, clears or writes answers the replay at the end", async () => {
    for (const change of ['size', 'clear', 'write'] as const) {
      resetScreenReadCounters();
      const ring = new RingBuffer(1024 * 1024, 'rust');
      ring.noteGeometry(80, 24);
      const p = panes(ring, 80, 24);
      ring.write(Buffer.from('prompt>\r\n'));
      let release!: () => void;
      const blocker = new Promise<void>((resolve) => { release = resolve; });
      const held = enqueueSnapshotJob(() => blocker);
      const waiting = queuedScreenText(table(p.live), 'p', true, { keepUnknown: true });
      if (change === 'size') p.resize(40, 24);
      if (change === 'clear') ring.clear();
      ring.write(Buffer.from('x'.repeat(60)));
      release();
      await held;
      const live = strip(await waiting);
      const oracle = strip(await queuedScreenText(table(p.oracle), 'p', true, { keepUnknown: true }));
      expect(live, change).toEqual(oracle);
      if (change === 'size') expect(oracle && 'rows' in oracle ? oracle.rows.slice(1, 3).map((r) => r.text) : null).toEqual(['x'.repeat(40), 'x'.repeat(20)]);
      // And the next read, at the new size, from a screen seeded at it.
      ring.write(Buffer.from('\r\nnext'));
      const next = await screens(p, true, true);
      expect(next.live, `${change}, next read`).toEqual(next.oracle);
    }
  });

  it('a pane with a mode tracker: its preamble seeds the screen, and another tracker seeds it again', async () => {
    const ring = new RingBuffer(16 * 1024, 'rust');
    const modes = new OutputModeTracker();
    const put = (text: string) => { ring.write(Buffer.from(text)); modes.feed(text, ring.totalBytesWritten); };
    ring.noteGeometry(80, 24);
    // Modes set early, then aged out of the ring: only the preamble restores them.
    put('\x1b[?2004h\x1b[?1049h\x1b[H\x1b[2J');
    for (let i = 0; ring.totalBytesWritten < 40 * 1024; i++) put(`\x1b[${(i % 24) + 1};1Hrow ${i} ${'.'.repeat(60)}`);
    const p = panes(ring, 80, 24);
    p.live.bridge.outputModes = modes;
    p.oracle.bridge.outputModes = modes;
    expectSameFrame(await frames(p), 'seeded with the preamble');
    const composer = await screens(p, true, true);
    expect(composer.live).toEqual(composer.oracle);
    const other = new OutputModeTracker();
    other.feed('\x1b[?1049h', ring.totalBytesWritten);
    p.live.bridge.outputModes = other;
    p.oracle.bridge.outputModes = other;
    expectSameFrame(await frames(p), 'another tracker');
    expect(screenParseCounters()['pane-live-drop-modes']?.parses).toBe(1);
  });

  it('more than LIVE_FEED_MAX_BYTES between reads: seeded again', async () => {
    const ring = new RingBuffer(8 * 1024 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    ring.write(fixture.chunks[0].bytes);
    expectSameFrame(await frames(p), 'first');
    for (let k = 1; ring.totalBytesWritten < LIVE_FEED_MAX_BYTES + 64 * 1024; k++) ring.write(fixture.chunks[k % fixture.chunks.length].bytes);
    expectSameFrame(await frames(p), 'after a large gap');
    expect(screenParseCounters()['pane-live-drop-large']?.parses).toBe(1);
  });

  it('a ring that woke from hibernation is seeded again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-live-screen-'));
    try {
      const ring = new RingBuffer(1024 * 1024, 'rust');
      ring.noteGeometry(80, 24);
      const p = panes(ring, 80, 24);
      ring.write(Buffer.from('before sleep\r\n'));
      expectSameFrame(await frames(p), 'before');
      expect(await ring.hibernate(path.join(dir, 'p.buf'), () => true)).toBeGreaterThan(0);
      ring.write(Buffer.from('after waking\r\n'));
      expectSameFrame(await frames(p), 'after');
      expect(screenParseCounters()['pane-live-drop-woke']?.parses).toBe(1);
      ring.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a plain reader reads the replay while the screen has unknown-cell fill, or before there is one', async () => {
    const ring = new RingBuffer(8 * 1024, 'rust');
    ring.noteGeometry(118, 44);
    const p = panes(ring, 118, 44);
    for (const chunk of fixture.chunks) ring.write(chunk.bytes);
    const plain = await screens(p, false, false);
    expect(plain.live).toEqual(plain.oracle);
    expect(screenParseCounters()['screen-live-skip-none']?.parses).toBe(1);
    const composer = await screens(p, true, true);
    expect(composer.live).toEqual(composer.oracle);
    // A new byte: past the reuse of the first plain read's answer.
    ring.write(Buffer.from(' '));
    const again = await screens(p, false, false);
    expect(again.live).toEqual(again.oracle);
    expect(screenParseCounters()['screen-live-skip-marked']?.parses).toBe(1);
  });

  it("a session's screens are dropped when it ends", async () => {
    const ring = new RingBuffer(1024 * 1024, 'rust');
    ring.noteGeometry(80, 24);
    const p = panes(ring, 80, 24);
    ring.write(Buffer.from('closing\r\n'));
    await frames(p);
    await screens(p, true, true);
    const open = liveScreenCount();
    dropLiveScreens(p.live);
    expect(liveScreenCount()).toBe(open - 2);
    expect(screenParseCounters()['pane-live-drop-closed']?.parses).toBe(1);
    expect(screenParseCounters()['screen-live-drop-closed']?.parses).toBe(1);
  });

  it('an ESC D or ESC E split by a read is run as the replay runs it', async () => {
    const cases = [
      ['\x1b', 'D'], ['\x1b', 'E'], ['\x1b\x7f', 'D'], ['\x1b\x7f\x7f', 'E'],
    ];
    for (const [head, tail] of cases) {
      const ring = new RingBuffer(1024 * 1024, 'rust');
      ring.noteGeometry(10, 5);
      const p = panes(ring, 10, 5);
      // A row that wraps into the next, the cursor back on it: xterm's index
      // keeps its wrap where a line feed ends it (index_like_xterm).
      ring.write(Buffer.from('abcdefghijKL\x1b[1;5H' + head));
      expectSameFrame(await frames(p), `${JSON.stringify(head)} read`);
      const before = await screens(p, true, true);
      expect(before.live).toEqual(before.oracle);
      ring.write(Buffer.from(tail + 'klm'));
      expectSameFrame(await frames(p), `${JSON.stringify(head + tail)}`);
      const after = await screens(p, true, true);
      expect(after.live, JSON.stringify(head + tail)).toEqual(after.oracle);
    }
  });

  it('after a seed ran out of budget, reads use the replay for a while instead of seeding again', async () => {
    const owner = {};
    const ring = { totalBytesWritten: 1, clearGeneration: 0, geometryGeneration: 0, lastWakeAt: 0, readTail: () => null };
    const seed = vi.fn(() => ({ replay: Buffer.from('x'.repeat(1000)), geometry: undefined, writtenAt: 1, marked: false }));
    const req = { cols: 80, rows: 24, undimmed: false, modes: '0', seed, budgetMs: -1 };
    expect(await readLiveScreen(owner, ring, 'screen', req)).toBeNull();
    expect(await readLiveScreen(owner, ring, 'screen', req)).toBeNull();
    expect(seed).toHaveBeenCalledTimes(1);
    expect(screenParseCounters()['screen-live-skip-budget']?.parses).toBe(1);
    expect(screenParseCounters()['screen-live-skip-budget-held']?.parses).toBe(1);
  });

  it('none where the text snapshot does not parse natively (WMUX_RUST_SNAPSHOT)', async () => {
    const saved = process.env.WMUX_RUST_SNAPSHOT;
    process.env.WMUX_RUST_SNAPSHOT = 'off';
    try {
      const seed = vi.fn(() => null);
      const ring = { totalBytesWritten: 0, clearGeneration: 0, geometryGeneration: 0, lastWakeAt: 0, readTail: () => null };
      expect(await readLiveScreen({}, ring, 'pane', { cols: 80, rows: 24, undimmed: false, modes: '0', seed })).toBeNull();
      expect(seed).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.WMUX_RUST_SNAPSHOT;
      else process.env.WMUX_RUST_SNAPSHOT = saved;
    }
  });
});
