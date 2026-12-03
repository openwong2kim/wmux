// The native row scan AgentDetector uses when the terminal core offers it
// (`line-scan-v1`, core/wmux-term/src/line_scan.rs). The detector keeps all
// of its state and its TS row split: the scan only tells it which rows can
// matter, and any error puts that detector back on the TS split for good.
import { createNativeCircuit, type CircuitTicket } from '../../daemon/nativeCircuit';
import { loadNativeTerminalCore, nativeCorePath, reportNativeFallback } from '../../shared/nativeTerminalCore';

/** `next` kinds and flags (line_scan.rs). */
export const SCAN_DONE = 0;
export const SCAN_SKIPPED_NONBLANK = 1;
export const SCAN_FRAME_END = 2;
export const SCAN_TAIL_GATE = 4;

export interface NativeLineScanner {
  /** Appends a read after the detector appended it and cut `dropped` units off the front; `prior` is its buffer length before. */
  push(data: string, dropped: number, prior: number): void;
  /** The next row that may matter: writes [start, end, sepEnd, flags] into `out`; returns 1, or SCAN_DONE with out[0] the units the rows took. */
  next(out: Float64Array, frameMode: boolean, mask: number, all: boolean): number;
  readonly pendingUnits: number;
  reset(): void;
}

interface LineScanCore {
  NativeLineScanner?: new (gateHints: string[], patternHints: string[][]) => NativeLineScanner;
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
 * without `line-scan-v1`, or a circuit open after a recent error.
 */
export function openLineScanner(gateHints: string[], patternHints: string[][]): LineScanHandle | null {
  if (process.env.WMUX_DETECTOR_SCAN === 'ts') return null;
  const path = modulePath();
  const ticket = circuit.admit(path, Date.now());
  if (!ticket) return null;
  let scanner: NativeLineScanner;
  try {
    const core = loadNativeTerminalCore('line-scan-v1') as unknown as LineScanCore;
    if (typeof core.NativeLineScanner !== 'function') throw new Error('Native terminal core lacks the line scanner');
    scanner = new core.NativeLineScanner(gateHints, patternHints);
  } catch {
    fail(ticket);
    return null;
  }
  circuit.settle(ticket, true, Date.now());
  return { scanner, failed: () => fail(ticket) };
}

function fail(ticket: CircuitTicket): void {
  circuit.settle(ticket, false, Date.now());
  reportNativeFallback('agent-detector line scan');
}

/** The core's critical check and the labels it covers, for the parity tests; null without the core. */
export function nativeLineScanCritical(): { labels: string[]; matches: (text: string) => boolean } | null {
  try {
    const core = loadNativeTerminalCore('line-scan-v1') as unknown as LineScanCore;
    if (!core.nativeLineScanCriticalLabels || !core.nativeLineScanCritical) return null;
    return { labels: core.nativeLineScanCriticalLabels(), matches: core.nativeLineScanCritical };
  } catch {
    return null;
  }
}
