// The part of an element that is really on the page.
//
// boundingBox() reports the whole layout box. An element scrolled out of its
// iframe or of a scroll container still has one, over whatever the outer page
// shows there, so a click on those coordinates presses something else.

import type { ElementHandle, Frame } from 'playwright-core';
import type { Box } from './pointer-path';

/** An iframe's content box in main-frame viewport CSS px: where it starts, and what shows of it. */
interface FrameArea {
  origin: { x: number; y: number };
  visible: Box;
}

/** One read per frame, shared by every element measured in it. */
export type FrameClips = Map<Frame, Promise<FrameArea | null>>;

interface Clipped {
  /** Where the measured box starts, and its visible part, in its own frame. */
  origin: { x: number; y: number };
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
    };
  };
  const rect = content ? inner(node, true) : node.getBoundingClientRect();
  let { left, top, right, bottom } = rect;

  let position = getComputedStyle(node).position;
  const up = (el: Element): Element | null => {
    const parent = el.assignedSlot ?? el.parentNode;
    return parent instanceof ShadowRoot ? parent.host : parent instanceof Element ? parent : null;
  };
  for (let el = up(node); el && el !== document.documentElement; el = up(el)) {
    const style = getComputedStyle(el);
    if (style.display === 'contents') continue;
    // A fixed or absolute box is clipped only from its containing block up.
    const holdsFixed =
      style.transform !== 'none' || style.perspective !== 'none' || style.filter !== 'none' ||
      /transform|perspective|filter/.test(style.willChange) || /paint|layout|strict|content/.test(style.contain);
    if (position === 'fixed' && !holdsFixed) continue;
    if (position === 'absolute' && style.position === 'static' && !holdsFixed) continue;
    position = style.position;
    if (style.display === 'inline') continue;
    // The body's overflow belongs to the viewport unless <html> sets its own.
    if (el === document.body && getComputedStyle(document.documentElement).overflowX === 'visible') continue;
    const clip = inner(el, false);
    if (style.overflowX !== 'visible') {
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
    }
    if (style.overflowY !== 'visible') {
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
  }
  return {
    origin: { x: rect.left, y: rect.top },
    visible: right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null,
    framed: window !== window.top,
  };
}

async function measure(handle: ElementHandle, clips: FrameClips, content: boolean): Promise<FrameArea | null> {
  const { origin, visible, framed } = await handle.evaluate(
    clipToAncestors as (node: Node, content: boolean) => Clipped,
    content,
  );
  if (!visible || !framed) return visible && { origin, visible };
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
  // iframe's border and padding.
  const shown = outer && intersect(
    { ...visible, x: visible.x + outer.origin.x, y: visible.y + outer.origin.y },
    outer.visible,
  );
  return shown && { origin: { x: origin.x + outer.origin.x, y: origin.y + outer.origin.y }, visible: shown };
}

/**
 * The visible part of `handle` in main-frame viewport CSS px, or null when its
 * iframes and scroll containers leave nothing of it. The main viewport is not
 * applied: a fullPage capture shows what is below it.
 */
export async function visibleBox(handle: ElementHandle, clips: FrameClips): Promise<Box | null> {
  return (await measure(handle, clips, false))?.visible ?? null;
}
