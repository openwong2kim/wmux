/**
 * #3123 — when the person last typed into each terminal, by pty. A work tab an
 * agent opens never moves the split's terminal column away from a terminal the
 * person is typing in. Keystrokes reach only the focused terminal, so a recent
 * key also says the keyboard focus is there.
 */

/** How long after a key the person still counts as typing in that terminal. */
export const TYPING_WINDOW_MS = 3_000;

const lastTypedAt = new Map<string, number>();

/** Record a real user keystroke in `ptyId`'s terminal (useTerminal's keystroke side effects). */
export function noteTypedInto(ptyId: string, at: number = Date.now()): void {
  if (ptyId) lastTypedAt.set(ptyId, at);
}

/** True when the person typed into `ptyId`'s terminal within TYPING_WINDOW_MS. */
export function typedIntoRecently(ptyId: string, at: number = Date.now()): boolean {
  const t = lastTypedAt.get(ptyId);
  return t !== undefined && at - t < TYPING_WINDOW_MS;
}
