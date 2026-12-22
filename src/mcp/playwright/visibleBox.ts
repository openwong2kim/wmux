// The part of an element that is really on the page.
//
// boundingBox() reports the whole layout box. An element scrolled out of its
// iframe or of a scroll container still has one, over whatever the outer page
// shows there, so a click on those coordinates presses something else.

import type { ElementHandle, Frame } from 'playwright-core';
import type { Box } from './pointer-path';

/**
 * An iframe's content box in main-frame viewport CSS px: where it starts, what
 * shows of it, and how large one CSS px of its document is there.
 */
interface FrameArea {
  origin: { x: number; y: number };
  scale: { x: number; y: number };
  /** The measured box's whole size. */
  size: { width: number; height: number };
  visible: Box;
}

/** One read per frame, shared by every element measured in it. */
export type FrameClips = Map<Frame, Promise<FrameArea | null>>;

interface Clipped {
  /** Where the measured box starts, and its visible part, in its own frame. */
  origin: { x: number; y: number };
  /** Drawn size over layout size, from transforms in its own frame; negative when mirrored. */
  scale: { x: number; y: number };
  size: { width: number; height: number };
  visible: Box | null;
  framed: boolean;
}

function intersect(a: Box, b: Box): Box | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Runs in the page: cut the element's box by every ancestor that clips it.
 * `content` measures an iframe's content box, where its document is drawn.
 * The document's own viewport is not applied here.
 */
function clipToAncestors(node: Element, content: boolean): Clipped {
  const inner = (el: Element, padding: boolean) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const html = el as HTMLElement;
    // getBoundingClientRect is scaled by transforms, the client* sizes are not.
    const sx = html.offsetWidth ? rect.width / html.offsetWidth : 1;
    const sy = html.offsetHeight ? rect.height / html.offsetHeight : 1;
    const pad = (side: string) => (padding ? parseFloat(style.getPropertyValue(`padding-${side}`)) || 0 : 0);
    return {
      left: rect.left + (el.clientLeft + pad('left')) * sx,
      top: rect.top + (el.clientTop + pad('top')) * sy,
      right: rect.left + (el.clientLeft + el.clientWidth - pad('right')) * sx,
      bottom: rect.top + (el.clientTop + el.clientHeight - pad('bottom')) * sy,
      scale: { x: sx, y: sy },
    };
  };
  const own = inner(node, true);
  const rect = content ? own : node.getBoundingClientRect();
  let { left, top, right, bottom } = rect;
  // A mirrored iframe draws its document from the opposite edge: a negative
  // scale, starting there.
  const { scale } = own;
  for (let el: Element | null = content ? node : null; el; el = el.assignedSlot ?? el.parentElement) {
    const style = getComputedStyle(el);
    const matrix = new DOMMatrixReadOnly(style.transform);
    const [x, y = x] = style.scale === 'none' ? [1] : style.scale.split(' ').map(Number);
    if (matrix.a * x < 0) scale.x = -scale.x;
    if (matrix.d * y < 0) scale.y = -scale.y;
  }

  let position = getComputedStyle(node).position;
  const up = (el: Element): Element | null => {
    const parent = el.assignedSlot ?? el.parentNode;
    return parent instanceof ShadowRoot ? parent.host : parent instanceof Element ? parent : null;
  };
  // Drawn above the page, so no ancestor clips it: an open popover, a modal
  // dialog, a fullscreen element. Its own overflow still clips what it holds.
  const inTopLayer = (el: Element) =>
    [':popover-open', ':modal', ':fullscreen'].some((state) => {
      try {
        return el.matches(state);
      } catch {
        return false; // a Chrome that does not know the state
      }
    });
  const clipper = (el: Element) => (inTopLayer(el) ? null : up(el));
  for (let el = clipper(node); el && el !== document.documentElement; el = clipper(el)) {
    const style = getComputedStyle(el);
    if (style.display === 'contents') continue;
    // Paint containment clips like overflow does, whatever overflow says.
    const inline = style.display === 'inline';
    const paint = !inline && (/paint|strict|content/.test(style.contain) || style.contentVisibility !== 'visible');
    // A fixed or absolute box is clipped only from its containing block up.
    // An inline box takes no transform and no containment, but a filter counts.
    const holdsFixed =
      [style.filter, style.backdropFilter].some((value) => value !== 'none') || style.willChange.includes('filter') ||
      (!inline && (
        paint || style.contain.includes('layout') ||
        [style.transform, style.translate, style.rotate, style.scale, style.perspective].some((value) => value !== 'none') ||
        /transform|translate|rotate|scale|perspective|contain/.test(style.willChange)
      ));
    if (position === 'fixed' && !holdsFixed) continue;
    if (position === 'absolute' && style.position === 'static' && !holdsFixed) continue;
    position = style.position;
    if (inline) continue;
    // The body's overflow belongs to the viewport unless <html> sets its own.
    const toViewport = el === document.body && getComputedStyle(document.documentElement).overflowX === 'visible';
    // overflow-clip-margin moves the edge out, for overflow: clip on both axes
    // and for paint containment; a scroller or overflow: hidden ignores it.
    const flow = `${style.overflowX} ${style.overflowY}`;
    const spreads = flow === 'clip clip' || (paint && flow === 'visible visible');
    const [, from, px] = (spreads && /^(content-box|border-box|padding-box)?\s*([\d.]+)?/.exec(style.overflowClipMargin)) || [];
    const edge = inner(el, from === 'content-box');
    const outer = from === 'border-box' ? el.getBoundingClientRect() : edge;
    const margin = Number(px ?? 0);
    const clip = {
      left: outer.left - margin * edge.scale.x,
      top: outer.top - margin * edge.scale.y,
      right: outer.right + margin * edge.scale.x,
      bottom: outer.bottom + margin * edge.scale.y,
    };
    if (paint || (style.overflowX !== 'visible' && !toViewport)) {
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
    }
    if (paint || (style.overflowY !== 'visible' && !toViewport)) {
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
  }
  return {
    origin: { x: scale.x < 0 ? rect.right : rect.left, y: scale.y < 0 ? rect.bottom : rect.top },
    scale,
    size: { width: rect.right - rect.left, height: rect.bottom - rect.top },
    visible: right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null,
    framed: window !== window.top,
  };
}

