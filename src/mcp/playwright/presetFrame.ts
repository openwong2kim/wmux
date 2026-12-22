// A device preset whose pixel ratio differs from the display's gives every
// cross-site iframe the wrong size, on Chrome versions between 153 and 159 and
// later: a 500 px wide frame reports 333 px at ratio 3 on a 2x display, and
// 1000 px at ratio 1. Chrome refuses the override on the frame itself, so it
// cannot be corrected here. Measured on Chrome 159:
//
// - a touch can land on another element (a mouse click lands right);
// - a frame that takes itself for larger never scrolls to what is below its
//   real fold, so that target cannot be reached;
// - in a frame that takes itself for smaller, an element screenshot shows
//   another part of it.

import type { ElementHandle, Locator, Page } from 'playwright-core';
import { taggedFailure } from './resultTrailer';
import { hasUserAgentEmulation } from './ua-emulation';
import { visibleMiddle } from './visibleBox';

/** Most the check may take: a frame whose main thread hangs never answers. */
const CHECK_BOUND_MS = 2_000;

/** 'cut': takes itself for larger, and cannot show the whole target. */
export type FrameFit = 'right' | 'smaller' | 'larger' | 'cut';

export const presetFrameTouchNote = (gesture: 'click' | 'drag') =>
  ` (mouse ${gesture} — the device preset's pixel ratio gives this iframe the wrong size, and a touch could press another element)`;

export const PRESET_FRAME_SHOT_NOTE =
  'This picture may show another part of the iframe: the device preset\'s pixel ratio differs from the display\'s, and Chrome gives a cross-site iframe the wrong size then. Reset the preset (browser_emulate device:null) for a picture of the element.';

/** How the cross-site iframes around `handle` take their own size. */
async function frameFit(handle: ElementHandle): Promise<FrameFit> {
  for (let frame = await handle.ownerFrame(); frame?.parentFrame(); frame = frame.parentFrame()) {
    const owner = await frame.frameElement();
    try {
      const drawn = await owner.evaluate((node) => {
        const iframe = node as HTMLIFrameElement;
        // A same-origin frame shares the page's renderer and is sized right.
        if (iframe.contentDocument) return null;
        const style = getComputedStyle(iframe);
        return iframe.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      });
      if (!drawn) continue;
      const own = await frame.evaluate(() => innerWidth);
      // Beyond rounding.
      if (own < drawn * 0.95 - 1) return 'smaller';
      if (own > drawn * 1.05 + 1) return 'larger';
    } finally {
      await owner.dispose().catch(() => undefined);
    }
  }
  return 'right';
}

/** `middle`: the action aims at the middle of the target. `any`: a visible edge is enough. */
type Needs = 'middle' | 'any';

/** What shows of the target, or null when that is not enough for the action. */
async function showing(handle: ElementHandle, needs: Needs): Promise<FrameFit | null> {
  const shown = await visibleMiddle(handle);
  if (!shown || (needs === 'middle' && !shown.middle)) return null;
  return shown.whole ? 'larger' : 'cut';
}

/**
 * Bring the target to its frame's top edge, the one place the frame's idea of
 * its size and its real size share. `alone` moves only that document; otherwise
 * scrollers inside it and the pages around it follow. Instant: a page's smooth
 * scrolling would still be under way at the next measurement.
 */
async function scrollToTop(handle: ElementHandle, alone: boolean): Promise<void> {
  await handle.evaluate((node, only) => {
    const element = node as Element;
    if (only) window.scrollBy({ top: element.getBoundingClientRect().top, behavior: 'instant' });
    else element.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
  }, alone);
}

