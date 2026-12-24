import { useEffect } from 'react';
import { useStore } from '../stores';
import { botOfBrowserPartition } from '../../shared/botBrowser';
import type { BotTab } from '../../shared/botPages';
import type { Workspace } from '../../shared/types';
import { getWorkspaceLeafPanes } from '../../shared/paneUtils';
import { BROWSER_NAVIGATE_EVENT, DEFAULT_BROWSER_URL, type BrowserNavigateDetail } from '../utils/browserPane';

/** Every tab in a bot's own profile, in all workspaces, stashed panes included. */
export function botTabsOf(workspaces: readonly Workspace[]): BotTab[] {
  return workspaces.flatMap((ws) => getWorkspaceLeafPanes(ws).flatMap((pane) => pane.surfaces
    .filter((s) => s.surfaceType === 'browser' && !!s.browserPartition && !!botOfBrowserPartition(s.browserPartition))
    .map((s) => ({ surfaceId: s.id, workspaceId: ws.id, partition: s.browserPartition as string, url: s.browserUrl || DEFAULT_BROWSER_URL }))));
}

/**
 * Main makes the pages of bots' tabs (main/browser-session/BotPages.ts); the
 * window keeps the tabs. Mounted once, always on: tells main which there are,
 * passes a new address on, and stores the address a page is at. Not in the
 * tab's own panel, which is mounted only while its workspace is.
 */
export function useBotPages(sessionLoaded: boolean): void {
  useEffect(() => {
    // Before the saved session is back the store has no bot tabs, and main would close every page.
    if (!sessionLoaded) return;
    const api = window.electronAPI?.browser?.botPages;
    if (!api) return;
    let told = '';
    const tell = (workspaces: readonly Workspace[]) => {
      const tabs = botTabsOf(workspaces);
      const now = JSON.stringify(tabs);
      if (now === told) return;
      told = now;
      void api.sync(tabs);
    };
    tell(useStore.getState().workspaces);
    const offStore = useStore.subscribe((s, before) => { if (s.workspaces !== before.workspaces) tell(s.workspaces); });
    const offChanged = api.onChanged(({ surfaceId, url }) => useStore.getState().updateBrowserUrl(surfaceId, url));
    const onNavigate = (e: Event) => {
      const detail = (e as CustomEvent<BrowserNavigateDetail>).detail;
      if (detail && botTabsOf(useStore.getState().workspaces).some((t) => t.surfaceId === detail.surfaceId)) void api.navigate(detail.surfaceId, detail.url);
    };
    document.addEventListener(BROWSER_NAVIGATE_EVENT, onNavigate);
    return () => {
      offStore();
      offChanged();
      document.removeEventListener(BROWSER_NAVIGATE_EVENT, onNavigate);
    };
  }, [sessionLoaded]);
}
