// The native row scan AgentDetector uses when the terminal core offers it
// (`line-scan-v2`, core/wmux-term/src/line_scan.rs). The detector keeps its
// state and its TS row split; the scan tells it which rows can matter, and
// keeps the approval hint tail, telling it which reads may draw a hint. Any
// error puts that detector back on the TS split for good.
import { createNativeCircuit, type CircuitTicket } from '../../daemon/nativeCircuit';
import { loadNativeTerminalCore, nativeCorePath, reportNativeFallback } from '../../shared/nativeTerminalCore';

/** `next` kinds and flags (line_scan.rs). */
export const SCAN_DONE = 0;
export const SCAN_SKIPPED_NONBLANK = 1;
export const SCAN_FRAME_END = 2;
export const SCAN_TAIL_GATE = 4;
/** `push` modes and results. */
export const SCAN_PUSH_HINTS = 1;
export const SCAN_PUSH_ROWS = 2;
export const SCAN_HINT = 1;
export const SCAN_ROWS_OUT_OF_STEP = 2;

export interface NativeLineScanner {
  /**
   * A read, into the hint tail (SCAN_PUSH_HINTS) and onto the rows
   * (SCAN_PUSH_ROWS; `prior` is the detector's buffer length before it, and
   * rows out of step are not taken). SCAN_HINT: its new text may end a hint.
   */
  push(data: string, prior: number, mode: number): number;
  /** The detector's MAX_BUFFER cut. */
  drop(units: number): void;
  /** The last pushed read's hint text, and where its new part starts. */
  hintProbe(): { probe: string; previousLength: number };
  resetHints(): void;
  /** The next row that may matter: writes [start, end, sepEnd, flags] into `out`; returns 1, or SCAN_DONE with out[0] the units the rows took. */
  next(out: Float64Array, frameMode: boolean, mask: number, all: boolean): number;
  readonly pendingUnits: number;
  reset(): void;
}

interface LineScanCore {
  NativeLineScanner?: new (gateHints: string[], patternHints: string[][], hintFinals: string[]) => NativeLineScanner;
  nativeLineScanCriticalLabels?: () => string[];
  nativeLineScanCritical?: (text: string) => boolean;
}

const circuit = createNativeCircuit();

/** A scanner opened on the native core, and how to report it broke. */
export interface LineScanHandle {
  scanner: NativeLineScanner;
  failed(): void;
}

function modulePath(): string | undefined {
  try { return nativeCorePath(); } catch { return undefined; }
}

/**
 * A native scanner for one detector, or null: WMUX_DETECTOR_SCAN=ts, a core
 * without `line-scan-v2`, or a circuit open after a recent error.
 */
export function openLineScanner(gateHints: string[], patternHints: string[][], hintFinals: string[]): LineScanHandle | null {
  if (process.env.WMUX_DETECTOR_SCAN === 'ts') return null;
  const path = modulePath();
  const ticket = circuit.admit(path, Date.now());
  if (!ticket) return null;
  let scanner: NativeLineScanner;
  try {
    const core = loadNativeTerminalCore('line-scan-v2') as unknown as LineScanCore;
    if (typeof core.NativeLineScanner !== 'function') throw new Error('Native terminal core lacks the line scanner');
    scanner = new core.NativeLineScanner(gateHints, patternHints, hintFinals);
  } catch {
    fail(ticket);
    return null;
  }
  circuit.settle(ticket, true, Date.now());
  // A trial that worked closed the circuit and moved its generation on, so
  // this scanner's later failure is reported on a ticket of the generation
  // that took it (a closed circuit hands one out and changes nothing).
  const taken = circuit.admit(path, Date.now()) ?? ticket;
  return { scanner, failed: () => fail(taken) };
}

function fail(ticket: CircuitTicket): void {
  circuit.settle(ticket, false, Date.now());
  reportNativeFallback('agent-detector line scan');
}

/** The core's critical check and the labels it covers, for the parity tests; null without the core. */
export function nativeLineScanCritical(): { labels: string[]; matches: (text: string) => boolean } | null {
  try {
    const core = loadNativeTerminalCore('line-scan-v2') as unknown as LineScanCore;
    if (!core.nativeLineScanCriticalLabels || !core.nativeLineScanCritical) return null;
    return { labels: core.nativeLineScanCriticalLabels(), matches: core.nativeLineScanCritical };
  } catch {
    return null;
  }
}
