// Provider-wait slice — renderer mirror of the daemon's Codex panes waiting on
// their provider (shared/providerWait), keyed by ptyId. Such a pane reads as
// "Waiting (provider)" in the sidebar, Fleet and its tab strip; nothing acts on it.
//
// TRANSIENT: never enters buildSessionData. Hydrated from `providerWait.list()`
// on mount + every `daemon:connected`, then kept live by
// `providerWait.onChanged` (useProviderWaitBridge).

import type { StateCreator } from 'zustand';
import type { StoreState } from '../index';
import type { AgentStatus } from '../../../shared/types';
import { getLeafPanes } from '../../../shared/paneUtils';
import type { PaneProviderWait } from '../../../shared/providerWait';

/** Whether any terminal surface of the workspace is waiting on its provider. */
export function workspaceHasProviderWaiting(
  state: Pick<StoreState, 'workspaces' | 'providerWaiting'>,
  workspaceId: string,
): boolean {
  // Optional-chained: partial test stores build without this map.
  if (!state.providerWaiting || Object.keys(state.providerWaiting).length === 0) return false;
  const ws = state.workspaces.find((w) => w.id === workspaceId);
  if (!ws) return false;
  return getLeafPanes(ws.rootPane).some((leaf) => leaf.surfaces.some((s) => !!s.ptyId && state.providerWaiting?.[s.ptyId] === true));
}

/**
 * Codex keeps its turn open and its timer running while it retries, so the
 * pane would read as running. While it waits on the provider it is not
 * working: the running claim drops to idle, and the row draws the waiting
 * clock. Louder statuses (a question, an error) keep their own.
 */
export function quietProviderWaitStatus(
  waiting: Record<string, true> | undefined,
  ptyId: string | undefined,
  status: AgentStatus,
): AgentStatus {
  return status === 'running' && !!ptyId && waiting?.[ptyId] === true ? 'idle' : status;
}

export interface ProviderWaitSlice {
  /** Waits by ptyId. Absent key = the pane is not waiting on its provider. */
  providerWaits: Record<string, PaneProviderWait>;
  /** ptyId → true while waiting; replaced only when its keys change, so
   *  selectors can memoize on it while the wait's try count moves. */
  providerWaiting: Record<string, true>;
  /** Set or replace one pane's wait; `null` clears it. */
  setProviderWait: (ptyId: string, wait: PaneProviderWait | null) => void;
  /** Replace the whole map from a `list()` snapshot (drops stale ptyIds). */
  hydrateProviderWaits: (waits: ReadonlyArray<{ ptyId: string; wait: PaneProviderWait }>) => void;
}

function waitingKeys(waits: Record<string, PaneProviderWait>, prev: Record<string, true>): Record<string, true> {
  const keys = Object.keys(waits);
  if (keys.length === Object.keys(prev).length && keys.every((k) => prev[k])) return prev;
  const out: Record<string, true> = {};
  for (const k of keys) out[k] = true;
  return out;
}

export const createProviderWaitSlice: StateCreator<
  StoreState,
  [['zustand/immer', never]],
  [],
  ProviderWaitSlice
> = (set) => ({
  providerWaits: {},
  providerWaiting: {},

  setProviderWait: (ptyId, wait) => set((draft: StoreState) => {
    if (wait) draft.providerWaits[ptyId] = wait;
    else if (draft.providerWaits[ptyId]) delete draft.providerWaits[ptyId];
    else return;
    const next = waitingKeys(draft.providerWaits, draft.providerWaiting);
    if (next !== draft.providerWaiting) draft.providerWaiting = next;
  }),

  hydrateProviderWaits: (waits) => set((draft: StoreState) => {
    const next: Record<string, PaneProviderWait> = {};
    for (const entry of waits) {
      if (entry && typeof entry.ptyId === 'string' && entry.wait) next[entry.ptyId] = entry.wait;
    }
    draft.providerWaits = next;
    const waiting = waitingKeys(next, draft.providerWaiting);
    if (waiting !== draft.providerWaiting) draft.providerWaiting = waiting;
  }),
});
