// A device preset whose pixel ratio differs from the display's gives every
// cross-site iframe the wrong size, on Chrome versions between 153 and 159 and
// later: a 500 px wide frame reports 333 px at ratio 3 on a 2x display, and
// 1000 px at ratio 1. Taps then land on other elements, targets cannot be
// scrolled to, and element screenshots show another part of the frame. With
// the display's own ratio Chrome corrects the frame at once.

import type { ElementHandle, Locator, Page } from 'playwright-core';
import { taggedFailure } from './resultTrailer';
import { confirmDisplayPixelRatio, emulatedPixelRatio, useDisplayPixelRatio } from './ua-emulation';

/** Most a look at the frames may take: one whose main thread hangs never answers. */
const CHECK_BOUND_MS = 2_000;
/** Most the frame gets to report its real size after the switch. */
const SETTLE_BOUND_MS = 1_000;

type FrameState = 'none' | 'sized right' | 'sized wrong';

/** Whether `handle` is in a cross-site iframe, and whether that one reports the size it is drawn at. */
async function crossSiteFrame(handle: ElementHandle): Promise<FrameState> {
  let state: FrameState = 'none';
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
      if (drawn === null) continue;
      state = 'sized right';
      // Beyond rounding. 0 is a frame that is not displayed.
      if (drawn > 0 && Math.abs((await frame.evaluate(() => innerWidth)) - drawn) > drawn * 0.05 + 1) return 'sized wrong';
    } finally {
      await owner.dispose().catch(() => undefined);
    }
  }
  return state;
}

/**
 * The same for either kind of target. 'none' when it fails: the action itself
 * reports that. Without an answer in time it counts as a cross-site iframe,
 * because a switch that was not needed does no harm and a missing one does.
 */
async function frameState(el: ElementHandle | Locator): Promise<FrameState> {
  const look = async (): Promise<FrameState> => {
    if ('ownerFrame' in el) return crossSiteFrame(el);
    const handle = await el.elementHandle({ timeout: CHECK_BOUND_MS });
    if (!handle) return 'none';
    try {
      return await crossSiteFrame(handle);
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<FrameState>((resolve) => {
    timer = setTimeout(() => resolve('sized right'), CHECK_BOUND_MS);
  });
  try {
    return await Promise.race([look().catch(() => 'none' as const), bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Before an action on `el` while a device preset is on: when `el` is in a
 * cross-site iframe and the preset's pixel ratio is not the display's, switch
 * the preset to the display's.
 *
 * Do not ask the frame first whether its size is wrong. In 2 of 60 cases it
 * still reported the right one after the preset was set, once for over half a
 * second, and took the wrong one later: between the question and the tap,
 * which then pressed another element. An older Chrome that sizes the frame
 * right gets a switch it did not need, which does no harm.
 *
 * Returns the line that tells the caller, or '' when nothing was switched.
 * Throws, before any input, when the frame keeps the wrong size.
 */
export async function matchPresetFrame(page: Page, el: ElementHandle | Locator): Promise<string> {
  const emulated = emulatedPixelRatio(page);
  if (!emulated) return '';
  if ((await frameState(el)) === 'none') return '';
  await useDisplayPixelRatio(page);
  const deadline = Date.now() + SETTLE_BOUND_MS;
  while ((await frameState(el)) === 'sized wrong') {
    if (Date.now() > deadline) {
      throw taggedFailure(
        'not_supported',
        'This element is in a cross-site iframe that Chrome gives the wrong size under the device preset, ' +
          'so input could land on another element. Reset the preset (browser_emulate device:null), ' +
          'open the page in a new tab and try again.',
        'none',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  confirmDisplayPixelRatio(page);
  const now = await page.evaluate(() => devicePixelRatio).catch(() => emulated.display);
  return (
    `\nnote: the device preset's pixel ratio was switched from ${emulated.ratio} to ${now ?? 'the display\'s own'}. ` +
    `At ${emulated.ratio}, which is not the display's ratio, Chrome can give a cross-site iframe the wrong size and input there ` +
    'lands on other elements. It stays switched, in every tab, until the preset is set again or reset.'
  );
}
