/** ElementHandle and Locator both satisfy this. */
interface ScrollTarget {
  evaluate?(fn: (node: Element) => void): Promise<unknown>;
}

/**
 * Bring an element inside an iframe into view without waiting for a frame.
 *
 * Chrome draws no frames for a cross-site iframe that is off screen, and
 * Playwright's `scrollIntoViewIfNeeded` and element `screenshot` wait for an
 * animation frame there BEFORE they scroll: nothing scrolls, and they run out
 * their whole timeout (30 s). The DOM scroll needs no frame, also moves the
 * outer pages, and once the iframe is on screen its frames run again. Call it
 * before the Playwright call, which still does the exact positioning.
 *
 * A top-document element is left alone. Best effort: a failure here is
 * reported by the Playwright call that follows.
 */
export async function scrollFrameTarget(el: ScrollTarget): Promise<void> {
  await el
    .evaluate?.((node) => {
      if (window === window.top) return;
      (node as Element & { scrollIntoViewIfNeeded?: () => void }).scrollIntoViewIfNeeded?.();
    })
    .catch(() => undefined);
}
