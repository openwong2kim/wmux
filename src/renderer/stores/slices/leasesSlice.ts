// Leases slice — renderer mirror of the daemon's named resource leases
// (shared/leases), keyed by name. Drives the holder marker on sidebar roster
// rows and Fleet rows, and the holds / waitingFor fields of fleet.triage.
//
// TRANSIENT: never enters buildSessionData. The daemon owns the table; this
// slice is hydrated from `leases.list()` on mount and on every
// `daemon:connected`, then kept live by `leases.onChanged` (useLeaseBridge).

import type { StateCreator } from 'zustand';
import type { StoreState } from '../index';
import type { LeaseRow } from '../../../shared/leases';

/** What one pane holds and waits for, by name (sorted). */
export interface PaneLeases {
  holds: string[];
  /** Names it waits for in a queue, or that are reserved for it. */
  waitingFor: string[];
}

const EMPTY: PaneLeases = Object.freeze({ holds: [], waitingFor: [] }) as PaneLeases;

/** ptyId → what that pane holds and waits for. Panes with neither are absent. */
export function leasesByPty(leases: Record<string, LeaseRow>): Record<string, PaneLeases> {
  const out: Record<string, PaneLeases> = {};
  const of = (ptyId: string): PaneLeases => (out[ptyId] ??= { holds: [], waitingFor: [] });
  for (const row of Object.values(leases)) {
    if (row.holder) of(row.holder.ptyId).holds.push(row.name);
    if (row.reservedFor) of(row.reservedFor.ptyId).waitingFor.push(row.name);
    for (const w of row.waiters) of(w.ptyId).waitingFor.push(row.name);
  }
  for (const p of Object.values(out)) {
    p.holds.sort();
    p.waitingFor.sort();
  }
  return out;
}

/** One pane's leases (a shared empty value when it has none). */
export function paneLeasesOf(byPty: Record<string, PaneLeases>, ptyIds: readonly (string | undefined)[]): PaneLeases {
  const found = ptyIds.map((id) => (id ? byPty[id] : undefined)).filter((p): p is PaneLeases => !!p);
  if (found.length === 0) return EMPTY;
  if (found.length === 1) return found[0];
  return {
    holds: [...new Set(found.flatMap((p) => p.holds))].sort(),
    waitingFor: [...new Set(found.flatMap((p) => p.waitingFor))].sort(),
  };
}

export interface LeasesSlice {
  /** Live leases by name. Absent key = nobody holds, reserves or waits for it. */
  leases: Record<string, LeaseRow>;
  /** Derived from `leases`, replaced only on a change, so selectors memoize on it. */
  leasesByPty: Record<string, PaneLeases>;
  /** Set or replace one name's row; `null` forgets the name. */
  setLease: (name: string, row: LeaseRow | null) => void;
  /** Replace the table from a `list()` snapshot. Names in `keep` changed by
   *  an event after the list was asked for and keep their current row (or
   *  stay absent). */
  hydrateLeases: (rows: readonly LeaseRow[], keep?: ReadonlySet<string>) => void;
}

export const createLeasesSlice: StateCreator<StoreState, [['zustand/immer', never]], [], LeasesSlice> = (set) => ({
  leases: {},
  leasesByPty: {},

  setLease: (name, row) => set((draft: StoreState) => {
    if (row) draft.leases[name] = row;
    else delete draft.leases[name];
    draft.leasesByPty = leasesByPty(draft.leases);
  }),

  hydrateLeases: (rows, keep) => set((draft: StoreState) => {
    const next: Record<string, LeaseRow> = {};
    for (const row of rows) if (row && typeof row.name === 'string' && !keep?.has(row.name)) next[row.name] = row;
    for (const name of keep ?? []) {
      const current = draft.leases[name];
      if (current) next[name] = current;
    }
    draft.leases = next;
    draft.leasesByPty = leasesByPty(next);
  }),
});
