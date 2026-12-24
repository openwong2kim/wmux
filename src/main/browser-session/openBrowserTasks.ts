// The workspaces whose bot browser task is open: a bot's page is kept only for
// those (BotPages.keepOnly).
import { BROWSER_PRESET } from '../../shared/botBrowser';
import type { LedgerEntry } from '../../shared/ledger';

export function openBrowserTaskWorkspaces(open: readonly Pick<LedgerEntry, 'taskWorkspaceId' | 'dispatch'>[]): string[] {
  return open.filter((r) => r.dispatch?.preset === BROWSER_PRESET).map((r) => r.taskWorkspaceId);
}

let changed: () => void = () => undefined;

/** main/index.ts lets the other pages go. */
export function onBrowserTasksChanged(fn: () => void): void {
  changed = fn;
}

/** For a change the ledger sends no event for (a worker's new workspace). */
export function browserTasksChanged(): void {
  changed();
}
