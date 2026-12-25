/**
 * A width change on a ConPTY pane, as ConPTY itself does it.
 *
 * The bundled ConPTY rewraps its own copy of the screen (Windows Terminal's
 * `TextBuffer::Reflow`) and sends nothing. What the shell writes next is placed
 * by that copy, or by the cursor xterm reports when ConPTY asks for it
 * (CSI 6n). So the cursor has to stay on its character, on ConPTY's row:
 *
 *  - xterm's `reflowCursorLine` rewraps the cursor's line but only clamps the
 *    cursor's column, and leaves moving it to the embedder (xterm.js #5295).
 *  - The cell under the cursor counts as text: a prompt that fills its row
 *    exactly puts the cursor on a new, empty row that continues it.
 *  - Trailing spaces do not count, so they never wrap onto a row of their own.
 *  - ConPTY has no history. A wider screen that needs fewer rows moves up and
 *    gets blank rows below; xterm pulls history down instead.
 *
 * xterm has no hook for this, so it goes on the buffer class behind a terminal.
 * conptyReflow.test.ts fails when an xterm update changes what is used here.
 * The Rust grid has the same rule (vendor grid/resize.rs, `conpty_rows`).
 */
import type { XtermWindowsPty } from '../conptyWindows';

interface Cell { content: number; fg: number; bg: number }
interface Line {
  isWrapped: boolean;
  getWidth(x: number): number;
  getString(x: number): string;
  hasContent(x: number): number;
  getTrimmedLength(): number;
  loadCell(x: number, cell: Cell): Cell;
  setCell(x: number, cell: Cell): void;
}
interface XtermBuffer {
  x: number; y: number; ybase: number; ydisp: number; savedY: number;
  _cols: number; _rows: number; _hasScrollback: boolean;
  _optionsService: { rawOptions: { reflowCursorLine?: boolean; windowsPty?: { backend?: string; buildNumber?: number } } };
  lines: { length: number; maxLength: number; get(index: number): Line | undefined; push(line: Line): void; pop(): Line | undefined };
  getNullCell(): Cell;
  getBlankLine(attr: object, isWrapped?: boolean): Line;
  resize(cols: number, rows: number): void;
}

// xterm's cell content: the width in bits 22-23, the code point below.
const EMPTY = 1 << 22;
const SPACE = EMPTY | 0x20;
// The colour bits of its `bg`, without the attributes.
const COLOR = 0x3ffffff;
const DEFAULT_ATTR = { fg: 0, bg: 0, extended: {} };

function setContent(buffer: XtermBuffer, line: Line, x: number, content: number): void {
  const cell = line.loadCell(x, buffer.getNullCell());
  cell.content = content;
  if (content === EMPTY) { // as an erase in the cell's background leaves it
    cell.fg = 0;
    cell.bg &= COLOR;
  }
  line.setCell(x, cell);
  cell.content = EMPTY; // getNullCell() hands out one shared cell
}

/** The cells of `line` that are text: up to its last cell that is not blank. */
function textLength(line: Line): number {
  let end = line.getTrimmedLength();
  while (end > 0 && line.getWidth(end - 1) === 1 && line.getString(end - 1).trim() === '') end--;
  return end;
}

/** The cells a row gives to its paragraph, which goes on in `next`: a fullwidth glyph that did not fit leaves the last one empty. */
function cellsOf(line: Line, next: Line, cols: number): number {
  return !line.hasContent(cols - 1) && line.getWidth(cols - 1) === 1 && next.getWidth(0) === 2 ? cols - 1 : cols;
}

