// The unfocused redraw cap: visible panes the user is not working in hand their
// output to xterm together on one clock-aligned tick, while the pane the user
// works in keeps today's timing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getQueuedCharCount,
  isTerminalOutputCapped,
  noteTerminalInput,
  promoteTerminalToPriorityDrain,
  releaseCappedTerminalOutput,
  writeTerminalOutput,
  __resetTerminalOutputSchedulerForTests,
  __setUnfocusedRedrawCapHzForTests,
  type SchedulableTerminal,
} from '../terminalOutputScheduler';
import { revealBacklogChars } from '../revealCatchup';

// The timing cases run at 20 Hz (a whole-millisecond tick); the default
// (15 Hz) is checked on its own below.
const TICK = 50;

function makeTerminal(): SchedulableTerminal & { writes: Array<{ at: number; data: string }> } {
  const t = {
    writes: [] as Array<{ at: number; data: string }>,
    write(data: string) { t.writes.push({ at: performance.now(), data }); },
  };
  return t;
}

const text = (t: { writes: Array<{ data: string }> }) => t.writes.map((w) => w.data).join('');
const capped = { foreground: true, capped: true } as const;
const uncapped = { foreground: true, capped: false } as const;

describe('the unfocused redraw cap', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    __resetTerminalOutputSchedulerForTests();
    __setUnfocusedRedrawCapHzForTests(20);
  });
  afterEach(() => {
    __resetTerminalOutputSchedulerForTests();
    vi.useRealTimers();
  });

  it('hands capped output from several panes over together on the tick', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    const c = makeTerminal();
    vi.advanceTimersByTime(3);
    writeTerminalOutput(a, 'a1', capped);
    vi.advanceTimersByTime(11);
    writeTerminalOutput(b, 'b1', capped);
    vi.advanceTimersByTime(20);
    writeTerminalOutput(c, 'c1', capped);
    writeTerminalOutput(a, 'a2', capped);
    expect(isTerminalOutputCapped(a)).toBe(true);
    vi.advanceTimersByTime(TICK);
    expect(a.writes).toEqual([{ at: TICK, data: 'a1a2' }]);
    expect(b.writes).toEqual([{ at: TICK, data: 'b1' }]);
    expect(c.writes).toEqual([{ at: TICK, data: 'c1' }]);
  });

  it('hands a streaming capped pane over at most once per tick', () => {
    const a = makeTerminal();
    // 200 lines/s, a build log's pace.
    for (let i = 0; i < 200; i++) {
      writeTerminalOutput(a, `line ${i}\r\n`, capped);
      vi.advanceTimersByTime(5);
    }
    vi.advanceTimersByTime(TICK);
    const times = a.writes.map((w) => w.at);
    expect(times.length).toBeLessThanOrEqual(1000 / TICK + 1);
    for (const at of times) expect(at % TICK).toBe(0);
    expect(text(a)).toBe(Array.from({ length: 200 }, (_, i) => `line ${i}\r\n`).join(''));
  });

  it('leaves the focused pane on its own timing next to capped peers', () => {
    const focused = makeTerminal();
    const other = makeTerminal();
    vi.advanceTimersByTime(7);
    writeTerminalOutput(focused, 'f1', uncapped);
    vi.advanceTimersByTime(0);
    // Alone: next task, as before.
    expect(focused.writes).toEqual([{ at: 7, data: 'f1' }]);
    writeTerminalOutput(other, 'o1', capped);
    vi.advanceTimersByTime(3);
    writeTerminalOutput(focused, 'f2', uncapped);
    vi.advanceTimersByTime(30);
    // A capped pane streaming is still a peer: the focused pane keeps the
    // shared 33 ms tick it had before, and the capped pane is not pulled along.
    expect(focused.writes.at(-1)).toEqual({ at: 33, data: 'f2' });
    expect(other.writes).toEqual([]);
    // Typing keeps the direct, synchronous echo path.
    vi.advanceTimersByTime(3);
    expect(performance.now()).toBe(43);
    noteTerminalInput(focused);
    writeTerminalOutput(focused, 'x', uncapped);
    expect(focused.writes.at(-1)).toEqual({ at: 43, data: 'x' });
    vi.advanceTimersByTime(TICK);
    expect(other.writes).toEqual([{ at: TICK, data: 'o1' }]);
  });

  it('hands a pane over at once when it becomes uncapped, keeping byte order', () => {
    const a = makeTerminal();
    vi.advanceTimersByTime(4);
    writeTerminalOutput(a, 'one ', capped);
    writeTerminalOutput(a, 'two ', capped);
    releaseCappedTerminalOutput(a);
    expect(isTerminalOutputCapped(a)).toBe(false);
    vi.advanceTimersByTime(0);
    expect(a.writes).toEqual([{ at: 4, data: 'one two ' }]);

    // An uncapped write behind a capped backlog drains both, in order, now.
    vi.advanceTimersByTime(2);
    writeTerminalOutput(a, 'three ', capped);
    writeTerminalOutput(a, 'four', uncapped);
    vi.advanceTimersByTime(0);
    expect(text(a)).toBe('one two three four');
    expect(a.writes.at(-1)?.at).toBe(6);
  });

  it('stops capping a pane typed into within the last second', () => {
    const a = makeTerminal();
    writeTerminalOutput(a, 'held', capped);
    vi.advanceTimersByTime(5);
    noteTerminalInput(a);
    // The held output goes ahead of the echo.
    vi.advanceTimersByTime(0);
    expect(a.writes).toEqual([{ at: 5, data: 'held' }]);
    writeTerminalOutput(a, 'e', capped);
    expect(a.writes.at(-1)).toEqual({ at: 5, data: 'e' });
    // Past the echo window but within the second: next task, not the tick.
    vi.advanceTimersByTime(400);
    writeTerminalOutput(a, 'redraw', capped);
    expect(isTerminalOutputCapped(a)).toBe(false);
    vi.advanceTimersByTime(0);
    expect(a.writes.at(-1)).toEqual({ at: 405, data: 'redraw' });
    // A second later the pane is capped again.
    vi.advanceTimersByTime(1000);
    writeTerminalOutput(a, 'later', capped);
    expect(isTerminalOutputCapped(a)).toBe(true);
  });

  it('hands a capped pane\'s terminal query over without waiting for the tick', () => {
    const a = makeTerminal();
    vi.advanceTimersByTime(2);
    writeTerminalOutput(a, 'before ', capped);
    // A device-status query split across two chunks.
    writeTerminalOutput(a, '\x1b[', capped);
    vi.advanceTimersByTime(1);
    expect(a.writes).toEqual([]);
    writeTerminalOutput(a, '6n', capped);
    vi.advanceTimersByTime(0);
    expect(text(a)).toBe('before \x1b[6n');
    expect(a.writes.every((w) => w.at === 3)).toBe(true);
    expect(getQueuedCharCount(a)).toBe(0);
  });

  it('holds a capped pane\'s DEC 2026 frame and releases it on the tick', () => {
    const a = makeTerminal();
    vi.advanceTimersByTime(10);
    writeTerminalOutput(a, '\x1b[?2026hframe', capped);
    vi.advanceTimersByTime(TICK);
    // The frame is still open: held, as for any visible pane.
    expect(a.writes).toEqual([]);
    writeTerminalOutput(a, ' body\x1b[?2026l', capped);
    vi.advanceTimersByTime(0);
    expect(a.writes).toEqual([]);
    vi.advanceTimersByTime(TICK);
    expect(a.writes).toEqual([{ at: 100, data: '\x1b[?2026hframe body\x1b[?2026l' }]);
  });

  it('puts a flood back on the priority drain rather than piling it up', () => {
    const a = makeTerminal();
    const chunk = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 12; i++) writeTerminalOutput(a, chunk, capped);
    vi.advanceTimersByTime(TICK);
    // The tick took its budget; the rest is past the large-backlog mark.
    expect(isTerminalOutputCapped(a)).toBe(false);
    vi.advanceTimersByTime(40);
    expect(getQueuedCharCount(a)).toBe(0);
    expect(text(a).length).toBe(12 * chunk.length);
  });

  it('keeps a flood uncapped while output keeps arriving', () => {
    const a = makeTerminal();
    const chunk = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 12; i++) writeTerminalOutput(a, chunk, capped);
    vi.advanceTimersByTime(TICK);
    expect(isTerminalOutputCapped(a)).toBe(false);
    // More output from the same unfocused pane joins the uncapped backlog.
    writeTerminalOutput(a, chunk, capped);
    expect(isTerminalOutputCapped(a)).toBe(false);
    vi.advanceTimersByTime(4);
    writeTerminalOutput(a, 'tail', capped);
    vi.advanceTimersByTime(40);
    expect(getQueuedCharCount(a)).toBe(0);
    expect(text(a)).toBe(chunk.repeat(13) + 'tail');
  });

  it('does not cap a revealed pane\'s catch-up backlog', () => {
    const a = makeTerminal();
    writeTerminalOutput(a, 'hidden backlog ', { foreground: false, retainWhenHidden: true, capped: true });
    promoteTerminalToPriorityDrain(a);
    writeTerminalOutput(a, 'live', capped);
    expect(isTerminalOutputCapped(a)).toBe(false);
    vi.advanceTimersByTime(0);
    expect(text(a)).toBe('hidden backlog live');
    // Once drained, the unfocused pane is capped again.
    writeTerminalOutput(a, ' more', capped);
    expect(isTerminalOutputCapped(a)).toBe(true);
  });

  it('takes its rate from the test setter, and null restores the 15 Hz default', () => {
    const a = makeTerminal();
    __setUnfocusedRedrawCapHzForTests(10);
    vi.advanceTimersByTime(5);
    writeTerminalOutput(a, 'slow', capped);
    vi.advanceTimersByTime(TICK);
    expect(a.writes).toEqual([]);
    vi.advanceTimersByTime(TICK);
    expect(a.writes).toEqual([{ at: 100, data: 'slow' }]);

    __setUnfocusedRedrawCapHzForTests(null);
    vi.advanceTimersByTime(5);
    writeTerminalOutput(a, 'default', capped);
    // The default is 15 Hz: the hand-off lands on a clock-aligned 66.7 ms tick.
    vi.advanceTimersByTime(70);
    const last = a.writes.at(-1)!;
    expect(last.data).toBe('default');
    const phase = last.at % (1000 / 15);
    expect(Math.min(phase, 1000 / 15 - phase)).toBeLessThan(1);
    expect(() => __setUnfocusedRedrawCapHzForTests(0)).toThrow();
  });

  it('lets a reveal wait on the handed-over backlog, not on capped live output', () => {
    const a = makeTerminal();
    writeTerminalOutput(a, 'hidden backlog', { foreground: false, retainWhenHidden: true, capped: true });
    promoteTerminalToPriorityDrain(a);
    expect(revealBacklogChars(a)).toBe('hidden backlog'.length);
    vi.advanceTimersByTime(0);
    writeTerminalOutput(a, 'live', capped);
    expect(getQueuedCharCount(a)).toBe(4);
    expect(revealBacklogChars(a)).toBe(0);
  });

  it('keeps a held pre-reveal frame in the reveal\'s catch-up', () => {
    const a = makeTerminal();
    writeTerminalOutput(a, '\x1b[?2026h' + 'x'.repeat(300 * 1024), capped);
    // Revealed before the frame closes and with no further output.
    promoteTerminalToPriorityDrain(a);
    expect(isTerminalOutputCapped(a)).toBe(false);
    expect(revealBacklogChars(a)).toBeGreaterThan(300 * 1024);
  });

  it('hands a query held in a capped frame over when the frame closes', () => {
    const a = makeTerminal();
    vi.advanceTimersByTime(10);
    writeTerminalOutput(a, '\x1b[?2026h\x1b[6n', capped);
    vi.advanceTimersByTime(5);
    writeTerminalOutput(a, '\x1b[?2026l', capped);
    vi.advanceTimersByTime(0);
    expect(text(a)).toBe('\x1b[?2026h\x1b[6n\x1b[?2026l');
    expect(a.writes.every((w) => w.at === 15)).toBe(true);
  });

  it('hands a query held in a capped frame over when the safety timer releases it', () => {
    const a = makeTerminal();
    vi.advanceTimersByTime(10);
    writeTerminalOutput(a, '\x1b[?2026h\x1b[6n', capped);
    // SYNC_HOLD_SAFETY_MS (250) later, not on the next redraw tick after it.
    vi.advanceTimersByTime(255);
    expect(text(a)).toContain('\x1b[6n');
    // The next task after the release at 260, well before the tick at 300.
    expect(a.writes[0]?.at).toBeLessThanOrEqual(261);
  });

  it('keeps a query-free capped frame on the tick', () => {
    const a = makeTerminal();
    vi.advanceTimersByTime(10);
    writeTerminalOutput(a, '\x1b[?2026hframe', capped);
    vi.advanceTimersByTime(5);
    writeTerminalOutput(a, '\x1b[?2026l', capped);
    vi.advanceTimersByTime(0);
    expect(a.writes).toEqual([]);
  });
});
