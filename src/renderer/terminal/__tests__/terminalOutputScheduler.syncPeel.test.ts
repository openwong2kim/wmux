import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Counts what the scheduler hands the escape scanner, without changing it.
const scanned = vi.hoisted(() => ({ chars: 0 }));
vi.mock('../../../shared/incompleteEscape', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../shared/incompleteEscape')>();
  return {
    ...actual,
    splitIncompleteEscape: (data: string) => {
      scanned.chars += data.length;
      return actual.splitIncompleteEscape(data);
    },
  };
});

import {
  writeTerminalOutput,
  getQueuedCharCount,
  __resetTerminalOutputSchedulerForTests,
  type SchedulableTerminal,
} from '../terminalOutputScheduler';

const BEGIN = '\x1b[?2026h';
const END = '\x1b[?2026l';
const OVER_CAP = 2 * 1024 * 1024 + 1;

function makeTerminal(): SchedulableTerminal & { writes: string[] } {
  const t = {
    writes: [] as string[],
    write(data: string) {
      t.writes.push(data);
    },
  };
  return t;
}

// A full-screen TUI that outruns the drain opens frame after frame on a queue
// already past the cap, so every chunk releases the held frame again. Each
// release used to rescan the whole backlog for an unfinished escape.
describe('terminalOutputScheduler — releasing an overflowing frame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetTerminalOutputSchedulerForTests();
    scanned.chars = 0;
  });

  afterEach(() => {
    __resetTerminalOutputSchedulerForTests();
    vi.useRealTimers();
  });

  it('scans only what arrived since the last release', () => {
    const t = makeTerminal();
    const body = 'x'.repeat(OVER_CAP);
    writeTerminalOutput(t, `${BEGIN}${body}`, { foreground: true });
    const frames = 20;
    const frame = `${BEGIN}${'y'.repeat(4096)}`;
    for (let i = 0; i < frames; i++) writeTerminalOutput(t, frame, { foreground: true });
    // Every frame was released on the full queue, without a drain between.
    expect(t.writes).toEqual([]);
    expect(getQueuedCharCount(t)).toBeGreaterThan(OVER_CAP + frames * frame.length);
    // Each byte is scanned once (plus the synthetic ENDs), not once per release.
    expect(scanned.chars).toBeLessThan(2 * (BEGIN.length + body.length + frames * frame.length));
  });

  it('keeps byte order and reunites an escape split across the last release', () => {
    const t = makeTerminal();
    const a = 'a'.repeat(OVER_CAP);
    writeTerminalOutput(t, `${BEGIN}${a}`, { foreground: true });
    writeTerminalOutput(t, `${BEGIN}b\x1b[`, { foreground: true });
    writeTerminalOutput(t, '12;6Hc', { foreground: true });
    vi.runAllTimers();
    expect(t.writes.join('')).toBe(`${BEGIN}${a}${END}${BEGIN}b${END}\x1b[12;6Hc`);
    expect(getQueuedCharCount(t)).toBe(0);
  });
});
