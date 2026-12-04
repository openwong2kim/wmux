// The output interpreter reads a native PTY chunk's own bytes, so a chunk whose
// analysis waits (M3 A1) outlives its PTY callback: the bridge's queue entry
// takes it (terminalPty's `keep`) and disposes it when the entry leaves the
// queue. These pin that every chunk is disposed exactly once on every path,
// that nothing reads a chunk after its disposal, and that the interpreter's
// results (OSC 133 offsets, the OSC 7501 reply order) are the text path's.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge, PROGRAM_STATUS_PROBE_REPLY } from '../DaemonPTYBridge';
import { PromptEventLog } from '../PromptEventLog';
import { RingBuffer } from '../RingBuffer';
import { OutputInterpreter } from '../OutputInterpreter';
import { LOOP_SATURATED_ENTER_MS, noteLoopLag, resetLoopSaturationForTests } from '../loopSaturation';
import { loadNativeTerminalCore, nativeCorePath, type NativeOutputChunk } from '../../shared/nativeTerminalCore';

const available = fs.existsSync(nativeCorePath());
// As in src/test-utils/requireRustEngine.ts: on CI a missing module fails, it never skips.
const promised = process.env.WMUX_REQUIRE_RUST_CORE === '1'
  || (Boolean(process.env.CI) && process.env.WMUX_TERMINAL_CORE_NOT_NEEDED !== '1');

/** Every chunk handed out, how often it was disposed, and every read after a disposal. */
class Chunks {
  readonly disposals = new Map<NativeOutputChunk, number>();
  readonly misuse: string[] = [];
  make(text: string): NativeOutputChunk {
    const Decoder = loadNativeTerminalCore('pty-v1').NativeOutputDecoder;
    if (!Decoder) throw new Error('The terminal core has no output decoder');
    const chunk = new Decoder().feed(Buffer.from(text), true);
    const dispose = chunk.dispose.bind(chunk);
    const readBytes = chunk.readBytes.bind(chunk);
    this.disposals.set(chunk, 0);
    chunk.dispose = () => { this.disposals.set(chunk, (this.disposals.get(chunk) ?? 0) + 1); dispose(); };
    chunk.readBytes = () => { this.check(chunk, 'readBytes'); return readBytes(); };
    return chunk;
  }
  check(chunk: NativeOutputChunk, what: string): void {
    if ((this.disposals.get(chunk) ?? 0) > 0) this.misuse.push(what);
  }
  /** Chunks not disposed yet. */
  get live(): number { return [...this.disposals.values()].filter((n) => n === 0).length; }
  /** Disposal counts other than one. */
  get wrong(): number[] { return [...this.disposals.values()].filter((n) => n !== 1); }
}

/** A Rust-backed PTY that hands chunks over as terminalPty's pump does. */
function nativePty(chunks: Chunks) {
  let listener: ((chunk: NativeOutputChunk, keep: () => boolean) => void) | null = null;
  let exit: ((e: { exitCode: number }) => void) | null = null;
  const writes: string[] = [];
  const pty = {
    backend: 'rust',
    onData: () => { throw new Error('a native PTY delivers chunks'); },
    onNativeData: (cb: typeof listener) => { listener = cb; return { dispose: () => { listener = null; } }; },
    onExit: (cb: typeof exit) => { exit = cb; return { dispose: () => { exit = null; } }; },
    write: (data: string) => { writes.push(data); },
  } as unknown as IPty;
  return {
    pty, writes,
    /** terminalPty's pump: the chunk is disposed when the listener returns or throws, unless kept. */
    feed(text: string): NativeOutputChunk {
      const chunk = chunks.make(text);
      let kept = false;
      try { listener?.(chunk, () => !kept && (kept = true)); } finally { if (!kept) chunk.dispose(); }
      return chunk;
    },
    exit: () => exit?.({ exitCode: 0 }),
  };
}

