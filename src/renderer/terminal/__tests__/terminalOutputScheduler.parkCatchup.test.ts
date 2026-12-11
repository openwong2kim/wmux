// A parked pane (a background workspace, or one under a rail page such as
// Fleet) holds its output unparsed, and its reveal hands the backlog over in
// one catch-up. That catch-up must end on the screen the pane would show had
// it never been parked: same rows, same scrollback, same cursor. Recorded agent
// output, real xterm parsing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/headless';
import { loadPtyChunkFixture, ptyChunkFixtureNames } from '../../../daemon/__fixtures__/pty-chunks/load';
import {
  flushTerminalOutput,
  getQueuedCharCount,
  writeTerminalOutput,
  __resetTerminalOutputSchedulerForTests,
} from '../terminalOutputScheduler';

/** Every buffer row (scrollback included), then the cursor. */
function screen(term: Terminal): string {
  const b = term.buffer.active;
  const rows: string[] = [];
  for (let y = 0; y < b.length; y++) rows.push(b.getLine(y)?.translateToString(true) ?? '');
  return `${term.cols}x${term.rows}\n${rows.join('\n')}\n@${b.cursorX},${b.cursorY} base=${b.baseY}`;
}

const settle = (term: Terminal) => new Promise<void>((resolve) => term.write('', resolve));

/** One pane's scheduler sink: what the scheduler hands to xterm, in order. */
function sink() {
  const handed: string[] = [];
  return { handed, write: (data: string) => { handed.push(data); } };
}

async function parse(term: Terminal, handed: string[]): Promise<void> {
  for (const data of handed) term.write(data);
  await settle(term);
}

describe('a parked pane catches up to the screen it would have shown', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    __resetTerminalOutputSchedulerForTests();
  });
  afterEach(() => {
    __resetTerminalOutputSchedulerForTests();
    vi.useRealTimers();
  });

  /**
   * Feeds the same recording to a pane that is parked a third of the way in
   * (retained, as useTerminal writes a hidden daemon pane) and revealed at the
   * end, and to a control that stays shown throughout. `resizeAt` models a
   * window resize while the pane is parked: the control fits at the moment of
   * the reveal, the parked pane fits after its catch-up (the reveal flushes the
   * backlog, then fits a frame later). The PTY is never resized while parked,
   * so both panes receive bytes written for the original width.
   *
   * What this asserts is the reveal's intended order: the whole backlog parsed,
   * then the fit. Not covered: xterm parses a write asynchronously and the
   * reveal fits one frame later, and a backlog over REVEAL_FLUSH_MAX_CHARS
   * drains across frames, so after a size change a fit can land mid-backlog
   * and the rest parses at the new width. That is how a background
   * workspace's reveal already behaves, and the fit's SIGWINCH has the program
   * redraw at the new size.
   */
  async function run(name: string, resizeTo?: { cols: number; rows: number }) {
    const rec = loadPtyChunkFixture(name);
    const opts = { cols: rec.header.cols, rows: rec.header.rows, allowProposedApi: true, scrollback: 1000 };
    const parked = { term: new Terminal(opts), ...sink() };
    const control = { term: new Terminal(opts), ...sink() };
    const chunks = rec.chunks.map((c) => c.bytes.toString('utf8'));
    const parkAt = Math.floor(chunks.length / 3);
    let queuedWhileParked = 0;
    chunks.forEach((data, i) => {
      const shown = i < parkAt;
      writeTerminalOutput(parked, data, { foreground: shown, retainWhenHidden: true });
      writeTerminalOutput(control, data, { foreground: true, retainWhenHidden: true });
      if (!shown) queuedWhileParked = Math.max(queuedWhileParked, getQueuedCharCount(parked));
      vi.advanceTimersByTime(5);
    });
    // Parked bytes wait for the reveal, however long it takes.
    vi.advanceTimersByTime(60_000);
    expect(queuedWhileParked).toBeGreaterThan(0);
    expect(getQueuedCharCount(parked)).toBeGreaterThan(0);
    flushTerminalOutput(control);
    // The reveal: the backlog is handed over in one catch-up.
    flushTerminalOutput(parked);
    vi.runAllTimers();
    expect(getQueuedCharCount(parked)).toBe(0);
    vi.useRealTimers();
    // Same bytes, same order, whichever path they took.
    expect(parked.handed.join('')).toBe(control.handed.join(''));
    expect(parked.handed.join('')).toBe(chunks.join(''));
    await parse(control.term, control.handed);
    await parse(parked.term, parked.handed);
    if (resizeTo) {
      control.term.resize(resizeTo.cols, resizeTo.rows);
      parked.term.resize(resizeTo.cols, resizeTo.rows);
    }
    const result = { parked: screen(parked.term), control: screen(control.term) };
    parked.term.dispose();
    control.term.dispose();
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    return result;
  }

  it('ends byte for byte on the never-parked screen, every recording', async () => {
    const names = ptyChunkFixtureNames();
    expect(names.length).toBeGreaterThanOrEqual(4);
    for (const name of names) {
      const { parked, control } = await run(name);
      expect(parked, name).toBe(control);
    }
  });

  it('a window resize while parked ends on the control screen after its fit', async () => {
    // Narrower and shorter, so the fit reflows the scrollback and moves the cursor.
    for (const name of ptyChunkFixtureNames()) {
      const rec = loadPtyChunkFixture(name);
      const to = { cols: Math.max(20, rec.header.cols - 17), rows: Math.max(5, rec.header.rows - 4) };
      const { parked, control } = await run(name, to);
      expect(parked.startsWith(`${to.cols}x${to.rows}\n`), name).toBe(true);
      expect(parked, name).toBe(control);
    }
  });
});
