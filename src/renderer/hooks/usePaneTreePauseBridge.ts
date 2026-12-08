import { useEffect } from 'react';
import { useStore } from '../stores';

// The single owner of the `paneTree` IPC subscription, mounted once in
// AppLayout. Hydrates the slice from `list()` on mount and on every
// `daemon:connected`, then follows `onChanged`.
export function usePaneTreePauseBridge(): void {
  useEffect(() => {
    const api = window.electronAPI?.paneTree;
    if (!api) return; // older preload bundles do not expose this channel

    // Panes changed by an event while a list() was out keep that event's state.
    let seq = 0;
    const changedAt = new Map<string, number>();
    const hydrate = () => {
      const begin = seq;
      void api.list().then((entries) => {
        const keep = new Set([...changedAt].filter(([, at]) => at > begin).map(([id]) => id));
        useStore.getState().hydratePaneTreePaused(Array.isArray(entries) ? entries : [], keep);
      }).catch(() => { /* best-effort — the next daemon:connected retries */ });
    };
    hydrate();
    const offConnected = window.electronAPI.daemon?.onConnected?.(hydrate);
    const offChanged = api.onChanged(({ ptyId, paused }) => {
      changedAt.set(ptyId, ++seq);
      useStore.getState().setPaneTreePaused(ptyId, paused);
    });
    return () => {
      offConnected?.();
      offChanged();
    };
  }, []);
}
