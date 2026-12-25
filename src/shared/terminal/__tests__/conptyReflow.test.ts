/**
 * A ConPTY pane that changes its width (conptyReflow.ts), measured against a
 * port of ConPTY's own rewrap: Windows Terminal release-1.25,
 * src/buffer/out/textBuffer.cpp `TextBuffer::Reflow`.
 */
import { describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/headless';
import { Terminal as WindowTerminal } from '@xterm/xterm';
import { applyUnicodeWidthModel } from '../../terminalUnicode';
import { applyConptyMode } from '../conptyReflow';

type Row = { cells: string[]; wrapped: boolean; gap?: boolean };
interface Screen { rows: Row[]; x: number; y: number }

function terminal(cols: number, rows: number, conpty = true): Terminal {
  const t = new Terminal({ cols, rows, scrollback: 500, allowProposedApi: true });
  applyUnicodeWidthModel(t);
  if (conpty) applyConptyMode(t, { backend: 'conpty', buildNumber: 22621 });
  return t;
}
const write = (t: Terminal, data: string): Promise<void> => new Promise((done) => t.write(data, done));

/** The visible rows as cells; '' is the second half of a fullwidth glyph. `wrapped`: goes on in the next row. */
function screen(t: Terminal): Screen {
  const b = t.buffer.active;
  const rows: Row[] = [];
  for (let y = 0; y < t.rows; y++) {
    const line = b.getLine(b.baseY + y);
    const cells: string[] = [];
    for (let x = 0; x < t.cols; x++) {
      const cell = line?.getCell(x);
      cells.push(cell?.getWidth() === 0 ? '' : cell?.getChars() || ' ');
    }
    const next = b.getLine(b.baseY + y + 1);
    const wrapped = next?.isWrapped === true && y + 1 < t.rows;
    // A fullwidth glyph that did not fit leaves the last cell out of the row.
    rows.push({ cells, wrapped, gap: wrapped && line?.getCell(t.cols - 1)?.getChars() === '' && line.getCell(t.cols - 1)?.getWidth() === 1 && next?.getCell(0)?.getWidth() === 2 });
  }
  return { rows, x: b.cursorX, y: b.cursorY };
}
const text = (s: Screen): string[] => s.rows.map((r) => r.cells.join('').trimEnd());

/** `TextBuffer::Reflow`, for a buffer as high as the screen. */
function reflow(old: Screen, cols: number): Screen {
  const height = old.rows.length;
  const blank = (cells: string[]): number => { let n = cells.length; while (n > 0 && cells[n - 1] === ' ') n--; return n; };
  let last = height - 1;
  while (last > old.y && blank(old.rows[last].cells) === 0) last--;
  const out: Row[] = [{ cells: [], wrapped: false }];
  let cursor = { x: 0, y: 0 };
  let limit = Infinity;
  const newline = (wrapped: boolean): void => { out[out.length - 1].wrapped = wrapped; out.push({ cells: [], wrapped: false }); };
  copy: for (let y = 0; y <= last; y++) {
    const row = old.rows[y];
    let end = row.wrapped ? row.cells.length - (row.gap ? 1 : 0) : blank(row.cells);
    if (y === old.y) end = Math.max(end, Math.min(old.x, row.cells.length - 1) + 1);
    for (let x = 0; x < end; x++) {
      const width = row.cells[x + 1] === '' ? 2 : 1;
      if (out[out.length - 1].cells.length + width > cols) newline(true);
      if (out.length > limit) break copy;
      const to = out[out.length - 1];
      if (y === old.y && x === old.x) { cursor = { x: to.cells.length, y: out.length - 1 }; limit = out.length - 1 + height; }
      to.cells.push(row.cells[x]);
      if (width === 2) { to.cells.push(''); x++; }
    }
    if (!row.wrapped) newline(false);
  }
  if (out[out.length - 1].cells.length === 0) out.pop();
  const gone = Math.max(0, Math.min(out.length, limit) - height);
  const rows = out.slice(gone, gone + height);
  while (rows.length < height) rows.push({ cells: [], wrapped: false });
  return { rows, x: cursor.x, y: cursor.y - gone };
}

function random(seed: number): (n: number) => number {
  let s = seed;
  return (n) => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return (s >> 8) % n; };
}

const PROMPT = 'PS C:\\Users\\someone\\a-long-folder-name> ';

