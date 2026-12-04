// The shared render tick: visible panes streaming at once drain together on one
// tick, while one streaming pane, typing and hidden panes keep their timing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  discardTerminalOutput,
  flushTerminalOutput,
  noteTerminalInput,
  writeTerminalOutput,
  __resetTerminalOutputSchedulerForTests,
  type SchedulableTerminal,
} from '../terminalOutputScheduler';

const TICK = 33;

function makeTerminal(): SchedulableTerminal & { writes: Array<{ at: number; data: string }> } {
  const t = {
    writes: [] as Array<{ at: number; data: string }>,
    write(data: string) { t.writes.push({ at: performance.now(), data }); },
  };
  return t;
}

const text = (t: { writes: Array<{ data: string }> }) => t.writes.map((w) => w.data).join('');

describe('the shared render tick', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    __resetTerminalOutputSchedulerForTests();
  });
  afterEach(() => {
    __resetTerminalOutputSchedulerForTests();
    vi.useRealTimers();
  });

  it('leaves one streaming pane on the next task, as before', () => {
    const a = makeTerminal();
    vi.advanceTimersByTime(5);
    writeTerminalOutput(a, 'one', { foreground: true });
    vi.advanceTimersByTime(0);
    expect(a.writes).toEqual([{ at: 5, data: 'one' }]);
  });

  it('drains two streaming panes together on the next tick', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    vi.advanceTimersByTime(3);
    writeTerminalOutput(a, 'a1', { foreground: true });
    vi.advanceTimersByTime(0);
    // A is alone: written at once.
    expect(a.writes.map((w) => w.at)).toEqual([3]);
    vi.advanceTimersByTime(7);
    writeTerminalOutput(b, 'b1', { foreground: true });
    vi.advanceTimersByTime(5);
    writeTerminalOutput(a, 'a2', { foreground: true });
    vi.advanceTimersByTime(TICK);
    // With a peer streaming, both wait for the tick at 33 and land together.
    expect(b.writes).toEqual([{ at: TICK, data: 'b1' }]);
    expect(a.writes.slice(1)).toEqual([{ at: TICK, data: 'a2' }]);
  });

  it('drains a pane the user just typed into at once and alone, peers or not', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    writeTerminalOutput(b, 'b-stream', { foreground: true });
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(2);
    writeTerminalOutput(a, 'a-stream', { foreground: true });
    writeTerminalOutput(b, 'b-more', { foreground: true });
    vi.advanceTimersByTime(1);
    // A and B wait for the tick; the user types into A and its echo arrives.
    noteTerminalInput(a);
    writeTerminalOutput(a, 'x', { foreground: true });
    vi.advanceTimersByTime(0);
    expect(text(a)).toBe('a-streamx');
    expect(a.writes.every((w) => w.at === 3)).toBe(true);
    // B's output is not pulled into the echo's frame: it keeps the tick.
    expect(text(b)).toBe('b-stream');
    vi.advanceTimersByTime(TICK);
    expect(b.writes.at(-1)).toEqual({ at: TICK, data: 'b-more' });
  });

  it('never pushes an earlier drain back for a later tick (a hidden pane keeps its 50 ms)', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    const hidden = makeTerminal();
    writeTerminalOutput(a, 'a1', { foreground: true });
    vi.advanceTimersByTime(1);
    writeTerminalOutput(b, 'b1', { foreground: true });
    vi.advanceTimersByTime(34);
    // t=35: a hidden pane's chunk is due at 85.
    writeTerminalOutput(hidden, 'h', { foreground: false });
    vi.advanceTimersByTime(35);
    // t=70: A streams with B as its peer; its tick (99) is later than 85.
    writeTerminalOutput(a, 'a2', { foreground: true });
    vi.advanceTimersByTime(40);
    expect(hidden.writes).toEqual([{ at: 85, data: 'h' }]);
    expect(a.writes.at(-1)).toEqual({ at: 85, data: 'a2' });
  });

  it('puts a frame released at its safety deadline on the tick, not on everyone at once', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    writeTerminalOutput(b, 'b', { foreground: true });
    vi.advanceTimersByTime(1);
    // A opens a frame whose END never arrives; B keeps streaming.
    writeTerminalOutput(a, '\x1b[?2026hstuck', { foreground: true });
    for (let t = 1; t < 300; t += 30) {
      writeTerminalOutput(b, '.', { foreground: true });
      vi.advanceTimersByTime(30);
    }
    // Released at 251 (250 ms after it opened), drained on the next tick, 264.
    expect(a.writes[0].at).toBe(264);
    expect(text(a)).toBe('\x1b[?2026hstuck\x1b[?2026l');
  });

  it('does not count a pane being typed into as a streaming peer', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    noteTerminalInput(a);
    // A large echo or redraw goes through A's queue while the user types.
    writeTerminalOutput(a, 'y'.repeat(70 * 1024), { foreground: true });
    vi.advanceTimersByTime(1);
    writeTerminalOutput(b, 'b', { foreground: true });
    vi.advanceTimersByTime(0);
    // B is the only pane streaming: it drains on the next task.
    expect(b.writes).toEqual([{ at: 1, data: 'b' }]);
  });

  it('does not count a hidden pane as a streaming peer', () => {
    const a = makeTerminal();
    const hidden = makeTerminal();
    writeTerminalOutput(hidden, 'h', { foreground: false });
    vi.advanceTimersByTime(4);
    writeTerminalOutput(a, 'a', { foreground: true });
    vi.advanceTimersByTime(0);
    expect(a.writes).toEqual([{ at: 4, data: 'a' }]);
  });

  it('forgets a peer that stopped streaming', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    writeTerminalOutput(b, 'b', { foreground: true });
    vi.advanceTimersByTime(300);
    writeTerminalOutput(a, 'a', { foreground: true });
    vi.advanceTimersByTime(0);
    expect(a.writes).toEqual([{ at: 300, data: 'a' }]);
    discardTerminalOutput(b);
  });

  it('aligns DEC 2026 frame releases of streaming panes to the tick', () => {
    const a = makeTerminal();
    const b = makeTerminal();
    writeTerminalOutput(b, 'b', { foreground: true });
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(10);
    writeTerminalOutput(a, '\x1b[?2026hframe', { foreground: true });
    vi.advanceTimersByTime(2);
    writeTerminalOutput(a, ' end\x1b[?2026l', { foreground: true });
    expect(a.writes).toEqual([]);
    vi.advanceTimersByTime(TICK);
    expect(text(a)).toBe('\x1b[?2026hframe end\x1b[?2026l');
    expect(a.writes[0].at).toBe(TICK);
  });

  it('slows to the busy tick at four streaming panes and back at three, losing nothing', () => {
    const panes = [makeTerminal(), makeTerminal(), makeTerminal(), makeTerminal()];
    const sent = ['', '', '', ''];
    const write = (i: number, data: string) => {
      sent[i] += data;
      writeTerminalOutput(panes[i], data, { foreground: true });
    };
    const drainTimes = (i: number, from: number) => [...new Set(panes[i].writes.filter((w) => w.at >= from).map((w) => w.at))];
    // t=0..40: three panes stream, on the 33 ms tick.
    for (let i = 0; i < 3; i++) write(i, `a${i}|`);
    vi.advanceTimersByTime(40);
    for (let i = 0; i < 3; i++) write(i, `b${i}|`);
    vi.advanceTimersByTime(30);
    expect(drainTimes(0, 40)).toEqual([66]);
    // t=70: a fourth pane starts streaming; all four move to the 50 ms tick.
    write(3, 'c3|');
    for (let i = 0; i < 3; i++) write(i, `c${i}|`);
    vi.advanceTimersByTime(40);
    expect(drainTimes(3, 0)).toEqual([100]);
    expect(drainTimes(0, 70)).toEqual([100]);
    // The fourth pane stops; three keep streaming every 40 ms. It stops counting
    // 250 ms after its last output (t=320), and the tick goes back to 33 ms.
    for (let t = 110; t <= 390; t += 40) {
      for (let i = 0; i < 3; i++) write(i, `d${t}.${i}|`);
      vi.advanceTimersByTime(40);
    }
    expect(drainTimes(0, 110)).toEqual([150, 200, 250, 300, 350, 363, 396]);
    for (const p of panes) flushTerminalOutput(p);
    vi.runAllTimers();
    panes.forEach((p, i) => expect(text(p)).toBe(sent[i]));
  });

  it('delivers every byte in order, per pane, over random interleavings', () => {
    let seed = 0x7ac;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let trial = 0; trial < 30; trial++) {
      __resetTerminalOutputSchedulerForTests();
      const panes = Array.from({ length: 1 + (trial % 5) }, () => ({ t: makeTerminal(), sent: '' }));
      for (let step = 0; step < 400; step++) {
        const p = panes[Math.floor(rnd() * panes.length)];
        const r = rnd();
        if (r < 0.1) noteTerminalInput(p.t);
        if (r < 0.03) { flushTerminalOutput(p.t); continue; }
        const data = `${step}:${'x'.repeat(Math.floor(rnd() * 40))}${rnd() < 0.1 ? '\x1b[?2026h' : ''}${rnd() < 0.1 ? '\x1b[?2026l' : ''}|`;
        p.sent += data;
        writeTerminalOutput(p.t, data, { foreground: rnd() < 0.85 });
        vi.advanceTimersByTime(Math.floor(rnd() * 20));
      }
      for (const p of panes) flushTerminalOutput(p.t);
      vi.runAllTimers();
      for (const p of panes) {
        // Synthetic ENDs closing a held frame at its safety deadline are the only additions.
        expect(text(p.t).replaceAll('\x1b[?2026l', '')).toBe(p.sent.replaceAll('\x1b[?2026l', ''));
      }
    }
  });
});
