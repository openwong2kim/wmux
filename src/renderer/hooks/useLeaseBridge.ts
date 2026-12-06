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
    const hydrate = () => {
      void api.list().then((rows) => {
        useStore.getState().hydrateLeases(Array.isArray(rows) ? rows : []);
      }).catch(() => { /* best-effort — the next daemon:connected retries */ });
    };
    hydrate();
    const offConnected = window.electronAPI.daemon?.onConnected?.(hydrate);
    const offChanged = api.onChanged(({ name, row }) => {
      useStore.getState().setLease(name, row);
    });
    return () => {
      offConnected?.();
      offChanged();
    };
  }, []);
}
