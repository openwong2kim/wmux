/**
 * A dialog that does not fit its pane, read whole: the program is given a much
 * taller screen for a moment, draws the dialog from its title on, and gets the
 * pane's size back. Measured with Claude Code 2.1.283 to 2.1.358, which draws
 * its whole screen anew on every resize: 10 to 60 ms up, 5 to 25 ms down, and
 * the small screen is the one from before, cell by cell.
 *
 * Only the program hears of that size. The pane's recorded size stays, no viewer
 * is told of a resize, and all output of the moment is kept back until the size
 * is back (DaemonPTYBridge.holdOutput). Then what was drawn for the tall screen is
 * left out (withoutTallDrawing) and the rest is handed on: nobody shows or stores
 * a screen of that size, and no signal the program sends in between is lost.
 */

/** Rows enough for a command of some hundred lines on a narrow pane. */
export const TALL_ROWS = 1_000;
/** No output for this long: nothing is being drawn. */
export const CALM_OUTPUT_MS = 500;
/** How long a look waits for a calm pane before it gives up. */
export const CALM_WAIT_MS = 1_500;
/** A drawing is over once its last output is this old. */
const DRAWN_MS = 40;
/** A program that does not draw, or does not stop, gets its size back after this long. */
const DRAW_LIMIT_MS = 400;
/** And its output is kept back until it has drawn the pane's own size, for this long at most. */
const REDRAW_LIMIT_MS = 1_500;
const POLL_MS = 10;

const FRAME_BEGIN = '\x1b[?2026h';
const FRAME_END = '\x1b[?2026l';
/** Where the whole screen is drawn anew. Without it a drawing says nothing about the cells it leaves out. */
const CLEAR = '\x1b[2J';
const LEAVE_FULL_SCREEN = '\x1b[?1049l';

export interface TallLook {
  /** The pane has just got another size (DaemonSessionManager.resizeSession): that one stays. */
  takeSize(): void;
}

export interface TallLookPane {
  meta: { cols: number; rows: number };
  ptyProcess: { rows?: number; resize(cols: number, rows: number): void };
  bridge: {
    readonly isMuted: boolean;
    isKeyInputQuiet(): boolean;
    getKeyInputRevision(): number;
    outputIdleMs(): number;
    holdOutput(tap: (data: string) => void, filter: (output: string) => string): void;
    releaseOutput(): void;
  };
  tallLook?: TallLook;
}

export interface TallLookDeps<P extends TallLookPane> {
  /** The pane now; undefined once it is gone. */
  pane: () => P | undefined;
  /** Is it Claude Code, on its full screen, and may a look start at all? Asked right before the size changes. */
  allowed: (pane: P) => boolean;
  /** Does it hold the terminal's foreground? Asked last of all, as it takes a moment; `allowed` is asked again after it. */
  inFront: () => Promise<boolean>;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}

/** Nobody types in this pane, nothing is being drawn, and no other look or step has it at a size of its own. */
export function paneIsCalm(pane: TallLookPane): boolean {
  return !pane.tallLook && !pane.bridge.isMuted && pane.bridge.isKeyInputQuiet()
    && (pane.ptyProcess.rows ?? pane.meta.rows) === pane.meta.rows
    && pane.bridge.outputIdleMs() >= CALM_OUTPUT_MS;
}

/**
 * What the program drew on the tall screen. `busy`: nothing was resized, since
 * somebody types, output is running, or another look is. Null: it was, and the
 * drawing is not to be used (a key or a resize came between, or none came).
 */
export async function lookTall<P extends TallLookPane>(deps: TallLookDeps<P>): Promise<{ cols: number; output: string } | 'busy' | null> {
  const now = deps.now ?? Date.now;
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const ready = (pane: P): boolean => paneIsCalm(pane) && deps.allowed(pane);
  const giveUp = now() + CALM_WAIT_MS;
  let pane = deps.pane();
  while (pane) {
    if (ready(pane)) {
      if (!(await deps.inFront())) return 'busy';
      if (deps.pane() === pane && ready(pane)) break;
    }
    if (now() >= giveUp) return 'busy';
    await delay(50);
    pane = deps.pane();
  }
  if (!pane) return 'busy';

  const { bridge, meta } = pane;
  const { cols } = meta;
  const keys = bridge.getKeyInputRevision();
  let output = '';
  let heardAt = 0;
  /** Where in the output the size went back: nowhere yet while it is the tall one. */
  let back = 0;
  let resized = false;
  const look: TallLook = { takeSize: () => { resized = true; back = output.length; } };
  const undisturbed = (): boolean => !resized && bridge.getKeyInputRevision() === keys && deps.pane() === pane;
  /** Wait for one drawing of the whole screen: a clear, output, and then none, outside a frame. */
  const drawn = async (drawing: () => string, until: () => boolean, limit: number): Promise<boolean> => {
    while (until()) {
      const text = drawing();
      if (text.includes(CLEAR) && now() - heardAt >= DRAWN_MS && text.lastIndexOf(FRAME_BEGIN) <= text.lastIndexOf(FRAME_END)) return true;
      if (now() >= limit) return false;
      await delay(POLL_MS);
    }
    return false;
  };
  pane.tallLook = look;
  try {
    bridge.holdOutput((data) => { output += data; heardAt = now(); }, (all) => withoutTallDrawing(all, back, meta.rows));
    let whole: string | null = null;
    try {
      pane.ptyProcess.resize(cols, TALL_ROWS);
      back = Infinity;
      if (await drawn(() => output, undisturbed, now() + DRAW_LIMIT_MS)) whole = output;
    } finally {
      // The recorded size, if the pane did not get another one meanwhile.
      if (!resized) {
        pane.ptyProcess.resize(meta.cols, meta.rows);
        if (back === Infinity) back = output.length;
      }
      // A slow program may still draw the tall one first.
      await drawn(() => afterLastClear(output.slice(back), meta.rows), () => deps.pane() === pane, now() + REDRAW_LIMIT_MS);
    }
    return whole !== null && undisturbed() ? { cols, output: whole } : null;
  } catch {
    // The PTY ended meanwhile.
    return null;
  } finally {
    pane.tallLook = undefined;
    bridge.releaseOutput();
  }
}

