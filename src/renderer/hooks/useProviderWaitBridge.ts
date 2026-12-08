import { useEffect } from 'react';
import { useStore } from '../stores';

// The single owner of the `providerWait` IPC subscription, mounted once in
// AppLayout. Hydrates the slice from `list()` on mount and on every
// `daemon:connected`, then follows `onChanged`.
export function useProviderWaitBridge(): void {
  useEffect(() => {
    const api = window.electronAPI?.providerWait;
    if (!api) return; // older preload bundles do not expose this channel

    const hydrate = () => {
      void api.list().then((waits) => {
        useStore.getState().hydrateProviderWaits(Array.isArray(waits) ? waits : []);
      }).catch(() => { /* best-effort — the next daemon:connected retries */ });
    };
    hydrate();
    const offConnected = window.electronAPI.daemon?.onConnected?.(hydrate);
    const offChanged = api.onChanged(({ ptyId, wait }) => {
      useStore.getState().setProviderWait(ptyId, wait);
    });
    return () => {
      offConnected?.();
      offChanged();
    };
  }, []);
}
