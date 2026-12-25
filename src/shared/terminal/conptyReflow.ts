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
 * PowerShell's line editor (PSReadLine) needs one thing more, see
 * `breakBeforeInput`.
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
  lines: { length: number; maxLength: number; get(index: number): Line | undefined; push(line: Line): void; pop(): Line | undefined; splice(start: number, deleteCount: number, ...lines: Line[]): void };
  getNullCell(): Cell;
  getBlankLine(attr: object, isWrapped?: boolean): Line;
  resize(cols: number, rows: number): void;
}

// xterm's cell content: the width in bits 22-23, the code point below.
const EMPTY = 1 << 22;
const SPACE = EMPTY | 0x20;
// The colour bits of its `bg`, without the attributes.
const COLOR = 0x3ffffff;
// Only these are blank, as in the Rust grid: a non-breaking space is text.
const BLANKS = ['', ' ', '\t'];
// The rows a prompt with its input may span; a longer line is no prompt.
const PROMPT_ROWS = 50;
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
  while (end > 0 && line.getWidth(end - 1) === 1 && BLANKS.includes(line.getString(end - 1))) end--;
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

  for (let y = 0; y < lines.length; y++) {
    if (continues(y)) continue;
    const line = at(y);
    const end = line.getTrimmedLength();
    if (!line.isWrapped && end <= cols) continue;
    // A row that is not part of a wrapped line keeps its blanks where they fit.
    const text = Math.max(textLength(line), y === cursorRow ? buffer.x : 0);
    const from = line.isWrapped ? text : Math.max(text, cols);
    for (let x = from; x < end; x++) setContent(buffer, line, x, EMPTY);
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

  if (prompts.get(buffer)?.line !== first) prompts.delete(buffer);
  // The input's row as the last output left it, over any number of resizes.
  let input = inputs.get(buffer);
  if (!input || !isUntouched(buffer, input)) {
    const prompt = prompts.get(buffer);
    let row = 0; // where the row begins that the input begins in; 0, no break, with the cursor in front of it
    if (prompt && offset >= prompt.cell) {
      for (let y = start; continues(y) && row + cellsOf(at(y), at(y + 1), old) <= prompt.cell; y++) row += cellsOf(at(y), at(y + 1), old);
    } else if (!prompt) row = offset - buffer.x;
    input = { offset: row, x: 0, y: 0, line: first };
    inputs.set(buffer, input);
  }

  // The rows the rest of a paragraph takes at the new width, and the cursor in it.
  const layOut = (from: number): { rows: number; end: number; cursor?: { row: number; x: number } } => {
    let row = 0, column = 0;
    let cursor: { row: number; x: number } | undefined;
    for (let y = from; ; y++) {
      const more = continues(y);
      const cells = more ? cellsOf(at(y), at(y + 1), old) : at(y).getTrimmedLength();
      for (let x = 0; x < cells; x++) {
        const width = at(y).getWidth(x);
        if (column + width > cols) { row++; column = 0; }
        if (y === cursorRow && x === buffer.x) cursor = { row, x: width === 0 ? column - 1 : column };
        column += width;
      }
      if (y === cursorRow) cursor ??= more && column === cols ? { row: row + 1, x: 0 } : { row, x: column };
      if (!more) return { rows: row + 1, end: y, cursor };
    }
  };
  const target = layOut(start).cursor as { row: number; x: number }; // `x` is `cols` for a pending wrap
  // ConPTY's rows begin at the top of the screen, also those of a paragraph
  // that began in the history.
  const screenTop = at(top);
  const topPart = screenTop.isWrapped ? layOut(top) : undefined;
  const below = topPart && at(topPart.end + 1);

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
  row += target.row;
  const { x } = target;
  if (held && x < cols) setContent(buffer, at(row), x, EMPTY);

  let conptyRow: number;
  if (topPart?.cursor) conptyRow = topPart.cursor.row;
  else if (topPart && below) conptyRow = row - find(below) + topPart.rows;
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
  Object.assign(input, { x, y: buffer.y, line: at(row) });
  buffer.ydisp = follows ? base : Math.min(buffer.ydisp, base);
}

/**
 * Where the input begins: the cell the cursor was on when the shell first
 * placed it (CSI H) in this line. Until then the input is still empty.
 */
