import { useSyncExternalStore } from 'react';

// The renderer's copy of main's list: the workspaces whose bot browser task is
// open. One subscription, installed by the first reader, as for the per-tab
// agent control (useBrowserAgentControl.ts).

let open: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let installed = false;

function set(ids: readonly string[]): void {
  open = new Set(ids);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const api = window.electronAPI?.browser;
  if (!installed && api?.onOpenBotTasks) {
    installed = true;
    // A push that lands before the first answer is newer than it.
    let pushed = false;
    api.onOpenBotTasks((ids) => { pushed = true; set(ids); });
    void api.openBotTasks().then((ids) => { if (!pushed) set(ids); }).catch(() => { /* the pushes still arrive */ });
  }
  return () => { listeners.delete(listener); };
}

export function useOpenBrowserTasks(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => open);
}

export function useBrowserTaskOpen(workspaceId: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => workspaceId !== undefined && open.has(workspaceId));
}

/** Tests only. */
export function __setOpenBrowserTasksForTesting(ids: readonly string[]): void {
  set(ids);
}