/* eslint-disable no-control-regex -- terminal output is made of them */
/** What only draws: links, frame marks, cursor moves, erasing, scrolling, colours, text and its line breaks. */
const DRAWS = /\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[\?2026[hl]|\x1b\[[\d;:]*[A-HJ-MPSTX@`adefm]|[\r\n\b\t]|[^\x00-\x1f\x7f]+/;
/** Any other piece, whole: strings (OSC, DCS, SOS, PM, APC), CSI, a shorter escape, a control. */
const SAYS = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b\[[ -?]*[@-~]|\x1b[ -/]*[0-~]|[^]/;
/* eslint-enable no-control-regex */
const PIECES = new RegExp(`(${DRAWS.source})|${SAYS.source}`, 'gu');

/** Is anything drawn below this row? Then it is drawn for a taller screen. */
// eslint-disable-next-line no-control-regex -- a cursor position
const reachesBelow = (drawing: string, rows: number): boolean => [...drawing.matchAll(/\x1b\[(\d+)(?:;\d*)?H/g)].some((m) => Number(m[1]) > rows);

/** The last drawing of the whole screen in `output`, when it is one for these rows; else nothing. */
function afterLastClear(output: string, rows: number): string {
  const last = output.lastIndexOf(CLEAR);
  return last >= 0 && !reachesBelow(output.slice(last), rows) ? output.slice(last) : '';
}

/**
 * The output of a look without what was drawn on the tall screen: everything up
 * to the last drawing of the whole screen after `back`, where the size went back
 * to `rows`. That one is handed on as one frame (in a pane Claude does not frame its
 * drawings, and a viewer could paint half of one). If it has not come yet, the
 * viewers keep the screen they have until it does. What is no drawing stays, in
 * order: titles, bells, notifications, modes, queries; and so does all that comes
 * after the program left its full screen.
 */
export function withoutTallDrawing(output: string, back: number, rows: number): string {
  const small = afterLastClear(output.slice(Math.min(back, output.length)), rows);
  const left = output.lastIndexOf(LEAVE_FULL_SCREEN);
  const from = small ? output.length - small.length
    : left >= 0 ? left
      : output.lastIndexOf(CLEAR) >= back ? output.length : back;
  let kept = '';
  let rest = '';
  // Piece by piece, as the size can go back in the middle of one.
  for (const { 0: piece, 1: draws, index } of output.matchAll(PIECES)) {
    if (index >= from) rest += piece;
    else if (draws === undefined) kept += piece;
  }
  return small ? `${kept}${FRAME_BEGIN}${rest.replaceAll(FRAME_BEGIN, '').replaceAll(FRAME_END, '')}${FRAME_END}` : kept + rest;
}

/** The unfinished escape sequence at the end of some output, if it ends in one. */
export function unfinishedSequence(output: string): string {
  // eslint-disable-next-line no-control-regex -- terminal output is made of them
  return /\x1b(?:\[[ -?]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -/]*)$/.exec(output)?.[0] ?? '';
}

/** `↑ 165 more lines`: stands in a blank row of a dialog that does not fit. */
const MORE_ABOVE = /^\s*↑ \d+ more lines?$/;

/** Is the small screen, row by row, the end of the tall one? */
export function endsWithScreen(tall: readonly string[], small: readonly string[]): boolean {
  const rows = (grid: readonly string[]): string[] => {
    const trimmed = grid.map((row) => row.trimEnd()).map((row) => (MORE_ABOVE.test(row) ? '' : row));
    while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '') trimmed.pop();
    return trimmed;
  };
  const whole = rows(tall);
  const end = rows(small);
  const from = whole.length - end.length;
  return end.length > 0 && from >= 0 && end.every((row, i) => row === whole[from + i]);
}
