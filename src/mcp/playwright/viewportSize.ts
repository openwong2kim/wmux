import type { CDPSession, Page } from 'playwright-core';

type Size = { width: number; height: number };
type LooseSession = { send(method: string, params?: unknown): Promise<unknown> };

/** browser_resize's size per page. The session is kept: the override ends with it. */
const resized = new WeakMap<Page, { session: CDPSession; size: Size }>();

async function send(session: CDPSession, size: Size): Promise<void> {
  await (session as unknown as LooseSession).send('Emulation.setDeviceMetricsOverride', {
    ...size,
    deviceScaleFactor: 0,
    mobile: false,
  });
}

/**
 * Resize a page that follows its window, keeping the display's pixel ratio.
 *
 * Not `page.setViewportSize`: on a page reached over connectOverCDP Playwright
 * sends `deviceScaleFactor: 1`. On a 2x display that drops devicePixelRatio to
 * 1, and since a Chrome between 153 and 159 it also gives each cross-site
 * iframe a viewport twice its real size. The frame then takes content below
 * its fold for visible and never scrolls to it: clicks there fail and element
 * screenshots show something else. 0 means "the display's own", which is what
 * main's browser.resize sends. Playwright must not hold a size of its own
 * beside this one: it puts its factor back for every element screenshot.
 */
export async function resizeWindowPage(page: Page, size: Size): Promise<void> {
  const held = resized.get(page);
  if (held) {
    try {
      await send(held.session, size);
      held.size = size;
      return;
    } catch {
      // The session is gone (detached, or the page re-attached): open another.
      resized.delete(page);
      await held.session.detach().catch(() => undefined);
    }
  }
  const session = await page.context().newCDPSession(page);
  try {
    await send(session, size);
  } catch (error) {
    await session.detach().catch(() => undefined);
    throw error;
  }
  resized.set(page, { session, size });
}

/** After a device preset is cleared: put back the size it replaced, if any. */
export async function restoreResizedPage(page: Page): Promise<Size | null> {
  const size = resized.get(page)?.size;
  if (!size) return null;
  await resizeWindowPage(page, size);
  return size;
}