function resizeLikeConpty(buffer: XtermBuffer, resize: XtermBuffer['resize'], cols: number): void {
  const { lines, _cols: old, _rows: rows } = buffer;
  const at = (y: number): Line => lines.get(y) as Line;
  const continues = (y: number): boolean => y + 1 < lines.length && at(y + 1).isWrapped;
  const top = buffer.ybase;
  const cursorRow = top + buffer.y;
  const follows = buffer.ydisp === buffer.ybase;
  const savedRow = buffer.savedY - top;

  for (let y = top; y < lines.length; y++) {
    if (continues(y)) continue;
    const line = at(y);
    // A row that is not part of a wrapped line keeps its blanks where they fit.
    const from = line.isWrapped ? textLength(line) : Math.max(textLength(line), cols);
    for (let x = from, end = line.getTrimmedLength(); x < end; x++) setContent(buffer, line, x, EMPTY);
  }
  // A cursor behind the text holds its place with a space while xterm rewraps.
  const held = buffer.x < old && !continues(cursorRow) && at(cursorRow).getTrimmedLength() <= buffer.x;
  if (held) setContent(buffer, at(cursorRow), buffer.x, SPACE);

  // The cursor as a cell of its paragraph.
  let start = cursorRow;
  while (start > 0 && at(start).isWrapped) start--;
  let offset = buffer.x;
  for (let y = start; y < cursorRow; y++) offset += cellsOf(at(y), at(y + 1), old);
  const first = at(start);

  // ConPTY's rows begin at the top of the screen. A paragraph that began in the
  // history begins there for ConPTY: count its rows, and the cursor's in it.
  const screenTop = at(top);
  let below: Line | undefined;
  let topRows = 0;
  let topCursorRow = -1;
  if (screenTop.isWrapped) {
    let column = 0;
    for (let y = top; ; y++) {
      const more = continues(y);
      const cells = more ? cellsOf(at(y), at(y + 1), old) : at(y).getTrimmedLength();
      for (let x = 0; x < cells; x++) {
        const width = at(y).getWidth(x);
        if (column + width > cols) { topRows++; column = 0; }
        if (y === cursorRow && x === buffer.x) topCursorRow = topRows;
        column += width;
      }
      if (y === cursorRow && topCursorRow < 0) topCursorRow = topRows;
      if (more) continue;
      below = at(y + 1);
      break;
    }
    topRows++;
  }

  // With no history xterm drops the bottom row for each row it adds: give it blank ones.
  if (top === 0 && cols < old) {
    for (let i = Math.min(rows, lines.maxLength - lines.length); i > 0; i--) lines.push(buffer.getBlankLine(DEFAULT_ATTR));
  }
  resize.call(buffer, cols, rows);

  const find = (line: Line): number => {
    let y = lines.length - 1;
    while (y >= 0 && at(y) !== line) y--;
    return y;
  };
  let row = find(first);
  if (row < 0) return; // its beginning fell off the history
  while (continues(row)) {
    const cells = cellsOf(at(row), at(row + 1), cols);
    if (offset < cells) break;
    offset -= cells;
    row++;
  }
  const x = Math.min(offset, cols); // `cols` is xterm's pending wrap
  if (held && x < cols) setContent(buffer, at(row), x, EMPTY);

  let conptyRow: number;
  if (topCursorRow >= 0) conptyRow = topCursorRow;
  else if (below) conptyRow = row - find(below) + topRows;
  else conptyRow = row - Math.max(0, find(screenTop));
  let last = lines.length - 1;
  while (last > row && textLength(at(last)) === 0) last--;
  // More rows than the screen has: the top ones leave it, but never the cursor's.
  const y = conptyRow - Math.min(conptyRow, Math.max(0, conptyRow + last - row + 1 - rows));

  let base = Math.max(0, row - y);
  while (lines.length > base + rows) lines.pop();
  while (lines.length < base + rows) {
    if (lines.length === lines.maxLength) { base--; row--; } // the oldest row leaves
    lines.push(buffer.getBlankLine(DEFAULT_ATTR));
  }
  buffer.x = x;
  buffer.y = row - base;
  buffer.ybase = base;
  buffer.savedY = Math.max(0, base + savedRow); // ConPTY's stays where it is on the screen
  buffer.ydisp = follows ? base : Math.min(buffer.ydisp, base);
}

const installed = new WeakSet<object>();

/**
 * Installs the rule on the buffer class behind `terminal`, once per class (a
 * reset builds new buffers). It acts only in a terminal with `reflowCursorLine`
 * on (applyConptyMode), only on the main screen, only when the width changes.
 */
export function installConptyReflow(terminal: object): void {
  const buffer = (terminal as { _core?: { buffers?: { normal?: XtermBuffer } } })._core?.buffers?.normal;
  const proto = buffer && (Object.getPrototypeOf(buffer) as XtermBuffer);
  if (!proto || typeof proto.resize !== 'function' || installed.has(proto)) return;
  installed.add(proto);
  const resize = proto.resize;
  proto.resize = function (this: XtermBuffer, cols: number, rows: number) {
    const { reflowCursorLine, windowsPty } = this._optionsService.rawOptions;
    if (!reflowCursorLine || windowsPty?.backend !== 'conpty' || (windowsPty.buildNumber ?? 21376) < 21376
      || !this._hasScrollback || this._cols === cols || this.lines.length === 0) {
      resize.call(this, cols, rows);
      return;
    }
    if (this._rows !== rows) resize.call(this, this._cols, rows);
    resizeLikeConpty(this, resize, cols);
  };
}

/**
 * Everything a terminal that shows a ConPTY session needs, before its first
 * resize. `reflowCursorLine`: xterm cuts the cursor's line when the width
 * changes and expects the shell to draw it again. The bundled ConPTY never
 * makes it, so an untouched prompt lost its end for good. The in-box ConPTY
 * repaints everything, which looks the same either way.
 */
export function applyConptyMode(terminal: { options: object }, windowsPty: XtermWindowsPty | undefined): void {
  if (!windowsPty) return;
  Object.assign(terminal.options, { windowsPty, reflowCursorLine: true });
  installConptyReflow(terminal);
}
