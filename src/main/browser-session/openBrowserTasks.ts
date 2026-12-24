// The workspaces whose bot browser task is open, for the window: it keeps a
// bot's unseen tab drawn only for those (renderer/utils/unseenLive.ts).
import { BROWSER_PRESET } from '../../shared/botBrowser';
import type { LedgerEntry } from '../../shared/ledger';

export function openBrowserTaskWorkspaces(open: readonly Pick<LedgerEntry, 'taskWorkspaceId' | 'dispatch'>[]): string[] {
  return open.filter((r) => r.dispatch?.preset === BROWSER_PRESET).map((r) => r.taskWorkspaceId);
}

let changed: () => void = () => undefined;

/** main/index.ts sends the window the list. */
export function onBrowserTasksChanged(fn: () => void): void {
  changed = fn;
}

/** For a change the ledger sends no event for (a worker's new workspace). */
export function browserTasksChanged(): void {
  changed();
}
