// A dialog read whole by giving its program a taller screen for a moment: when
// that is done at all, that the size goes back in every case, and that no byte
// of the moment is lost or seen too early.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { liveGeometry } from '../AwaitingScreenVerifier';
import { CALM_OUTPUT_MS, CALM_WAIT_MS, endsWithScreen, lookTall, TALL_ROWS, unfinishedSequence, withoutTallDrawing, type TallLook } from '../tallLook';

const frame = (text: string): string => `\x1b[?2026h\x1b[2J\x1b[H${text}\x1b[?2026l`;

/** A pane whose program draws its whole screen on every resize, `drawMs` later. */
function makePane(drawMs: number | null = 20) {
  const log: string[] = [];
  let feed: (data: string) => void = () => undefined;
  let exit: (e: { exitCode: number }) => void = () => undefined;
  const on = { resize: (_rows: number): void => undefined };
  const ptyProcess = {
    cols: 60,
    rows: 40,
    onData: (cb: (data: string) => void) => { feed = cb; return { dispose: () => undefined }; },
    onExit: (cb: (e: { exitCode: number }) => void) => { exit = cb; return { dispose: () => undefined }; },
    write: () => undefined,
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      log.push(`${cols}x${rows}`);
      on.resize(rows);
      if (drawMs !== null) setTimeout(() => { if (ptyProcess.rows === rows) feed(frame(`at ${rows}`)); }, drawMs);
    },
  };
  const bridge = new DaemonPTYBridge();
  const ringBuffer = new RingBuffer(1 << 20);
  bridge.setupDataForwarding(ptyProcess as unknown as IPty, ringBuffer, 'pty-a');
  // eslint-disable-next-line no-control-regex -- the drawing without its sequences
  bridge.on('data', (data: Buffer) => log.push(`viewer:${data.toString().replace(/\x1b\[[?0-9;]*[a-zA-Z]/g, '')}`));
  bridge.on('resize', () => log.push('told of a resize'));
  const pane = { meta: { cols: 60, rows: 40 }, ptyProcess, bridge, ringBuffer, tallLook: undefined as TallLook | undefined };
  const gone = { is: false };
  const look = (allowed = (): boolean => true, inFront = async (): Promise<boolean> => true) => lookTall({ pane: () => (gone.is ? undefined : pane), allowed, inFront });
  /** What resizeSession does. */
  const owner = (rows: number): void => {
    ptyProcess.resize(60, rows);
    pane.tallLook?.takeSize();
    pane.meta.rows = rows;
  };
  return { pane, bridge, ringBuffer, ptyProcess, log, look, owner, gone, on, feed: (d: string) => feed(d), exit: () => exit({ exitCode: 0 }) };
}
type P = ReturnType<typeof makePane>;

let p: P;
const settle = async <T>(run: Promise<T>): Promise<T> => {
  await vi.advanceTimersByTimeAsync(5_000);
  return run;
};
beforeEach(() => {
  vi.useFakeTimers();
  p = makePane();
  vi.advanceTimersByTime(10_000);
});
afterEach(() => {
  p.bridge.cleanup();
  vi.useRealTimers();
});

describe('a look at the tall screen', () => {
  it('gives what was drawn there, and the pane its size, with nobody told and nothing of it drawn or stored', async () => {
    expect(await settle(p.look())).toEqual({ cols: 60, output: frame(`at ${TALL_ROWS}`) });
    expect(p.log).toEqual([`60x${TALL_ROWS}`, '60x40', 'viewer:at 40']);
    expect(p.ringBuffer.readAll().toString()).toBe(frame('at 40'));
    expect(p.pane.meta).toEqual({ cols: 60, rows: 40 });
    expect(p.pane.tallLook).toBeUndefined();
  });

  it('is over in a fraction of a second', async () => {
    let over = false;
    void p.look().then(() => { over = true; });
    await vi.advanceTimersByTimeAsync(200);
    expect(over).toBe(true);
  });

  it('is not seen by a reader of the pane while it runs', async () => {
    const run = p.look();
    await vi.advanceTimersByTimeAsync(30);
    expect(p.ptyProcess.rows).toBe(TALL_ROWS);
    expect(p.ringBuffer.size).toBe(0);
    expect(liveGeometry(p.pane)).toEqual({ cols: 60, rows: 40 });
    await settle(run);
  });

  it('hands on what the program says in between, also in two chunks', async () => {
    p.on.resize = (rows) => { if (rows === TALL_ROWS) { p.feed('drawn \x1b]0;caf'); p.feed('é ✓\x07\x07'); } };
    await settle(p.look());
    expect(p.ringBuffer.readAll().toString()).toBe(`\x1b]0;café ✓\x07\x07${frame('at 40')}`);
  });
});

