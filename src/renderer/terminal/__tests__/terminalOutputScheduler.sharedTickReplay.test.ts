// The recorded Claude Code output, streamed into several visible panes at once
// through the scheduler (shared render tick, typing bursts, DEC 2026 frames),
// ends on the same screen as the same bytes written straight into xterm.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/headless';
import { loadPtyChunkFixture, ptyChunkFixtureNames } from '../../../daemon/__fixtures__/pty-chunks/load';
import {
  flushTerminalOutput,
  noteTerminalInput,
  writeTerminalOutput,
  __resetTerminalOutputSchedulerForTests,
} from '../terminalOutputScheduler';

function screen(term: Terminal): string {
  const b = term.buffer.active;
  const rows: string[] = [];
  for (let y = 0; y < b.length; y++) rows.push(b.getLine(y)?.translateToString(true) ?? '');
  return `${rows.join('\n')}\n@${b.cursorX},${b.cursorY}`;
}

const settle = (term: Terminal) => new Promise<void>((resolve) => term.write('', resolve));

/** mulberry32: seeded, so a failure replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the shared render tick over recorded output', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    __resetTerminalOutputSchedulerForTests();
  });
  afterEach(() => {
    __resetTerminalOutputSchedulerForTests();
    vi.useRealTimers();
  });

  it('ends every pane on the screen the bytes alone draw, byte for byte', async () => {
    const recordings = ptyChunkFixtureNames().map((name) => loadPtyChunkFixture(name));
    expect(recordings.length).toBeGreaterThanOrEqual(4);
    for (let trial = 0; trial < 3; trial++) {
      __resetTerminalOutputSchedulerForTests();
      const next = rng(0x5ab + trial);
      const panes = recordings.map((rec) => {
        const opts = { cols: rec.header.cols, rows: rec.header.rows, allowProposedApi: true, scrollback: 500 };
        const term = new Terminal(opts);
        const reference = new Terminal(opts);
        const handed: string[] = [];
        // Some frames wrapped in DEC 2026, as macOS Claude Code draws them.
        const chunks = rec.chunks.map((c) => {
          const text = c.bytes.toString('utf8');
          return next() < 0.3 ? `\x1b[?2026h${text}\x1b[?2026l` : text;
        });
        const sink = { write: (data: string) => { handed.push(data); } };
        return { term, reference, handed, chunks, sink, at: 0 };
      });
      // Interleave the panes' chunks at random gaps, with typing now and then.
      while (panes.some((p) => p.at < p.chunks.length)) {
        const live = panes.filter((p) => p.at < p.chunks.length);
        const p = live[Math.floor(next() * live.length)];
        if (next() < 0.05) noteTerminalInput(p.sink);
        writeTerminalOutput(p.sink, p.chunks[p.at++], { foreground: true });
        vi.advanceTimersByTime(Math.floor(next() * 12));
      }
      vi.advanceTimersByTime(1000);
      for (const p of panes) flushTerminalOutput(p.sink);
      vi.runAllTimers();
      vi.useRealTimers();
      for (const p of panes) {
        const sent = p.chunks.join('');
        // Byte order: what reached xterm is what was sent, plus at most the
        // synthetic ENDs that close a frame held past its safety deadline.
        expect(p.handed.join('').replaceAll('\x1b[?2026l', '')).toBe(sent.replaceAll('\x1b[?2026l', ''));
        // And the screen those hand-offs draw is the screen the bytes draw.
        for (const data of p.handed) p.term.write(data);
        p.reference.write(sent);
        await settle(p.term);
        await settle(p.reference);
        expect(screen(p.term)).toBe(screen(p.reference));
        p.term.dispose();
        p.reference.dispose();
      }
      vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    }
  });
});
