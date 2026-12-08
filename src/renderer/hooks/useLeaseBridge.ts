import { useEffect } from 'react';
import { useStore } from '../stores';

// ─── Lease bridge ────────────────────────────────────────────────────────────
//
// The single owner of the `leases` IPC subscription, mounted once in
// AppLayout. Hydrates the slice from `list()` on mount and on every
// `daemon:connected` (a restarted daemon starts with an empty table), then
// follows `onChanged`. Display only: nothing here claims or releases a lease.

export function useLeaseBridge(): void {
  useEffect(() => {
    const api = window.electronAPI?.leases;
    if (!api) return; // older preload bundles do not expose this channel
    // Names changed by an event while a list() was out keep that event's state.
    let seq = 0;
    const changedAt = new Map<string, number>();
    const hydrate = () => {
      const begin = seq;
      void api.list().then((rows) => {
        const keep = new Set([...changedAt].filter(([, at]) => at > begin).map(([name]) => name));
        useStore.getState().hydrateLeases(Array.isArray(rows) ? rows : [], keep);
      }).catch(() => { /* best-effort — the next daemon:connected retries */ });
    };
    hydrate();
    const offConnected = window.electronAPI.daemon?.onConnected?.(hydrate);
    const offChanged = api.onChanged(({ name, row }) => {
      changedAt.set(name, ++seq);
      useStore.getState().setLease(name, row);
    });
    return () => {
      offConnected?.();
      offChanged();
    };
  }, []);
}
