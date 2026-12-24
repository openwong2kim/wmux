// What every page of the in-app browser is held to, however it was made.
//
// Today a page is always a <webview>, and Electron's own events say when one is
// attached or created. A page main makes itself fires neither, so the rules are
// here, for whoever makes a page to call: guestPreferences before it exists,
// applyGuestRules once it does. Permissions and downloads hang on the page's
// session (botBrowserSession.ts, mediaPermission.ts), not on this.

import { BrowserWindow, type WebContents, type WebPreferences } from 'electron';
import { pageZoomKey, stepPageZoom } from '../../shared/browserZoom';
import { spellcheckEnabled } from '../spellcheckSetting';
import { guardBotBrowserPartition } from './botBrowserSession';
import { isPageKey } from './pageTyping';

/** The preferences a page in `partition` must have, or null: it must not be made. */
export function guestPreferences(partition: unknown): WebPreferences | null {
  if (!guardBotBrowserPartition(partition)) return null;
  return {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    // Ensure web security (same-origin policy) is not accidentally disabled
    webSecurity: true,
    // Settings › Spell check, for the built-in browser's pages too.
    spellcheck: spellcheckEnabled(),
    // A previewed HTML page (main/preview/previewHtml.ts) is untrusted: it may
    // not spam alert()/confirm() modals over the app.
    ...(typeof partition === 'string' && partition.startsWith('preview-html') && { disableDialogs: true }),
  };
}

/** Popups and page zoom. Not for the HTML preview's pages, which keep their own policy. */
export function applyGuestRules(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void contents.loadURL(url);
    }
    return { action: 'deny' };
  });
  // Cmd/Ctrl + = / - / 0 inside the page zoom the page (browserZoom.ts).
  // A key wmux itself gives the page is the page's (pageTyping.ts).
  contents.on('before-input-event', (event, input) => {
    if (isPageKey(contents)) return;
    const step = pageZoomKey(input, process.platform);
    if (!step) return;
    event.preventDefault();
    contents.setZoomFactor(stepPageZoom(contents.getZoomFactor(), step));
  });
}

const ownSize = new WeakMap<WebContents, { width: number; height: number }>();

/** Notes the size of a page main made itself: no element in the window has it. */
export function setOwnSize(page: WebContents, size: { width: number; height: number }): void {
  ownSize.set(page, size);
}

export function ownSizeOf(page: WebContents): { width: number; height: number } | undefined {
  return ownSize.get(page);
}

/** The window a page is shown in. */
export function hostWindowOf(page: WebContents): BrowserWindow | null {
  const host = page.hostWebContents;
  if (!host || host.isDestroyed()) return null;
  return BrowserWindow.fromWebContents(host);
}
