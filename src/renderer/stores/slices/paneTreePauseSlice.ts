// Paused pane trees — renderer mirror of the daemon's paused panes
// (shared/paneTreeUsage), keyed by ptyId, with the size main last saw of each
// tree. Such a pane shows the Paused chip in its tab strip and "Paused" as its
// sidebar row's trailer.
//
// TRANSIENT: never enters buildSessionData. Hydrated from `paneTree.list()` on
// mount + every `daemon:connected`, then kept live by `paneTree.onChanged`
// (usePaneTreePauseBridge).

import type { StateCreator } from 'zustand';
import type { StoreState } from '../index';
import { formatMemoryBytes } from '../../../shared/machineHealth';
import type { PaneTreePausedInfo } from '../../../shared/paneTreeUsage';

/** The chip's words after "Paused": the tree's size when main saw it, else nothing. */
export function pausedChipSize(info: PaneTreePausedInfo): string | null {
  return typeof info.bytes === 'number' && info.bytes > 0 ? formatMemoryBytes(info.bytes) : null;
}

export interface PaneTreePauseSlice {
  /** Pauses by ptyId. Absent key = the pane's tree is not paused. */
  paneTreePaused: Record<string, PaneTreePausedInfo>;
  /** Set or replace one pane's pause; `null` clears it. */
  setPaneTreePaused: (ptyId: string, info: PaneTreePausedInfo | null) => void;
  /** Replace the whole map from a `list()` snapshot (drops stale ptyIds),
   *  except the panes in `keep`, changed since the list was asked for. */
  hydratePaneTreePaused: (entries: ReadonlyArray<{ ptyId: string; paused: PaneTreePausedInfo }>, keep?: ReadonlySet<string>) => void;
}

export const createPaneTreePauseSlice: StateCreator<
  StoreState,
  [['zustand/immer', never]],
  [],
  PaneTreePauseSlice
> = (set) => ({
  paneTreePaused: {},

  setPaneTreePaused: (ptyId, info) => set((draft: StoreState) => {
    if (info) draft.paneTreePaused[ptyId] = info;
    else if (draft.paneTreePaused[ptyId]) delete draft.paneTreePaused[ptyId];
  }),

  hydratePaneTreePaused: (entries, keep) => set((draft: StoreState) => {
    const next: Record<string, PaneTreePausedInfo> = {};
    for (const entry of entries) {
      if (entry && typeof entry.ptyId === 'string' && !keep?.has(entry.ptyId) && entry.paused && typeof entry.paused.at === 'number') next[entry.ptyId] = entry.paused;
    }
    for (const id of keep ?? []) {
      const current = draft.paneTreePaused[id];
      if (current) next[id] = current;
    }
    draft.paneTreePaused = next;
  }),
});