describe('nothing is resized', () => {
  const untouched = async (run: Promise<unknown>) => {
    expect(await settle(run)).toBe('busy');
    expect(p.log.filter((l) => l.includes('x'))).toEqual([]);
  };

  it('while somebody types', async () => {
    p.bridge.noteInput('a');
    await untouched(p.look());
  });

  it('while output is running', async () => {
    p.feed('.');
    const running = setInterval(() => p.feed('.'), CALM_OUTPUT_MS / 2);
    await untouched(p.look());
    clearInterval(running);
  });

  it('in a pane that is not Claude Code\'s, is gone, muted, or at a size of its own', async () => {
    await untouched(p.look(() => false));
    p.bridge.setMuted(true);
    await untouched(p.look());
    p.bridge.setMuted(false);
    p.ptyProcess.rows = 39;
    await untouched(p.look());
    p.ptyProcess.rows = 40;
    p.gone.is = true;
    await untouched(p.look());
  });

  it('when it is not in front, or something begins while that is asked', async () => {
    let front = 0;
    await untouched(p.look(undefined, async () => { front++; return false; }));
    // It starts a program on macOS.
    expect(front).toBe(1);
    for (const begins of [() => { p.bridge.noteInput('a'); }, () => { p.feed('.'); }]) {
      vi.advanceTimersByTime(10_000);
      let asked = 0;
      // Asked last, and everything else once more after it.
      await untouched(p.look(undefined, async () => { asked++; begins(); return true; }));
      expect(asked).toBeGreaterThan(0);
    }
    let may = true;
    await untouched(p.look(() => may, async () => { may = false; return true; }));
  });

  it('by a second look while one runs', async () => {
    const first = p.look();
    const second = lookTall({ pane: () => p.pane, allowed: () => p.log.length < 2, inFront: async () => true, delay: (ms) => new Promise((r) => { setTimeout(r, ms); }) });
    expect(await settle(second)).toBe('busy');
    expect(await first).not.toBeNull();
    expect(p.log.filter((l) => l.startsWith('60x'))).toEqual([`60x${TALL_ROWS}`, '60x40']);
  });

  it('but it waits a moment for the pane to come to rest', async () => {
    p.feed('the last of it');
    const run = p.look();
    await vi.advanceTimersByTimeAsync(CALM_OUTPUT_MS - 100);
    expect(p.log.filter((l) => l.startsWith('60x'))).toEqual([]);
    await vi.advanceTimersByTimeAsync(CALM_WAIT_MS);
    expect(await run).toMatchObject({ cols: 60 });
  });
});

