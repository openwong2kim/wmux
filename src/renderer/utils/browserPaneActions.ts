// ─── Browser-pane actions (store/DOM binder) ─────────────────────────────────
// Thin bindings of the pure browserPane.ts algorithm to the real zustand
// store, document CustomEvents and electronAPI. Kept separate so the pure
// module stays importable from node-env vitest. Do NOT import this file from
// tests.

import { useStore } from '../stores';
import { findSurfaceByPtyId } from './paneTraversal';
import {
  BROWSER_NAVIGATE_EVENT,
  DEFAULT_BROWSER_URL,
  isSafeBrowserUrl,
  openUrlInBrowserPaneImpl,
  resolveTerminalUrlAction,
  type BrowserNavigateDetail,
  type OpenUrlOptions,
  type OpenUrlResult,
} from './browserPane';
import { isPrivateBrowserPartition } from '../../shared/privateBrowser';
import { typedIntoRecently } from '../terminal/terminalTyping';

/**
 * #517 external backend: when the browser backend is 'external', every request
 * to open browser content — agent-driven OR user-driven (the pane button,
 * command palette, keyboard shortcut, sidebar port badge, terminal link) — is
 * delegated to the OS default browser instead of spawning an embedded webview.
 * Returns true when it delegated, so the caller must NOT create a pane. A
 * missing url opens the same homepage an empty builtin browser pane would have
 * shown (DEFAULT_BROWSER_URL), keeping the affordance meaningful.
 *
 * The backend value is main-owned; the renderer mirror (uiSlice.browserBackend)
 * is seeded synchronously at store-module load from main's persisted value
 * (readInitialBrowserBackend → getBackendSync), so it is already correct on the
 * first render — there is no async-hydration window in which an external-mode
 * open could leak an embedded webview.
 */
export function maybeDelegateExternalBrowser(url?: string): boolean {
  if (useStore.getState().browserBackend !== 'external') return false;
  void window.electronAPI?.shell?.openExternal(url ?? DEFAULT_BROWSER_URL);
  return true;
}

/** Open (or reuse) a browser pane showing `url`. See openUrlInBrowserPaneImpl. */
export function openUrlInBrowserPane(url?: string, opts: OpenUrlOptions = {}): OpenUrlResult {
  // External backend short-circuit: never mount a webview; hand the URL to the
  // OS browser. Reported as a successful open with no surface (surfaceId '')
  // so link/badge callers treat it as handled and don't fall back.
  // A private tab is never delegated: the OS browser cannot honour "private",
  // so it opens in the app's own webview whatever the backend.
  if (!isPrivateBrowserPartition(opts.partition) && maybeDelegateExternalBrowser(url)) {
    return { ok: true, surfaceId: '', paneId: '', url: url ?? DEFAULT_BROWSER_URL, reused: false };
  }
  return openUrlInBrowserPaneImpl(url, opts, {
    getState: () => useStore.getState(),
    dispatchNavigate: (detail: BrowserNavigateDetail) =>
      document.dispatchEvent(new CustomEvent<BrowserNavigateDetail>(BROWSER_NAVIGATE_EVENT, { detail })),
    typedIntoRecently: (ptyId) => typedIntoRecently(ptyId),
  });
}

/**
 * Route a URL clicked inside a terminal (web-links addon or the link context
 * menu). Smart policy: localhost → browser pane, everything else → system
 * browser; Ctrl/Cmd inverts. The owning workspace is resolved explicitly or
 * by ptyId reverse lookup — in multiview the clicked terminal may belong to a
 * non-active tile, where activeWorkspaceId would lie. `newTab` (Ctrl/Cmd+
 * Shift-click) opens any http(s) URL in a new tab of the browser pane (#2140).
 */
export function openTerminalUrl(
  url: string,
  opts: { modifierHeld?: boolean; newTab?: boolean; ptyId?: string; workspaceId?: string } = {},
): void {
  const newTab = opts.newTab === true && isSafeBrowserUrl(url);
  if (!newTab && resolveTerminalUrlAction(url, opts.modifierHeld === true) === 'external') {
    void window.electronAPI.shell.openExternal(url);
    return;
  }

  let workspaceId = opts.workspaceId;
  if (!workspaceId && opts.ptyId) {
    const state = useStore.getState();
    for (const ws of state.workspaces) {
      if (findSurfaceByPtyId(ws.rootPane, opts.ptyId)) {
        workspaceId = ws.id;
        break;
      }
    }
  }

  const result = openUrlInBrowserPane(url, { workspaceId, ...(newTab && { newTab }) });
  // pane-cap already surfaced its own toast; any other failure falls back to
  // the system browser so the click never dies silently.
  if (!result.ok && result.error !== 'pane-cap') {
    void window.electronAPI.shell.openExternal(url);
  }
}