/** 'unreachable': the frame takes itself for larger and cannot scroll to the target. */
async function fitOf(el: ElementHandle | Locator, needs: Needs): Promise<FrameFit | 'unreachable'> {
  const handle = 'ownerFrame' in el ? el : await el.elementHandle();
  if (!handle) return 'right';
  try {
    const fit = await frameFit(handle);
    if (fit !== 'larger') return fit;
    const now = await showing(handle, needs);
    if (now) return now;
    // No box at all is not this: a hidden element gets its usual error.
    const box = await handle.boundingBox();
    if (!box?.width || !box.height) return fit;
    for (const alone of [true, false]) {
      await scrollToTop(handle, alone);
      const then = await showing(handle, needs);
      if (then) return then;
    }
    return 'unreachable';
  } finally {
    if (handle !== el) await handle.dispose().catch(() => undefined);
  }
}

/** Whether both ends of a drag show at once, in the window too. */
async function bothShow(page: Page, ends: readonly ElementHandle[]): Promise<boolean> {
  const window = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  for (const end of ends) {
    const middle = (await visibleMiddle(end))?.middle;
    if (!middle || middle.x < 0 || middle.y < 0 || middle.x > window.width || middle.y > window.height) return false;
  }
  return true;
}

async function bringBoth(page: Page, ends: readonly ElementHandle[]): Promise<boolean> {
  if (await bothShow(page, ends)) return true;
  // With the upper end at the top, the most below it shows; which one is upper
  // is found by trying.
  for (const alone of [true, false]) {
    for (const end of ends) {
      await scrollToTop(end, alone);
      if (await bothShow(page, ends)) return true;
    }
  }
  return false;
}

function unreachable(page: Page, what: string): Error {
  // A viewport Playwright holds (browser_resize under a preset leaves one)
  // keeps its own pixel ratio after a reset; only a new tab is free of it.
  const wayOut = page.viewportSize()
    ? 'Reset the preset (browser_emulate device:null) and open the page in a new tab.'
    : 'Reset the preset (browser_emulate device:null) and try again.';
  return taggedFailure(
    'element_not_visible',
    `${what}: the emulated pixel ratio (a device preset's) differs from the display's, ` +
      `and Chrome gives a cross-site iframe the wrong size then. ${wayOut}`,
    'none',
  );
}

/** Whether something on `page` may emulate a pixel ratio of its own. */
function ratioEmulated(page: Page): boolean {
  try {
    return hasUserAgentEmulation(page.context()) || page.viewportSize() !== null;
  } catch {
    return false;
  }
}

/** `check`, or `fallback` when it fails or gets no answer: the action itself then reports. */
async function bounded<T>(check: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), CHECK_BOUND_MS);
  });
  try {
    return await Promise.race([check.catch(() => fallback), bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check a target before anything is sent to it while a pixel ratio is emulated.
 *
 * Returns how its iframe is sized, for the callers that can work around it.
 * Throws when the frame cannot scroll to the target, instead of letting the
 * action wait out its timeout. Costs nothing on a page that emulates none.
 */
export async function checkPresetFrame(
  page: Page,
  el: ElementHandle | Locator,
  needs: Needs = 'middle',
): Promise<FrameFit> {
  if (!ratioEmulated(page)) return 'right';
  const fit = await bounded<FrameFit | 'unreachable'>(fitOf(el, needs), 'right');
  if (fit !== 'unreachable') return fit;
  throw unreachable(page, 'This element is below the visible part of its iframe, and the iframe cannot scroll to it');
}

/** The same for both ends of a drag, which have to show at the same time. */
export async function checkPresetDrag(page: Page, source: ElementHandle, target: ElementHandle): Promise<FrameFit> {
  const from = await checkPresetFrame(page, source);
  const to = await checkPresetFrame(page, target);
  // Reaching one end may have scrolled the other away.
  const scrolled = [from, to].some((fit) => fit === 'larger' || fit === 'cut');
  if (scrolled && !(await bounded(bringBoth(page, [source, target]), true))) {
    throw unreachable(page, 'The two ends of this drag do not show at the same time');
  }
  return from === 'right' ? to : from;
}