describe('a ConPTY pane that changes its width', () => {
  it('ends with ConPTY\'s rows and cursor, for random screens, widths and cursor places', async () => {
    let compared = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const pick = random(seed * 7919);
      const rows = 4 + pick(10);
      const t = terminal(12 + pick(50), rows);
      const word = (): string => ['ab ', 'longer-word ', '\ud55c\uae00 ', 'x', '\ub2e4\ub978\ud3f4\ub354', '   ', '\x1b[31mred\x1b[0m '][pick(7)];
      for (let step = 0; step < 5; step++) {
        let out = '';
        for (let i = pick(rows + 4); i > 0; i--) { for (let w = pick(14); w > 0; w--) out += word(); out += '\r\n'; }
        for (let w = pick(12); w > 0; w--) out += word();
        if (pick(4) === 0) out += `\x1b[${1 + pick(rows)};${1 + pick(t.cols)}H`;
        await write(t, out);
        const before = screen(t);
        // A pending wrap is not compared: ConPTY's cursor is on the last cell then.
        const topFromHistory = t.buffer.active.getLine(t.buffer.active.baseY)?.isWrapped === true;
        const pending = before.x === t.cols;
        // Nor a cursor put on the second half of a glyph, or into the gap before one.
        const onHalf = before.rows[before.y].cells[before.x] === '' || (before.rows[before.y].gap && before.x === t.cols - 1);
        const cols = 12 + pick(50);
        const want = reflow(before, cols);
        t.resize(cols, rows);
        if (cols === before.rows[0].cells.length || pending || onHalf) continue;
        compared++;
        const got = screen(t);
        if (topFromHistory) {
          // Here that line stays whole, for ConPTY it begins on the top row:
          // everything below it still has to be on the same rows. (With the
          // cursor inside that line, only the cursor's row is ConPTY's.)
          if (before.rows.findIndex((r) => !r.wrapped) >= before.y) { expect(got.y).toBe(want.y); continue; }
          const from = want.rows.findIndex((r) => !r.wrapped) + 1;
          expect({ rows: text(got).slice(from), y: got.y }, `seed ${seed}, step ${step}, below a line from the history`)
            .toEqual({ rows: text(want).slice(from), y: want.y });
          continue;
        }
        expect({ rows: text(got), x: got.x, y: got.y }, `seed ${seed}, step ${step}, ${before.rows[0].cells.length} to ${cols}`)
          .toEqual({ rows: text(want), x: want.x, y: want.y });
      }
      t.dispose();
    }
    expect(compared).toBeGreaterThan(700);
  }, 60_000);

  it('puts the cursor of an exactly full prompt on a row that continues it, and back', async () => {
    const t = terminal(80, 6);
    await write(t, PROMPT); // 40 cells
    t.resize(20, 6);
    expect([t.buffer.active.cursorX, t.buffer.active.cursorY]).toEqual([0, 2]);
    expect(t.buffer.active.getLine(2)?.isWrapped).toBe(true);
    await write(t, 'dir');
    t.resize(80, 6);
    expect(text(screen(t))[0]).toBe(`${PROMPT}dir`);
    expect([t.buffer.active.cursorX, t.buffer.active.cursorY]).toEqual([43, 0]);
  });

  it('keeps a waiting wrap, the saved cursor\'s row and a history position', async () => {
    const t = terminal(20, 5);
    await write(t, 'p'.repeat(20));
    t.resize(10, 5);
    expect([t.buffer.active.cursorX, t.buffer.active.cursorY]).toEqual([10, 1]);
    await write(t, 'q');
    expect(text(screen(t)).slice(0, 3)).toEqual(['p'.repeat(10), 'p'.repeat(10), 'q']);

    const s = terminal(40, 5);
    await write(s, `${'line that is rather long for a row\r\n'.repeat(12)}\x1b[2;3H\x1b7\x1b[5;1H`);
    s.scrollLines(-4);
    const shown = s.buffer.active.viewportY;
    s.resize(60, 5);
    expect(s.buffer.active.viewportY).toBe(shown);
    await write(s, '\x1b8');
    expect([s.buffer.active.cursorX, s.buffer.active.cursorY]).toEqual([2, 1]);
  });

  /**
   * PSReadLine after a resize: it asks for the cursor, then draws its input
   * where the prompt ended before the resize, modulo the new width.
   */
  async function psReadLineTypes(t: Terminal, promptEnd: number, input: string): Promise<void> {
    let answer = '';
    const listener = t.onData((data) => { answer = data; });
    await write(t, '\x1b[6n');
    listener.dispose();
    const row = Number(/\[(\d+);\d+R$/.exec(answer)?.[1]);
    await write(t, `\x1b[${row};${(promptEnd % t.cols) + 1}H${input}`);
  }
  /** The screen's rows from the prompt on, joined as a person reads them. */
  const read = (t: Terminal): string => text(screen(t)).filter(Boolean).map((r) => r.padEnd(r.endsWith('>') ? r.length + 1 : 0)).join('').replace(/ +/g, ' ');

  it.each([[60, [23]], [60, [50, 41, 30, 23]], [23, [60]], [23, [30, 45, 60]], [23, [17]], [20, [60]], [23, [60, 23]], [30, [11]]])(
    'keeps what PowerShell types behind the prompt: %i columns, then %j', async (from, widths) => {
      for (const above of ['', 'some output\r\n'.repeat(12)]) {
        const t = terminal(from, 8);
        await write(t, above + PROMPT);
        const promptEnd = t.buffer.active.cursorX;
        for (const cols of widths) t.resize(cols, 8);
        await psReadLineTypes(t, promptEnd, 'dir');
        expect(read(t).endsWith(`${PROMPT}dir`), read(t)).toBe(true);
      }
    });

  it('loses no text and keeps the cursor on its character when it is asked, for random screens', async () => {
    let moved = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const pick = random(seed * 104729);
      const rows = 4 + pick(8);
      const t = terminal(12 + pick(40), rows);
      const word = (): string => ['ab ', 'longer-word ', '\ud55c\uae00 ', 'x', '\ub2e4\ub978\ud3f4\ub354'][pick(5)];
      let out = 'above\r\n'.repeat(pick(12));
      for (let w = 3 + pick(20); w > 0; w--) out += word();
      await write(t, out);
      if (pick(3) === 0) await write(t, `\x1b[${1 + pick(9)}D`);
      for (let i = 1 + pick(3); i > 0; i--) t.resize(12 + pick(40), rows);
      const all = (): string => { const b = t.buffer.active; let s = ''; for (let y = 0; y < b.length; y++) s += b.getLine(y)?.translateToString(true) ?? ''; return s.replace(/ /g, ''); };
      const under = (): string | undefined => t.buffer.active.getLine(t.buffer.active.baseY + t.buffer.active.cursorY)?.getCell(t.buffer.active.cursorX)?.getChars().trim() || undefined;
      const before = { all: all(), under: under(), at: [t.buffer.active.cursorX, t.buffer.active.cursorY] };
      await write(t, '\x1b[6n');
      expect({ all: all(), under: under() }, `seed ${seed}`).toEqual({ all: before.all, under: before.under });
      expect(t.buffer.active.length - t.buffer.active.baseY, `seed ${seed}`).toBe(rows);
      if (JSON.stringify(before.at) !== JSON.stringify([t.buffer.active.cursorX, t.buffer.active.cursorY])) moved++;
    }
    expect(moved).toBeGreaterThan(40);
  });

  it('a half-typed input keeps its place, on the prompt\'s row and wrapped below it', async () => {
    // The input is drawn from the place the prompt ended, which is the first one the cursor is put.
    const t = terminal(60, 8);
    await write(t, PROMPT);
    await write(t, '\x1b[1;41Hecho a rather long line of input');
    t.resize(50, 8);
    const whole = text(screen(t));
    await write(t, '\x1b[6n');
    expect(text(screen(t))).toEqual(whole); // the prompt fits its row: nothing to do

    const w = terminal(30, 8);
    await write(w, PROMPT);
    await write(w, '\x1b[2;11Hecho a rather long line of input');
    w.resize(60, 8);
    await write(w, '\x1b[6n');
    expect(text(screen(w)).slice(0, 2)).toEqual([PROMPT.slice(0, 30), `${PROMPT.slice(30)}echo a rather long line of input`]);
  });

  it('an input that filled its row and went on in the next one still belongs to the prompt above', async () => {
    const t = terminal(50, 8);
    await write(t, PROMPT); // 40 cells
    await write(t, '\x1b[1;41Hecho 67890\x1b[2;1H'); // PSReadLine parks the cursor on the next row
    await write(t, '\x1b[1;41Hecho 67890 and more\x1b[2;10H');
    t.resize(30, 8);
    const whole = text(screen(t));
    await write(t, '\x1b[6n');
    expect(text(screen(t))).toEqual(whole);
  });

  it('a cursor that was put in front of the input stays there', async () => {
    const t = terminal(21, 8);
    await write(t, `${PROMPT}\x1b[2;1H`);
    t.resize(60, 8);
    const before = screen(t);
    await write(t, '\x1b[6n');
    expect(screen(t)).toEqual(before);
  });

  it('forgets a prompt that was erased with the screen', async () => {
    const t = terminal(30, 8);
    await write(t, 'C:\\a> \x1b[1;7Hcls\x1b[2J\x1b[H');
    await write(t, `\r${PROMPT}`);
    await write(t, '\x1b[2;11Hdir');
    t.resize(60, 8);
    await psReadLineTypes(t, 10, 'dir x');
    expect(read(t)).toBe(`${PROMPT}dir x`);
  });

  it('has every row painted after the prompt\'s row was moved', async () => {
    const t = terminal(21, 8);
    await write(t, `${'some output\r\n'.repeat(12)}${PROMPT}`);
    t.resize(17, 8);
    const painted: number[][] = [];
    const scrolled: number[] = [];
    Object.assign(t, { refresh: (from: number, to: number) => painted.push([from, to]) });
    t.onScroll((y) => scrolled.push(y));
    await write(t, '\x1b[6n');
    expect(painted).toEqual([[0, 7]]);
    expect(scrolled).toEqual([t.buffer.active.baseY]);
    await write(t, '\x1b[6n'); // nothing left to move
    expect(painted).toHaveLength(1);
  });

  it('counts a non-breaking space as text', async () => {
    const t = terminal(30, 6);
    await write(t, `${'b'.repeat(28)}\u00a0\r\nx`);
    t.resize(14, 6);
    expect(t.buffer.active.getLine(2)?.translateToString(true)).toBe('\u00a0');
    expect(t.buffer.active.cursorY).toBe(3);
  });

  it('does not search a very long line for a prompt', async () => {
    const t = terminal(80, 24);
    await write(t, 'x'.repeat(80 * 400));
    const started = performance.now();
    await write(t, '\x1b[24;3H\x1b[24;5H'.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('also when the height changes with the width, or in between', async () => {
    const t = terminal(23, 8);
    await write(t, 'some output\r\n'.repeat(12) + PROMPT);
    const promptEnd = t.buffer.active.cursorX;
    for (const [cols, rows] of [[30, 6], [30, 9], [45, 5], [60, 8]]) t.resize(cols, rows);
    await psReadLineTypes(t, promptEnd, 'dir');
    expect(read(t).endsWith(`${PROMPT}dir`), read(t)).toBe(true);
  });

  it('does not touch the rows for a cursor question after new output, or in a line that fits', async () => {
    const t = terminal(23, 8);
    await write(t, PROMPT);
    t.resize(60, 8);
    await write(t, 'x');
    const before = screen(t);
    await write(t, '\x1b[6n');
    expect(screen(t)).toEqual(before);
  });

  it.each([['before', 1], ['after', 2]])('a throw inside the rule, %s xterm\'s own resize, still leaves a pane of the new width', async (when, nth) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const t = terminal(60, 6);
      await write(t, `${'output\r\n'.repeat(12)}${PROMPT}`);
      const buffer = (t as unknown as { _core: { buffers: { normal: { _cols: number; lines: { get(i: number): unknown } } } } })._core.buffers.normal;
      const get = buffer.lines.get;
      let thrown = 0;
      Object.defineProperty(buffer.lines, 'get', { configurable: true, writable: true, value(this: unknown, i: number) {
        // The rule's first look at the lines, or its first one at the new width.
        if (!thrown && (nth === 1 || buffer._cols === 23)) { thrown++; throw new Error('inside the rule'); }
        return get.call(buffer.lines, i);
      } });
      t.resize(23, 6);
      expect(thrown, when).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      const b = t.buffer.active;
      expect([t.cols, t.rows, b.length - b.baseY]).toEqual([23, 6, 6]);
      expect(b.getLine(b.baseY)?.length).toBe(23);
      expect(b.cursorX).toBeLessThanOrEqual(23);
      expect(b.cursorY).toBeLessThan(6);
      await write(t, 'typed\r\nout');
      t.resize(50, 9); // and the rule works again
      expect(text(screen(t)).join('')).toContain('out');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it('leaves the alternate screen and every other terminal alone', async () => {
    const screens = async (t: Terminal): Promise<unknown> => {
      await write(t, `${'out '.repeat(30)}\r\n${PROMPT}`);
      for (const cols of [20, 33, 60]) t.resize(cols, 6);
      return screen(t);
    };
    const plain = terminal(50, 6, false);
    // applyConptyMode has run in this process, on this class.
    expect(installedOn(plain)).toBe(true);
    const before = await screens(plain);
    // Stock: the cursor's line is cut, not rewrapped, and history comes back.
    expect(JSON.stringify(before)).not.toContain('a-long-folder-name');
    const alt = terminal(50, 6);
    await write(alt, `\x1b[?1049h${PROMPT}`);
    alt.resize(20, 6);
    expect(text(screen(alt))[0]).toBe(PROMPT.slice(0, 20).trimEnd());
    expect(alt.buffer.active.cursorX).toBe(19);
  });
});

/** The rule's own `resize`, not xterm's, on the class behind `t`. */
function installedOn(t: object): boolean {
  const buffer = (t as { _core: { buffers: { normal: object } } })._core.buffers.normal;
  return String((Object.getPrototypeOf(buffer) as { resize: unknown }).resize).includes('resizeLikeConpty');
}

/**
 * What the rule reads and sets inside xterm. Red after an xterm update: compare
 * its Buffer.ts and BufferReflow.ts with conptyReflow.ts before anything else.
 */
describe.each([
  ['@xterm/headless (daemon)', Terminal],
  ['@xterm/xterm (window, web page)', WindowTerminal as unknown as typeof Terminal],
])('%s has what the rule needs', (_name, Class) => {
  const build = (): Terminal => new Class({ cols: 60, rows: 6, allowProposedApi: true });
  type Inner = Record<string, unknown> & { lines: Record<string, unknown> & { get(i: number): Record<string, unknown> }; getNullCell(): Record<string, unknown> };
  const inner = (t: Terminal): Inner => (t as unknown as { _core: { buffers: { normal: Inner } } })._core.buffers.normal;

  it('the members', () => {
    const t0 = build();
    const b = inner(t0);
    for (const key of ['x', 'y', 'ybase', 'ydisp', 'savedY', '_cols', '_rows']) expect(typeof b[key], key).toBe('number');
    for (const key of ['resize', 'getNullCell', 'getBlankLine']) expect(typeof b[key], key).toBe('function');
    expect(b._hasScrollback).toBe(true);
    expect((b._optionsService as { rawOptions: object }).rawOptions).toHaveProperty('reflowCursorLine');
    for (const key of ['get', 'push', 'pop', 'splice']) expect(typeof b.lines[key], key).toBe('function');
    for (const key of ['length', 'maxLength']) expect(typeof b.lines[key], key).toBe('number');
    const line = b.lines.get(0);
    for (const key of ['getWidth', 'getString', 'hasContent', 'getTrimmedLength', 'loadCell', 'setCell']) expect(typeof line[key], key).toBe('function');
    expect(line.isWrapped).toBe(false);
    const cell = b.getNullCell();
    expect([cell.content, cell.fg, cell.bg]).toEqual([1 << 22, 0, 0]);
    const core = (t0 as unknown as { _core: { _bufferService: { _onScroll: { fire: unknown } } } })._core;
    expect(typeof core._bufferService._onScroll.fire).toBe('function');
  });

  it('and moves the cursor with its text', async () => {
    const t = build();
    applyConptyMode(t, { backend: 'conpty', buildNumber: 22621 });
    await write(t, PROMPT);
    t.resize(23, 6);
    expect(text(screen(t)).slice(0, 2)).toEqual([PROMPT.slice(0, 23), PROMPT.slice(23).trimEnd()]);
    expect([t.buffer.active.cursorX, t.buffer.active.cursorY]).toEqual([17, 1]);
  });

  it('while xterm itself still leaves the cursor behind', async () => {
    // When this fails, xterm moves it: the rule would move it twice.
    const t = build();
    t.options.reflowCursorLine = true;
    await write(t, PROMPT);
    t.resize(23, 6);
    expect(text(screen(t)).slice(0, 2)).toEqual([PROMPT.slice(0, 23), PROMPT.slice(23).trimEnd()]);
    expect(t.buffer.active.cursorX).toBe(22);
  });
});