describe('the size goes back', () => {
  const sizes = (): string[] => p.log.filter((l) => l.startsWith('60x'));

  it('at once when a key is typed, and the drawing is not used', async () => {
    p = makePane(300);
    vi.advanceTimersByTime(10_000);
    const run = p.look();
    await vi.advanceTimersByTimeAsync(20);
    p.bridge.noteInput('2');
    await vi.advanceTimersByTimeAsync(20);
    expect(sizes()).toEqual([`60x${TALL_ROWS}`, '60x40']);
    expect(await settle(run)).toBeNull();
  });

  it('when the program draws nothing, or never stops', async () => {
    p = makePane(null);
    vi.advanceTimersByTime(10_000);
    expect(await settle(p.look())).toBeNull();
    expect(sizes()).toEqual([`60x${TALL_ROWS}`, '60x40']);
    const running = setInterval(() => { if (p.pane.tallLook) p.feed('.'); }, 20);
    expect(await settle(p.look())).toBeNull();
    clearInterval(running);
    expect(sizes()).toEqual([`60x${TALL_ROWS}`, '60x40', `60x${TALL_ROWS}`, '60x40']);
    expect(p.pane.tallLook).toBeUndefined();
    // Nothing is held back any more.
    p.feed('live');
    expect(p.log.at(-1)).toBe('viewer:live');
  });

  it('and a slow program is waited for, so that nobody is shown the tall screen', async () => {
    p = makePane(null);
    vi.advanceTimersByTime(10_000);
    p.on.resize = (rows) => {
      // Both drawings come only after the size went back, the tall one in two parts.
      if (rows !== TALL_ROWS) return;
      setTimeout(() => p.feed('\x1b[2J\x1b[Htall, the fir'), 450);
      setTimeout(() => p.feed('st part and the second\x1b[1000;1H'), 480);
      setTimeout(() => p.feed(`\x1b[2J\x1b[Hat 40`), 900);
    };
    expect(await settle(p.look())).toBeNull();
    expect(p.ringBuffer.readAll().toString()).not.toContain('tall');
    expect(p.log.at(-1)).toBe('viewer:at 40');
  });

  it('and a sequence not finished when it is over goes out whole with its end', async () => {
    p = makePane(null);
    vi.advanceTimersByTime(10_000);
    p.on.resize = (rows) => { if (rows === TALL_ROWS) setTimeout(() => p.feed('\x1b[2J\x1b[Htall\x1b[1000;1H\x07\x1b[38;5'), 10); };
    await settle(p.look());
    expect(p.ringBuffer.readAll().toString()).toBe('\x07');
    p.feed(';246mlive');
    p.feed(' on');
    expect(p.ringBuffer.readAll().toString()).toBe('\x07\x1b[38;5;246mlive on');
  });

  it('but not over the size the pane got meanwhile', async () => {
    const run = p.look();
    await vi.advanceTimersByTimeAsync(10);
    p.owner(25);
    expect(await settle(run)).toBeNull();
    expect(sizes()).toEqual([`60x${TALL_ROWS}`, '60x25']);
    expect(p.ptyProcess.rows).toBe(25);
    // And while it goes back.
    await vi.advanceTimersByTimeAsync(5_000);
    p.on.resize = (rows) => { if (rows === 25) { p.on.resize = () => undefined; setTimeout(() => p.owner(30), 5); } };
    expect(await settle(p.look())).toBeNull();
    expect(p.ptyProcess.rows).toBe(30);
  });

  it('when a step of it fails', async () => {
    p.on.resize = (rows) => { if (rows === TALL_ROWS) throw new Error('refused'); };
    expect(await settle(p.look())).toBeNull();
    expect(p.ptyProcess.rows).toBe(40);
    p.feed('live');
    expect(p.log.at(-1)).toBe('viewer:live');
  });

  it('at the owner\'s size, whose drawing is shown however soon it comes', async () => {
    p = makePane(null);
    vi.advanceTimersByTime(10_000);
    const run = p.look();
    await vi.advanceTimersByTimeAsync(30);
    p.feed(`\x1b[2J\x1b[Hmore of the tall\x1b[1000;1H`);
    p.owner(25);
    // Before the look sees it.
    p.feed('\x1b[2J\x1b[Hat 25\x1b[25;1H');
    expect(await settle(run)).toBeNull();
    expect(p.log.filter((l) => l.startsWith('viewer'))).toEqual(['viewer:at 25']);
  });

  it('and a program that ends meanwhile leaves its last words, and none of the tall drawing', async () => {
    const run = p.look();
    await vi.advanceTimersByTimeAsync(10);
    p.feed('\x1b[2J\x1b[Hhalf of the tall one');
    p.feed('\x1b[?1049lbye');
    p.exit();
    expect(p.log.at(-1)).toBe('viewer:bye');
    expect(p.ringBuffer.readAll().toString()).toBe('\x1b[?1049lbye');
    p.gone.is = true;
    expect(await settle(run)).toBeNull();
  });
});

it('a frame that pauses is waited for to its end', async () => {
  p = makePane(null);
  vi.advanceTimersByTime(10_000);
  p.on.resize = () => { setTimeout(() => p.feed('\x1b[?2026h\x1b[2Jthe first part'), 10); setTimeout(() => p.feed(' and the rest\x1b[?2026l'), 150); };
  expect((await settle(p.look()) as { output: string }).output).toContain('the first part and the rest');
});

