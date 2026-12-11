import { useEffect } from 'react';
import { useStore } from '../stores';

// The single owner of the `heldDeliveries` IPC subscription, mounted once in
// AppLayout. Hydrates the slice from `list()` on mount and on every
// `daemon:connected`, then follows `onChanged` (the whole list each time).
export function useHeldDeliveryBridge(): void {
  useEffect(() => {
    const api = window.electronAPI?.heldDeliveries;
    if (!api) return; // older preload bundles do not expose this channel

    // A push that lands while a list() is out is newer than that list.
    let seq = 0;
    const hydrate = () => {
      // A newer list or push supersedes this one.
      const begin = ++seq;
      void api.list().then((counts) => {
        if (seq === begin) useStore.getState().setHeldDeliveries(Array.isArray(counts) ? counts : []);
      }).catch(() => { /* best-effort — the next daemon:connected retries */ });
    };
    hydrate();
    const offConnected = window.electronAPI.daemon?.onConnected?.(hydrate);
    const offChanged = api.onChanged((counts) => {
      seq++;
      useStore.getState().setHeldDeliveries(Array.isArray(counts) ? counts : []);
    });
    return () => {
      // A list still out must not land after unmount.
      seq++;
      offConnected?.();
      offChanged();
    };
  }, []);
}