const prompts = new WeakMap<XtermBuffer, { line: Line; cell: number }>();
function notePrompt(buffer: XtermBuffer, params: (number | number[])[]): void {
  // Home: a screen is begun anew, there is no input here.
  if (Number(params[0] || 1) === 1 && Number(params[1] || 1) === 1) { prompts.delete(buffer); return; }
  const { lines, _cols: cols } = buffer;
  const at = (y: number): Line => lines.get(y) as Line;
  let y = buffer.ybase + buffer.y;
  let cell = buffer.x;
  for (let rows = 0; y > 0 && at(y).isWrapped; rows++) {
    if (rows === PROMPT_ROWS) return;
    y--;
    cell += cellsOf(at(y), at(y + 1), cols);
  }
  // At cell 0 no prompt ended: PSReadLine parks the cursor on the next row when the input fills one.
  if (cell > 0 && prompts.get(buffer)?.line !== at(y)) prompts.set(buffer, { line: at(y), cell });
}

/** Where the input's row began in its line before the resizes, and the cursor since. */
interface InputRow { offset: number; x: number; y: number; line: Line | undefined }
const inputs = new WeakMap<XtermBuffer, InputRow>();
const isUntouched = (buffer: XtermBuffer, input: InputRow): boolean => buffer.x === input.x && buffer.y === input.y && buffer.lines.get(buffer.ybase + buffer.y) === input.line;

/**
 * The first cursor question (CSI 6n) after a resize, with nothing written in
 * between. It is ConPTY that asks, when a program reads the cursor; a line
 * being typed in cmd is drawn by ConPTY itself, which does not ask. PSReadLine
 * reads it before it draws, and then draws the input where the prompt ended in
 * its last row before the resize, modulo the new width. That is right for a
 * row that wraps on its own, and falls into the prompt when the rows above it
 * rewrap with it. So that last row gets its own row back before the answer.
 */
function breakBeforeInput(buffer: XtermBuffer): boolean {
  const input = inputs.get(buffer);
  if (!input) return false;
  inputs.delete(buffer);
  if (!isUntouched(buffer, input)) return false;
  const { lines, _cols: cols, _rows: rows } = buffer;
  const at = (y: number): Line => lines.get(y) as Line;
  const cursorRow = buffer.ybase + buffer.y;
  let from = cursorRow;
  while (from > 0 && at(from).isWrapped) from--;
  const first = at(from);
  let column = input.offset;
  while (from < cursorRow && column >= cellsOf(at(from), at(from + 1), cols)) {
    column -= cellsOf(at(from), at(from + 1), cols);
    from++;
  }
  if (column === 0 || column >= cols) return false; // it begins a row already
  let end = from;
  while (end + 1 < lines.length && at(end + 1).isWrapped) end++;

  const moved: Line[] = [buffer.getBlankLine(DEFAULT_ATTR)];
  let to = 0;
  let cursor = { row: 0, x: 0 };
  for (let y = from; y <= end; y++) {
    const line = at(y);
    const cells = y < end ? cellsOf(line, at(y + 1), cols) : line.getTrimmedLength();
    for (let x = y === from ? column : 0; x < Math.max(cells, y === cursorRow ? buffer.x : 0); x++) {
      const width = line.getWidth(x);
      if (width > 0 && to + width > cols) { moved.push(buffer.getBlankLine(DEFAULT_ATTR, true)); to = 0; }
      if (y === cursorRow && x === buffer.x) cursor = { row: moved.length - 1, x: to };
      const cell = line.loadCell(x, buffer.getNullCell());
      moved[moved.length - 1].setCell(to++, cell);
      cell.content = EMPTY;
    }
    if (y === cursorRow && buffer.x >= cells) cursor = { row: moved.length - 1, x: to };
  }
  if (cursor.x === cols && buffer.x < cols) { moved.push(buffer.getBlankLine(DEFAULT_ATTR, true)); cursor = { row: moved.length - 1, x: 0 }; }
  for (let x = column; x < cols; x++) at(from).setCell(x, buffer.getNullCell());

  const follows = buffer.ydisp === buffer.ybase;
  const gone = Math.max(0, lines.length - (end - from) + moved.length - lines.maxLength); // at the cap the oldest leave
  lines.splice(from + 1, end - from, ...moved);
  const row = from + 1 + cursor.row - gone;
  // Blank rows below make room, then the top row leaves the screen.
  let base = Math.max(buffer.ybase - gone, row - rows + 1, 0);
  while (lines.length > base + rows && textLength(at(lines.length - 1)) === 0) lines.pop();
  base = Math.max(base, lines.length - rows);
  const prompt = prompts.get(buffer);
  if (prompt?.line === first) prompts.set(buffer, { line: moved[0], cell: Math.max(0, prompt.cell - input.offset) });
  buffer.x = cursor.x;
  buffer.y = row - base;
  buffer.ybase = base;
  buffer.ydisp = follows ? base : Math.min(buffer.ydisp, base);
  return true;
}