describe.runIf(available || promised)('DaemonPTYBridge: native chunk ownership', () => {
  let chunks: Chunks;
  let bridge: DaemonPTYBridge;
  let pty: ReturnType<typeof nativePty>;
  let ring: RingBuffer;
  let log: PromptEventLog;
  let fed: NativeOutputChunk[];
  const settle = () => vi.advanceTimersByTime(0);

  beforeEach(() => {
    vi.useFakeTimers();
    chunks = new Chunks();
    fed = [];
    // The interpreter's reads, checked against the chunk's disposal.
    const feed = OutputInterpreter.prototype.feed;
    vi.spyOn(OutputInterpreter.prototype, 'feed').mockImplementation(function (this: OutputInterpreter, text, end, chunk) {
      if (chunk) { chunks.check(chunk, 'interpreter'); fed.push(chunk); }
      return feed.call(this, text, end, chunk);
    });
    bridge = new DaemonPTYBridge();
    pty = nativePty(chunks);
    ring = new RingBuffer(65536);
    log = new PromptEventLog();
    bridge.setupDataForwarding(pty.pty, ring, 'pane-a', log);
    expect((bridge as unknown as { outputInterpreter: OutputInterpreter }).outputInterpreter.backend).toBe('rust');
  });
  afterEach(() => {
    bridge.cleanup();
    resetLoopSaturationForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
    // On every path: each chunk disposed exactly once, none read after it.
    expect(chunks.wrong).toEqual([]);
    expect(chunks.live).toBe(0);
    expect(chunks.misuse).toEqual([]);
  });

  it('a chunk waiting for its analysis is kept, read from its bytes, then disposed', () => {
    const viewer = vi.fn();
    bridge.on('data', viewer);
    const a = pty.feed('\x1b]133;A\x07');
    const b = pty.feed('\x1b[?1049h');
    expect(chunks.live).toBe(2); // the queue holds both
    settle();
    expect(fed).toEqual([a, b]);
    expect(chunks.live).toBe(0);
    expect(viewer).toHaveBeenCalledTimes(2);
    expect(bridge.outputModes?.altScreen).toBe(true);
  });

  it('a chunk analysed inside its callback (loop saturated) is left to the PTY', () => {
    noteLoopLag(LOOP_SATURATED_ENTER_MS + 1);
    const a = pty.feed('\x1b]133;A\x07');
    expect(fed).toEqual([a]);
    expect(chunks.disposals.get(a)).toBe(1);
  });

  it('a chunk a reader flushes before the callback returns (a data listener) is left to the PTY', () => {
    bridge.on('data', () => bridge.flushPendingDetection());
    const a = pty.feed('\x1b]133;A\x07');
    expect(fed).toEqual([a]);
    expect(chunks.disposals.get(a)).toBe(1);
  });

  it('a chunk still queued when a listener throws is kept, and disposed by its analysis', () => {
    bridge.once('data', () => { throw new Error('viewer failed'); });
    expect(() => pty.feed('\x1b]133;A\x07')).toThrow('viewer failed');
    const [a] = chunks.disposals.keys();
    expect(chunks.live).toBe(1);
    settle();
    expect(fed).toEqual([a]);
  });

  it('chunks queued at the session\'s exit are analysed and disposed before it; later ones at once', () => {
    const a = pty.feed('\x1b]133;C\x07');
    pty.exit();
    expect(fed).toEqual([a]);
    expect(chunks.live).toBe(0);
    const b = pty.feed('late');
    expect(fed).toEqual([a, b]);
    expect(chunks.live).toBe(0);
  });

  it('cleanup analyses what waits, then disposes it', () => {
    const a = pty.feed('\x1b]133;A\x07');
    bridge.cleanup();
    expect(fed).toEqual([a]);
    expect(chunks.live).toBe(0);
  });

  it('a respawn analyses the old chunks against the old setup and disposes them', () => {
    const a = pty.feed('\x1b]133;A\x07');
    bridge.setupDataForwarding(nativePty(chunks).pty, new RingBuffer(65536), 'pane-a', log);
    expect(fed).toEqual([a]);
    expect(chunks.live).toBe(0);
  });

  it('chunks dropped unanalysed (the bridge cleaned up mid-analysis) are disposed and never read', () => {
    let once = true;
    bridge.on('prompt', () => { if (once) { once = false; bridge.cleanup(); } });
    const a = pty.feed('\x1b]133;A\x07');
    const b = pty.feed('\x1b]133;B\x07');
    settle();
    expect(fed).toEqual([a]);
    expect(chunks.disposals.get(b)).toBe(1);
  });

  it('a chunk whose session is cleaned up during its own analysis is read before it is disposed', () => {
    // The activity edge fires inside the chunk's analysis, before the interpreter reads it.
    bridge.once('active', () => bridge.cleanup());
    const a = pty.feed('x'.repeat(3000));
    settle();
    expect(fed).toEqual([a]);
  });

  it('muted output is not kept, and its replay is read from its text', () => {
    bridge.setMuted(true);
    pty.feed('held \x1b[?2004h');
    expect(chunks.live).toBe(0);
    bridge.setMuted(false, { replayHeld: true });
    settle();
    expect(fed).toEqual([]);
    expect(bridge.outputModes?.isSet(2004)).toBe(true);
  });

  it('a chunk whose marks are rewritten leaves the byte path and is not kept', () => {
    bridge.cleanup();
    bridge = new DaemonPTYBridge();
    bridge.setupDataForwarding(pty.pty, new RingBuffer(65536), 'pane-a', new PromptEventLog(), 'integrated');
    pty.feed('\x1b]133;C\x07');
    settle();
    fed.length = 0;
    pty.feed('\x1b]133;A\x07kimi> '); // a program's mark while the command runs: rewritten
    expect(chunks.live).toBe(0);
    settle();
    expect(fed).toEqual([]);
  });

  // DaemonPTYBridge.forwardFirst.test.ts, on the byte path.
  it('OSC 133 events are logged at their chunk\'s byte offset and time', () => {
    const t = Date.now();
    pty.feed('a'.repeat(10) + '\x1b]133;A\x07');
    vi.setSystemTime(t + 50);
    pty.feed('한'.repeat(20) + '\x1b]133;B\x07');
    vi.setSystemTime(t + 200);
    expect(log.snapshot().map((e) => [e.type, e.byteOffset, e.ts])).toEqual([
      ['prompt_start', 18, t],
      ['prompt_end', 18 + 60 + 8, t + 50],
    ]);
    expect(fed).toHaveLength(2);
  });

  // DaemonPTYBridge.programStatusQuery.test.ts, on the byte path.
  it('the OSC 7501 reply reaches the PTY before the chunk carrying the query goes to any viewer', () => {
    bridge.noteAgentProcess({ slug: 'claude', alive: true });
    const writesAtEmit: number[] = [];
    bridge.on('data', () => writesAtEmit.push(pty.writes.length));
    const a = pty.feed('\x1b]7501;?\x07\x1b[c');
    expect(writesAtEmit).toEqual([1]);
    expect(pty.writes).toEqual([PROGRAM_STATUS_PROBE_REPLY]);
    expect(fed).toEqual([a]);
  });
});