async function measure(handle: ElementHandle, clips: FrameClips, content: boolean): Promise<FrameArea | null> {
  const { origin, scale, size, visible, framed } = await handle.evaluate(
    clipToAncestors as (node: Node, content: boolean) => Clipped,
    content,
  );
  if (!visible || !framed) return visible && { origin, scale, size, visible };
  const frame = await handle.ownerFrame();
  if (!frame) return null;
  let area = clips.get(frame);
  if (!area) {
    area = (async () => {
      const owner = await frame.frameElement();
      try {
        return await measure(owner, clips, true);
      } finally {
        await owner.dispose().catch(() => undefined);
      }
    })();
    clips.set(frame, area);
  }
  const outer = await area;
  // Not boundingBox(): for a cross-site iframe Playwright leaves out the
  // iframe's border, padding and scale.
  if (!outer) return null;
  const shown = intersect(
    {
      // A mirrored frame counts from its far edge: the box's far side comes first.
      x: outer.origin.x + (visible.x + (outer.scale.x < 0 ? visible.width : 0)) * outer.scale.x,
      y: outer.origin.y + (visible.y + (outer.scale.y < 0 ? visible.height : 0)) * outer.scale.y,
      width: visible.width * Math.abs(outer.scale.x),
      height: visible.height * Math.abs(outer.scale.y),
    },
    outer.visible,
  );
  return shown && {
    origin: { x: outer.origin.x + origin.x * outer.scale.x, y: outer.origin.y + origin.y * outer.scale.y },
    scale: { x: scale.x * outer.scale.x, y: scale.y * outer.scale.y },
    size: { width: size.width * Math.abs(outer.scale.x), height: size.height * Math.abs(outer.scale.y) },
    visible: shown,
  };
}

/**
 * The visible part of `handle` in main-frame viewport CSS px, or null when its
 * iframes and scroll containers leave nothing of it. The main viewport is not
 * applied: a fullPage capture shows what is below it.
 */
export async function visibleBox(handle: ElementHandle, clips: FrameClips): Promise<Box | null> {
  return (await measure(handle, clips, false))?.visible ?? null;
}

/**
 * What `visibleBox` leaves of `handle`: whether all of it shows, and its
 * middle in main-frame viewport CSS px when the middle shows. Null for nothing.
 */
export async function visibleMiddle(
  handle: ElementHandle,
): Promise<{ whole: boolean; middle: { x: number; y: number } | null } | null> {
  const measured = await measure(handle, new Map(), false);
  if (!measured) return null;
  const { origin, scale, size, visible } = measured;
  const middle = {
    x: origin.x + (Math.sign(scale.x) * size.width) / 2,
    y: origin.y + (Math.sign(scale.y) * size.height) / 2,
  };
  const shows =
    middle.x > visible.x && middle.x < visible.x + visible.width &&
    middle.y > visible.y && middle.y < visible.y + visible.height;
  // Up to a pixel of rounding.
  const whole = visible.width > size.width - 1 && visible.height > size.height - 1;
  return { whole, middle: shows ? middle : null };
}
