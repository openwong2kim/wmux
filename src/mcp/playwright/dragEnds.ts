// Where a drag between two elements starts and ends.
//
// A drag is raw input at two points, sent in one go: nothing scrolls on the way
// and nothing checks what is there. Off the screen, the points belong to
// whatever else is drawn at them, or to nothing.

import type { ElementHandle, Page } from 'playwright-core';
import { evaluateIsolated } from './isolated-eval';
import type { Box, Point } from './pointer-path';
import { taggedFailure } from './resultTrailer';
import { measure, visibleBox } from './visibleBox';

type Ends = [source: Point | null, target: Point | null];

/** Most a page gets to draw what was scrolled: a covered window draws nothing. */
const DRAW_BOUND_MS = 1_000;

export interface Size {
  width: number;
  height: number;
}

/** The viewport in CSS px, or null when neither Playwright nor the page can tell. */
export async function viewportSizeOf(page: Page): Promise<Size | null> {
  const viewport = (page as unknown as { viewportSize?: () => Size | null }).viewportSize?.();
  if (viewport) return viewport;
  const size = await evaluateIsolated(page, '[window.innerWidth, window.innerHeight]').catch(() => null);
  return Array.isArray(size) && typeof size[0] === 'number' && typeof size[1] === 'number'
    ? { width: size[0], height: size[1] }
    : null;
}

/** The middle of what shows of `el`, in main-frame viewport CSS px. */
async function middle(el: ElementHandle, viewport: Size | null): Promise<Point | null> {
  let box: Box | null = await visibleBox(el, new Map());
  if (!box) {
    // A line without width or an empty list has no visible part, yet it can be
    // grabbed or dropped on: what draws it is a pseudo-element, or its edge.
    box = await el.boundingBox();
    if (!box || (box.width > 0 && box.height > 0)) return null;
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const inside = point.x >= 0 && point.y >= 0 && point.x < (viewport?.width ?? Infinity) && point.y < (viewport?.height ?? Infinity);
    return inside ? point : null;
  }
  const left = Math.max(box.x, 0);
  const top = Math.max(box.y, 0);
  const right = Math.min(box.x + box.width, viewport?.width ?? Infinity);
  const bottom = Math.min(box.y + box.height, viewport?.height ?? Infinity);
  return right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null;
}

/** Scroll in the DOM, which also works in an iframe that draws no frames, then let the page draw. */
async function scrollTo(el: ElementHandle, block: 'center' | 'nearest'): Promise<void> {
  await el.evaluate((node, where) => {
    (node as Element).scrollIntoView({ block: where, inline: where, behavior: 'instant' });
  }, block);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, DRAW_BOUND_MS);
  });
  const drawn = el
    .evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    .catch(() => undefined);
  await Promise.race([drawn, bound]);
  clearTimeout(timer);
}

/** Whether something else is drawn over `el` at `point`, in its own document or in a page around it. */
async function covered(el: ElementHandle, point: Point): Promise<boolean> {
  // Not boundingBox(): for a cross-site iframe it leaves out border, padding and scale.
  const place = await measure(el, new Map(), false);
  if (!place) return false; // without a size there is nothing to cover
  const free = await el.evaluate(
    (node, at) => {
      const up = (n: Node): Node | null =>
        n instanceof ShadowRoot ? n.host : (n instanceof Element && n.assignedSlot) || n.parentNode;
      const within = (inner: Node | null, outer: Node) => {
        let n = inner;
        while (n && n !== outer) n = up(n);
        return n === outer;
      };
      const html = node as HTMLElement;
      const rect = html.getBoundingClientRect();
      const sx = html.offsetWidth ? rect.width / html.offsetWidth : 1;
      const sy = html.offsetHeight ? rect.height / html.offsetHeight : 1;
      const hit = (node.getRootNode() as Document | ShadowRoot).elementFromPoint(rect.left + at.x * sx, rect.top + at.y * sy);
      // A container of the element counts too: it gets the input of a label
      // that lets the pointer through.
      return !!hit && (within(hit, node) || within(node, hit));
    },
    { x: (point.x - place.origin.x) / place.scale.x, y: (point.y - place.origin.y) / place.scale.y },
  );
  if (!free) return true;
  const frame = await el.ownerFrame();
  if (!frame?.parentFrame()) return false;
  const owner = await frame.frameElement();
  try {
    return await covered(owner, point);
  } finally {
    await owner.dispose().catch(() => undefined);
  }
}

/**
 * The two points of a drag from `source` to `target`. Ends that already show
 * are taken where they are. Otherwise the source is brought into view, then the
 * target with as little scrolling as it takes, so that both show if they fit.
 * Throws, before any input, when they do not, or when something covers an end
 * where the scrolling left it.
 */
export async function dragEnds(
  page: Page,
  source: ElementHandle,
  target: ElementHandle,
): Promise<[Point, Point]> {
  const viewport = await viewportSizeOf(page);
  const look = async (): Promise<Ends> => [await middle(source, viewport), await middle(target, viewport)];
  let [from, to] = await look();
  if (from && to) return [from, to];

  await scrollTo(source, 'center');
  [from, to] = await look();
  if (from && !to) {
    await scrollTo(target, 'nearest');
    [from, to] = await look();
    // A target larger than the view scrolls further than it has to: come back
    // until the source shows again.
    if (!from) {
      await scrollTo(source, 'nearest');
      [from, to] = await look();
    }
  }
  if (!from || !to) {
    throw taggedFailure(
      'element_not_visible',
      'The drag was not started: its source and target do not show on the screen at the same time' +
        `${from || to ? ` (the ${from ? 'target' : 'source'} is out of view)` : ''}. ` +
        'Make the window larger with browser_resize, or move the element another way, such as cut and paste or a menu.',
      'none',
    );
  }
  for (const [name, el, point] of [['source', source, from], ['target', target, to]] as const) {
    if (await covered(el, point)) {
      throw taggedFailure(
        'element_not_interactable',
        `The drag was not started: after scrolling, something else is drawn over its ${name}, such as a fixed header. ` +
          'Scroll with browser_scroll until both ends show, then drag again.',
        'none',
      );
    }
  }
  return [from, to];
}
