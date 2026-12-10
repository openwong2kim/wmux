// Settings › Git safety "Show pull request status". On unless the user turned
// it off: the renderer mirrors the saved choice here when the session loads
// and on every change (IPC.PR_STATUS_ENABLED). While off, PrStatusCache runs
// no `gh` at all, so wmux asks the repository's host nothing for it.

let enabled = true;

export function prStatusEnabled(): boolean {
  return enabled;
}

export function setPrStatusEnabled(on: boolean): void {
  enabled = on;
}
