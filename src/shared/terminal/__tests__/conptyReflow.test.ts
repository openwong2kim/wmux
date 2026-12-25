/**
 * A ConPTY pane that changes its width (conptyReflow.ts), measured against a
 * port of ConPTY's own rewrap: Windows Terminal release-1.25,
 * src/buffer/out/textBuffer.cpp `TextBuffer::Reflow`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
