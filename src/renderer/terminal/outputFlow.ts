/**
 * The renderer's half of the live output count (main's half, and why there is
 * one: main/ipc/handlers/rendererOutputFlow.ts): what each pane received, and
 * the acknowledgement of what it is done with.
 *
 * Done means parsed for a pane on screen. Everything else is done on receipt:
 * a hidden pane's output is kept without being parsed (terminalOutputScheduler),
 * a resync holds it aside, and output no pane listens for goes nowhere. Holding
 * the program back for any of those would stop a build because nobody watches it.
 * So output counts as done unless the pane takes it with `track`.
 */

/** Finished chars gathered before one acknowledgement goes out. Typing never
 *  reaches it, so an echo costs no message. Less than main's OUTPUT_RESUME_CHARS. */
export const OUTPUT_ACK_CHARS = 64 * 1024;

interface PaneFlow {
  /** Received and not finished with. */
  open: number;
  /** Finished with, not acknowledged yet. */
  done: number;
  /** Terminal writes whose parse callback has not come. */
  writes: number;
  /** The output being delivered now was taken by a pane that will parse it. */
  tracked: boolean;
}

const panes = new Map<string, PaneFlow>();
let sendAck: ((ptyId: string, chars: number) => void) | null = null;

/** Called once per page, before any output arrives. `send` is absent where
 *  there is no main process to tell (the browser terminal, an old preload). */
export function startOutputFlow(send: ((ptyId: string, chars: number) => void) | undefined): void {
  panes.clear();
  sendAck = send ?? null;
  // Zero chars for no pane: this page acknowledges, and starts from nothing.
  sendAck?.('', 0);
}

function finish(ptyId: string, pane: PaneFlow, chars: number): void {
  const done = Math.min(chars, pane.open);
  pane.open -= done;
  pane.done += done;
  if (pane.done < OUTPUT_ACK_CHARS) return;
  const ack = pane.done;
  pane.done = 0;
  sendAck?.(ptyId, ack);
}

/** Deliver one frame of live output, and finish it on the spot unless its pane took it. */
export function deliverCounted(ptyId: string, chars: number, deliver: () => void): void {
  if (!sendAck) { deliver(); return; }
  let pane = panes.get(ptyId);
  if (!pane) {
    pane = { open: 0, done: 0, writes: 0, tracked: false };
    panes.set(ptyId, pane);
  }
  pane.open += chars;
  pane.tracked = false;
  try {
    deliver();
  } finally {
    // Whatever the pane still had open goes with it: a pane that was just
    // hidden keeps the output it had queued, unparsed.
    if (!pane.tracked) finish(ptyId, pane, pane.open);
  }
}

/** The pane on screen will parse the output being delivered. */
export function trackOutput(ptyId: string): void {
  const pane = panes.get(ptyId);
  if (pane) pane.tracked = true;
}

/** Some of the pane's output was handed to its terminal. */
export function outputWritten(ptyId: string): void {
  const pane = panes.get(ptyId);
  if (pane) pane.writes += 1;
}

/** The terminal parsed one write of `chars`. `queueEmpty`: nothing of this pane waits to be handed over. */
export function outputParsed(ptyId: string, chars: number, queueEmpty: boolean): void {
  const pane = panes.get(ptyId);
  if (!pane) return;
  pane.writes = Math.max(0, pane.writes - 1);
  // Caught up: the count starts from zero, whatever was added to or held out
  // of the stream on its way to the terminal.
  finish(ptyId, pane, queueEmpty && pane.writes === 0 ? pane.open : chars);
}

/** Nothing more of what the pane received will be parsed (hidden, discarded, unmounted). */
export function settleOutput(ptyId: string): void {
  const pane = panes.get(ptyId);
  if (pane) finish(ptyId, pane, pane.open);
}

/** Nobody sees the window: every pane as with `settleOutput`. */
export function settleAllOutput(): void {
  for (const ptyId of panes.keys()) settleOutput(ptyId);
}

/** The pty is gone from this page. */
export function forgetOutput(ptyId: string): void {
  settleOutput(ptyId);
  panes.delete(ptyId);
}

export function __resetOutputFlowForTests(): void {
  panes.clear();
  sendAck = null;
}
