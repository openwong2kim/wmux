import type { CDPSession, Page } from 'playwright-core';

type Size = { width: number; height: number };
type LooseSession = { send(method: string, params?: unknown): Promise<unknown> };

/**
 * browser_resize's size per page, and the session that holds it: the override
 * ends with its session. No session while something else sets the size.
 */
const resized = new WeakMap<Page, { size: Size; session: CDPSession | null }>();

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
  const held = resized.get(page)?.session;
  if (held) {
    try {
      await send(held, size);
      resized.set(page, { size, session: held });
      return;
    } catch {
      // The session is gone (detached, or the page re-attached): open another.
      await releaseResizedPage(page);
    }
  }
  const session = await page.context().newCDPSession(page);
  try {
    await send(session, size);
  } catch (error) {
    await session.detach().catch(() => undefined);
    throw error;
  }
  resized.set(page, { size, session });
}

/**
 * Stop holding the size, but remember it. For whoever sets the size next, a
 * device preset or Playwright: Chrome applies every session's override again
 * to a new document, so a held one would come back with the next reload.
 */
export async function releaseResizedPage(page: Page): Promise<void> {
  const entry = resized.get(page);
  if (!entry?.session) return;
  resized.set(page, { size: entry.size, session: null });
  await entry.session.detach().catch(() => undefined);
}

/** The size browser_resize last gave this page through `resizeWindowPage`, if any. */
export function resizedSize(page: Page): Size | undefined {
  return resized.get(page)?.size;
}

/** Put that size back after something else replaced it. */
export async function restoreResizedPage(page: Page): Promise<Size | null> {
  const size = resizedSize(page);
  if (!size) return null;
  await resizeWindowPage(page, size);
  return size;
}
