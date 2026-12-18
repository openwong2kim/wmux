// Settings › Git safety "Show pull request status". On unless the user turned
// it off: the renderer mirrors the saved choice here when the session loads
// and on every change (IPC.PR_STATUS_ENABLED). While off, PrStatusCache runs
// no `gh` at all, so wmux asks the repository's host nothing for it.

let enabled = true;

export function prStatusEnabled(): boolean {
  return enabled;
}

const turnedOff = new Set<() => void>();

export function setPrStatusEnabled(on: boolean): void {
  const was = enabled;
  enabled = on;
  if (!was || on) return;
  for (const fn of [...turnedOff]) {
    try {
      fn();
    } catch {
      // one listener does not stop the others
    }
  }
}

/** Run `fn` each time the setting goes from on to off. Returns the unsubscribe. */
export function onPrStatusTurnedOff(fn: () => void): () => void {
  turnedOff.add(fn);
  return () => {
    turnedOff.delete(fn);
  };
}
