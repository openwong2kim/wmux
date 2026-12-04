/**
 * Split a byte string so a trailing unfinished escape sequence can be carried
 * across a write boundary instead of being aborted by a later ESC.
 *
 * xterm holds incomplete CSI/OSC in the parser. If the next write starts with
 * ESC (DEC 2026 END, a new CUP, …) that ESC aborts the pending sequence and
 * the remainder (`12;6H`, `0m`, …) is stored as glyphs. Agent TUIs emit a
 * torrent of CUP sequences; PTY reads split them; wmux's 2026 safety-timeout
 * then injects END — exactly that abort. See terminalOutputScheduler.ts.
 *
 * The state machine matches src/daemon/util/ansiStreamScan.ts
 * PartialSequenceTracker (ECMA-48 / xterm.js): CSI params 0x30-0x3f,
 * intermediates 0x20-0x2f, final 0x40-0x7e; OSC/DCS until BEL or ST.
 */

const ESCAPE = 0x1b;

const enum ScanState {
  Ground,
  Esc,
  EscIntermediate,
  Csi,
  String,
  StringEsc,
}

function advance(state: ScanState, c: number): ScanState {
  switch (state) {
    case ScanState.Ground:
      return c === ESCAPE ? ScanState.Esc : ScanState.Ground;
    case ScanState.Esc:
      if (c === 0x5b /* [ */) return ScanState.Csi;
      if (
        c === 0x5d /* ] OSC */ ||
        c === 0x50 /* P DCS */ ||
        c === 0x58 /* X SOS */ ||
        c === 0x5e /* ^ PM */ ||
        c === 0x5f /* _ APC */
      ) {
        return ScanState.String;
      }
      if (c >= 0x20 && c <= 0x2f) return ScanState.EscIntermediate;
      return ScanState.Ground;
    case ScanState.EscIntermediate:
      if (c >= 0x20 && c <= 0x2f) return ScanState.EscIntermediate;
      if (c === ESCAPE) return ScanState.Esc;
      return ScanState.Ground;
    case ScanState.Csi:
      if ((c >= 0x30 && c <= 0x3f) || (c >= 0x20 && c <= 0x2f)) return ScanState.Csi;
      if (c >= 0x40 && c <= 0x7e) return ScanState.Ground;
      if (c === ESCAPE) return ScanState.Esc;
      if (c === 0x18 /* CAN */ || c === 0x1a /* SUB */) return ScanState.Ground;
      return ScanState.Csi;
    case ScanState.String:
      if (c === 0x07 /* BEL */) return ScanState.Ground;
      if (c === ESCAPE) return ScanState.StringEsc;
      if (c === 0x18 || c === 0x1a) return ScanState.Ground;
      return ScanState.String;
    case ScanState.StringEsc:
      if (c === 0x5c /* \ */) return ScanState.Ground;
      return advance(ScanState.Esc, c);
  }
}

// What ends a string (OSC, DCS, …): BEL, ESC (an ST, or what aborts it), CAN, SUB.
// eslint-disable-next-line no-control-regex -- control characters are the point
const STRING_STOP = /[\x07\x1b\x18\x1a]/g;

/** The state `advance` leaves after `data` from `state`, and the last index it
 *  is at ground (-1 if none). Ground text runs to the next ESC and string text
 *  to the next stop with no change of state, so both are jumped, not stepped. */
function scan(state: ScanState, data: string): { state: ScanState; lastGround: number } {
  let lastGround = -1;
  let i = 0;
  while (i < data.length) {
    if (state === ScanState.Ground) {
      // Escapes often follow one another: step onto one, jump to one further on.
      const at = data.charCodeAt(i) === ESCAPE ? i : data.indexOf('\x1b', i);
      if (at === -1) return { state, lastGround: data.length - 1 };
      if (at > i) lastGround = at - 1;
      state = ScanState.Esc;
      i = at + 1;
    } else if (state === ScanState.String) {
      STRING_STOP.lastIndex = i;
      if (!STRING_STOP.test(data)) return { state, lastGround };
      const at = STRING_STOP.lastIndex - 1;
      state = advance(state, data.charCodeAt(at));
      if (state === ScanState.Ground) lastGround = at;
      i = at + 1;
    } else {
      state = advance(state, data.charCodeAt(i));
      if (state === ScanState.Ground) lastGround = i;
      i++;
    }
  }
  return { state, lastGround };
}

export function splitIncompleteEscape(data: string): { complete: string; pending: string } {
  if (!data) return { complete: '', pending: '' };
  const { state, lastGround } = scan(ScanState.Ground, data);
  if (state === ScanState.Ground) return { complete: data, pending: '' };
  return {
    complete: data.slice(0, lastGround + 1),
    pending: data.slice(lastGround + 1),
  };
}

/**
 * splitIncompleteEscape over a stream of chunks: `push` returns what is safe
 * to write, holding back an unfinished sequence until a later chunk finishes
 * it. Every char is scanned once, however long the held sequence grows.
 */
export class IncompleteEscapeSplitter {
  private state = ScanState.Ground;
  private held = '';

  /** `maxHeld` bounds the held copy for a caller that only scans the output:
   *  past it the held prefix is dropped (the scan state is kept), so a long
   *  string payload is not copied. Such a caller never gets that prefix. */
  constructor(private readonly maxHeld = Infinity) {}

  push(data: string): string {
    const { state, lastGround } = scan(this.state, data);
    this.state = state;
    if (lastGround === -1) {
      this.held += data;
      if (this.held.length > this.maxHeld) this.held = '';
      return '';
    }
    const out = this.held + data.slice(0, lastGround + 1);
    this.held = data.slice(lastGround + 1);
    if (this.held.length > this.maxHeld) this.held = '';
    return out;
  }

  /** The held-back unfinished sequence; the splitter starts over at ground. */
  take(): string {
    const held = this.held;
    this.held = '';
    this.state = ScanState.Ground;
    return held;
  }
}
