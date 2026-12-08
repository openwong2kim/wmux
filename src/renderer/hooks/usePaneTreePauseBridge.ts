import { useEffect } from 'react';
import { useStore } from '../stores';

// The single owner of the `paneTree` IPC subscription, mounted once in
// AppLayout. Hydrates the slice from `list()` on mount and on every
// `daemon:connected`, then follows `onChanged`.
export function usePaneTreePauseBridge(): void {
  useEffect(() => {
    const api = window.electronAPI?.paneTree;
    if (!api) return; // older preload bundles do not expose this channel

    const hydrate = () => {
      void api.list().then((entries) => {
        useStore.getState().hydratePaneTreePaused(Array.isArray(entries) ? entries : []);
      }).catch(() => { /* best-effort — the next daemon:connected retries */ });
    };
    hydrate();
    const offConnected = window.electronAPI.daemon?.onConnected?.(hydrate);
    const offChanged = api.onChanged(({ ptyId, paused }) => {
      useStore.getState().setPaneTreePaused(ptyId, paused);
    });
    return () => {
      offConnected?.();
      offChanged();
    };
  }, []);
}