it('a drawing without a clear says nothing about the cells it leaves out', async () => {
  p = makePane(null);
  vi.advanceTimersByTime(10_000);
  p.on.resize = () => { setTimeout(() => p.feed('only a part'), 10); };
  expect(await settle(p.look())).toBeNull();
});

describe('withoutTallDrawing', () => {
  const bare = (text: string): string => `\x1b[2J\x1b[H${text}`;

  it.each([['in frames', frame], ['without', bare]])('leaves out every drawing before the last clear, and nothing else (%s)', (_label, draw) => {
    const without = (tall: string, small: string) => withoutTallDrawing(tall + small, tall.length, 40);
    const modes = '\x1b[?1000h\x1b[?1006h';
    expect(without(`${modes}${draw('\x1b[1000;1H\x1b[38;5;246mtall │ é\r\n\x1b[2K')}`, `${modes}${draw('\x1b[1;1Hsmall\x1b[39m')}`))
      .toBe(`${modes}${modes}${frame('\x1b[1;1Hsmall\x1b[39m')}`);
    const said = ['\x1b]0;title\x07', '\x07', '\x1b]9;done\x1b\\', '\x1b]52;c;YQ==\x07', '\x1b]133;C\x07', '\x1b[16t', '\x1b[c', '\x1b[?25l', '\x1b[?2004l', '\x1b[>1u', '\x1b[2;30r', '\x1b7', '\x1bPq data\x1b\\', '\x1b_x\x1b\\', '\x0e'];
    for (const s of said) {
      expect(without(`a${s}b${draw(`c${s}d`)}`, `${draw('e')}after${s}`), JSON.stringify(s)).toBe(`${s}${s}${frame(`eafter${s}`)}`);
      // The screen of the pane's size has not come yet.
      expect(without(`${draw(`tall${s}`)}`, `later${s}`), JSON.stringify(s)).toBe(`${s}later${s}`);
    }
    expect(withoutTallDrawing('as it came', 0, 40)).toBe('as it came');
    // Still on the tall screen when the program left it.
    expect(withoutTallDrawing('\x1b[2Jtall\x07\x1b[?1049l\x1b[mbye', Infinity, 40)).toBe('\x07\x1b[?1049l\x1b[mbye');
    // The size went back in the middle of a sequence, and of a run of text.
    expect(withoutTallDrawing('tall\x1b[38;5;246mlater', 8, 40)).toBe('later');
    // A tall drawing that came too late, and nothing after it.
    expect(withoutTallDrawing('\x1b[?1000h\x1b[2Jtall\x1b[1000;1H\x07', 0, 40)).toBe('\x1b[?1000h\x07');
    expect(withoutTallDrawing('tall, still tall\x1b[mlater', 6, 40)).toBe('\x1b[mlater');
  });
});

it('unfinishedSequence is the start of one at the very end, and nothing else', () => {
  for (const start of ['\x1b', '\x1b[', '\x1b[38;5', '\x1b[?10', '\x1b]0;a title', '\x1b]0;a title\x1b', '\x1bPq data', '\x1b(']) expect(unfinishedSequence(`text${start}`), JSON.stringify(start)).toBe(start);
  for (const whole of ['', 'text', '\x1b[m', '\x1b[38;5;1mx', '\x1b]0;t\x07', '\x1b]0;t\x1b\\', '\x1b7', '\x1b(B']) expect(unfinishedSequence(whole), JSON.stringify(whole)).toBe('');
});

describe('endsWithScreen', () => {
  const tall = ['', '────', ' Bash command', ' │ one', ' │ two', '', ' 1. Yes', '', ' esc to cancel', '', ''];
  it('knows the end of the tall screen, with the count of hidden rows in a blank one', () => {
    expect(endsWithScreen(tall, [' │ two', '', ' 1. Yes', ' ↑ 165 more lines ', ' esc to cancel'])).toBe(true);
    expect(endsWithScreen(tall, tall)).toBe(true);
  });
  it('and no other', () => {
    for (const other of [[' │ 2', '', ' 1. Yes', '', ' esc to cancel'], [' │ two', ' 1. Yes', '', ' esc to cancel'], [' │ two', '', ' 1. Yes'], [], ['', ''], ['x', ...tall]]) {
      expect(endsWithScreen(tall, other), other.join('|')).toBe(false);
    }
  });
});