const installed = new WeakSet<object>();
const asked = new WeakSet<object>();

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
      || !this._hasScrollback || this.lines.length === 0) {
      resize.call(this, cols, rows);
      return;
    }
    if (this._rows !== rows || this._cols === cols) {
      const input = inputs.get(this);
      const untouched = input && isUntouched(this, input);
      const waits = this._cols !== cols && this.x === this._cols; // a pending wrap, which xterm clamps
      resize.call(this, this._cols, rows);
      if (waits) this.x = this._cols;
      if (untouched) Object.assign(input, { x: this.x, y: this.y, line: this.lines.get(this.ybase + this.y) });
    }
    if (this._cols === cols) return;
    try {
      resizeLikeConpty(this, resize, cols);
    } catch (err) {
      // A pane that kept its old width would be lost; a prompt is not worth that.
      console.warn('[conpty] resize rule failed, the pane resizes as xterm does', err);
      if (this._cols !== cols) resize.call(this, cols, rows);
      this.x = Math.min(this.x, cols);
      this.ybase = Math.max(0, Math.min(this.ybase, this.lines.length - rows));
      this.y = Math.max(0, Math.min(this.y, rows - 1));
      this.ydisp = Math.min(this.ydisp, this.ybase);
    }
  };
}

interface ConptyTerminal {
  options: object;
  refresh?(start: number, end: number): void;
  parser?: { registerCsiHandler(id: { final: string }, callback: (params: (number | number[])[]) => boolean): unknown };
}

/**
 * Everything a terminal that shows a ConPTY session needs, before its first
 * resize. `reflowCursorLine`: xterm cuts the cursor's line when the width
 * changes and expects the shell to draw it again. The bundled ConPTY never
 * makes it, so an untouched prompt lost its end for good. The in-box ConPTY
 * repaints everything, which looks the same either way.
 */
export function applyConptyMode(terminal: ConptyTerminal, windowsPty: XtermWindowsPty | undefined): void {
  if (!windowsPty) return;
  Object.assign(terminal.options, { windowsPty, reflowCursorLine: true });
  installConptyReflow(terminal);
  if (asked.has(terminal)) return;
  asked.add(terminal);
  // Before xterm's own handlers, which still run.
  const core = (terminal as { _core?: { buffers?: { active?: XtermBuffer }; _bufferService?: { _onScroll?: { fire(ydisp: number): void } } } })._core;
  const onMainScreen = (final: string, act: (buffer: XtermBuffer, params: (number | number[])[]) => void): void => {
    terminal.parser?.registerCsiHandler({ final }, (params) => {
      const buffer = core?.buffers?.active;
      if (buffer?._hasScrollback) act(buffer, params);
      return false;
    });
  };
  onMainScreen('H', notePrompt);
  onMainScreen('f', notePrompt);
  onMainScreen('J', (buffer) => { prompts.delete(buffer); inputs.delete(buffer); }); // an erased screen has no prompt
  onMainScreen('n', (buffer, params) => {
    if (params[0] !== 6) return;
    try {
      if (!breakBeforeInput(buffer)) return;
    } catch (err) {
      console.warn('[conpty] the input row stays as it is', err);
      return;
    }
    // xterm repaints the rows its parser wrote; this moved others.
    core?._bufferService?._onScroll?.fire(buffer.ydisp);
    terminal.refresh?.(0, buffer._rows - 1);
  });
}
