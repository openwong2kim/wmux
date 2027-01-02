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
const POLL_MS = 10;

const FRAME_BEGIN = '\x1b[?2026h';
const FRAME_END = '\x1b[?2026l';

export interface TallLook {
  /** The pane got another size meanwhile (DaemonSessionManager.resizeSession): that one stays. */
  resized?: true;
}

export interface TallLookPane {
  meta: { cols: number; rows: number };
  ptyProcess: { rows?: number; resize(cols: number, rows: number): void };
  bridge: {
    readonly isMuted: boolean;
    isKeyInputQuiet(): boolean;
    getKeyInputRevision(): number;
    outputIdleMs(): number;
    holdOutput(tap: (data: string) => void): void;
    releaseOutput(filter?: (output: string) => string): void;
  };
  tallLook?: TallLook;
}

export interface TallLookDeps<P extends TallLookPane> {
  /** The pane now; undefined once it is gone. */
  pane: () => P | undefined;
  /** Is it Claude Code, in front and on its full screen? Asked right before the size changes. */
  allowed: (pane: P) => boolean;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}

/**
 * What the program drew on the tall screen. `busy`: nothing was resized, since
 * somebody types, output is running, or another look is. Null: it was, and the
 * drawing is not to be used (a key or a resize came between, or none came).
 */
export async function lookTall<P extends TallLookPane>(deps: TallLookDeps<P>): Promise<{ cols: number; output: string } | 'busy' | null> {
  const now = deps.now ?? Date.now;
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const calm = (pane: P): boolean => !pane.tallLook && !pane.bridge.isMuted && pane.bridge.isKeyInputQuiet()
    // Another step of the daemon has it at a size of its own.
    && (pane.ptyProcess.rows ?? pane.meta.rows) === pane.meta.rows
    && pane.bridge.outputIdleMs() >= CALM_OUTPUT_MS && deps.allowed(pane);
  const giveUp = now() + CALM_WAIT_MS;
  let pane = deps.pane();
  while (pane && !calm(pane)) {
    if (now() >= giveUp) return 'busy';
    await delay(50);
    pane = deps.pane();
  }
  if (!pane) return 'busy';

  const look: TallLook = {};
  const { bridge, meta } = pane;
  const { cols } = meta;
  const keys = bridge.getKeyInputRevision();
  const undisturbed = (): boolean => !look.resized && bridge.getKeyInputRevision() === keys && deps.pane() === pane;
  let output = '';
  let heardAt = 0;
  /** How much was heard in all, and when the size went back. */
  let heard = 0;
  let back = 0;
  /** Wait for one drawing: output, and then none, outside a frame. */
  const drawn = async (until: () => boolean): Promise<boolean> => {
    const limit = now() + DRAW_LIMIT_MS;
    output = '';
    while (until()) {
      if (output && now() - heardAt >= DRAWN_MS && output.lastIndexOf(FRAME_BEGIN) <= output.lastIndexOf(FRAME_END)) return true;
      if (now() >= limit) return false;
      await delay(POLL_MS);
    }
    return false;
  };
  pane.tallLook = look;
  try {
    bridge.holdOutput((data) => { output += data; heard += data.length; heardAt = now(); });
    let whole: string | null = null;
    try {
      pane.ptyProcess.resize(cols, TALL_ROWS);
      if (await drawn(undisturbed)) whole = output;
      back = heard;
    } finally {
      // The recorded size, which is the owner's also when it changed meanwhile.
      if (!look.resized) pane.ptyProcess.resize(meta.cols, meta.rows);
      await drawn(() => deps.pane() === pane);
    }
    // Without a clear the drawing says nothing about the cells it leaves out.
    return whole !== null && undisturbed() && whole.includes(CLEAR) ? { cols, output: whole } : null;
  } catch {
    // The PTY ended meanwhile.
    return null;
  } finally {
    pane.tallLook = undefined;
    bridge.releaseOutput((all) => withoutTallDrawing(all, back));
  }
}

/** Where the whole screen is drawn anew. */
const CLEAR = '\x1b[2J';
/* eslint-disable no-control-regex -- terminal output is made of them */
/** What only draws: links, frame marks, cursor moves, erasing, scrolling, colours, text and its line breaks. */
const DRAWS = /\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[\?2026[hl]|\x1b\[[\d;:]*[A-HJ-MPSTX@`adefm]|[\r\n\b\t]|[^\x00-\x1f\x7f]+/;
/** Any other piece, whole: strings (OSC, DCS, SOS, PM, APC), CSI, a shorter escape, a control. */
const SAYS = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b\[[ -?]*[@-~]|\x1b[ -/]*[0-~]|[^]/;
/* eslint-enable no-control-regex */
const PIECES = new RegExp(`(${DRAWS.source})|${SAYS.source}`, 'gu');

/**
 * The output of a look without what was drawn on the tall screen: everything up
 * to the last drawing of the whole screen after `back`, where the size went back.
 * That one is handed on as one frame (in a pane Claude does not frame its
 * drawings, and a viewer could paint half of one). If it has not come yet, the
 * viewers keep the screen they have until it does. What is no drawing stays, in
 * order: titles, bells, notifications, modes, queries.
 */
export function withoutTallDrawing(output: string, back: number): string {
  const last = output.lastIndexOf(CLEAR);
  const from = last >= back ? last : back;
  let kept = '';
  for (const [piece, draws] of output.slice(0, from).matchAll(PIECES)) if (draws === undefined) kept += piece;
  const rest = output.slice(from);
  return last < back ? kept + rest : `${kept}${FRAME_BEGIN}${rest.replaceAll(FRAME_BEGIN, '').replaceAll(FRAME_END, '')}${FRAME_END}`;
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
