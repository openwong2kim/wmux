/** Where a label may be pressed, in its own document's viewport, and from its
 *  own top left corner. */
export interface LabelPoint {
  x: number;
  y: number;
  dx: number;
  dy: number;
}

/**
 * Pressing a label ticks its box, unless the press lands on a link or button
 * inside it ("I agree to the <a>Terms</a>"), which acts instead.
 *
 * With `hit`: whether a press that lands on that node is a press on `el`: on it
 * or inside it, and for a label not on a control of its own in there. Without:
 * a point of the label that is, null when it has none, and undefined for
 * anything that needs no such care.
 *
 * Plain and closure-free: LABEL_PRESS_JS ships the same function into the page.
 */
export function labelPress(el: Element, hit?: Node | null): boolean | LabelPoint | null | undefined {
  const controls = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[contenteditable="true"]';
  const label = el.tagName === 'LABEL' ? (el as HTMLLabelElement) : null;
  const lands = function (node: Node | null): boolean {
    for (let n: Node | null = node; n; n = n.parentNode || (n as ShadowRoot).host) {
      if (n === el) return true;
      if (label && n !== label.control && n.nodeType === 1 && (n as Element).matches(controls)) return false;
    }
    return false;
  };
  if (hit !== undefined) return lands(hit);
  if (!label) return undefined;
  const inner = label.querySelectorAll(controls);
  if (inner.length === 0 || (inner.length === 1 && inner[0] === label.control)) return undefined;
  const box = label.getBoundingClientRect();
  const rects = label.getClientRects();
  const across = [0.5, 0.1, 0.9, 0.3, 0.7, 0.03, 0.97];
  for (let r = 0; r < rects.length; r++) {
    for (let i = 0; i < across.length; i++) {
      const x = rects[r].left + rects[r].width * across[i];
      const y = rects[r].top + rects[r].height / 2;
      if (lands(document.elementFromPoint(x, y))) return { x: x, y: y, dx: x - box.left, dy: y - box.top };
    }
  }
  return null;
}

/** `labelPress` as source text. Use as `(${LABEL_PRESS_JS})(el, hit)`. */
export const LABEL_PRESS_JS = String(labelPress);
