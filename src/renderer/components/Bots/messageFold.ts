// ─── Where a long bot message folds ─────────────────────────────────────
//
// A message past LONG_MESSAGE (botsTimeline.ts) folds to its first 12 lines.
// How many lines its source takes on screen depends on the column, so the
// fold is measured: a message the 12 lines already show is not folded, and
// the cut never runs through a line of text, a code block or a table (only a
// block that starts near the top is cut inside, between two of its lines).
// What is under the cut is inert while folded: Tab never lands on a link
// nobody can see.
import { useLayoutEffect, useState, type RefObject } from 'react';

/** 12 lines of the message text (15px at 1.6). */
export const FOLD_LINE_PX = 24;
export const FOLD_PX = 12 * FOLD_LINE_PX;

/** A line of text or a block, from the message's top. */
export interface FoldBox { top: number; bottom: number }

/** The height to fold at, or null when the message is not worth folding (at
 *  most one more line than the fold shows). `blocks` are the code blocks and
 *  tables, kept whole when they start below the first third. A heading with
 *  nothing of its section left above the cut goes under it too. Pure. */
export function foldCut(height: number, lines: readonly FoldBox[], blocks: readonly FoldBox[], headings: readonly FoldBox[] = []): number | null {
  if (height <= FOLD_PX + FOLD_LINE_PX) return null;
  const crosses = (b: FoldBox, at: number): boolean => b.top < at - 0.5 && b.bottom > at + 0.5;
  let cut = FOLD_PX;
  for (const b of blocks) if (crosses(b, cut) && b.top >= FOLD_PX / 3) cut = b.top;
  for (let moved = true; moved;) {
    moved = false;
    for (const l of lines) if (crosses(l, cut)) { cut = l.top; moved = true; }
  }
  for (const h of [...headings].reverse()) {
    const last = h.bottom <= cut + 0.5 && !lines.some((l) => l.top >= h.bottom - 0.5 && l.bottom <= cut + 0.5);
    if (last && h.top >= FOLD_PX / 3) cut = h.top;
  }
  return cut > 0 ? cut : FOLD_PX;
}

function measure(el: HTMLElement): number | null {
  const top = el.getBoundingClientRect().top;
  const box = (r: DOMRect): FoldBox => ({ top: r.top - top, bottom: r.bottom - top });
  const height = Math.max(0, ...[...el.children].map((c) => box(c.getBoundingClientRect()).bottom));
  const lines: FoldBox[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].map(box);
    lines.push(...rects);
    if (rects.length > 0 && rects[0].top > FOLD_PX) break;
  }
  const boxes = (selector: string): FoldBox[] => [...el.querySelectorAll(selector)].map((b) => box(b.getBoundingClientRect()));
  return foldCut(height, lines, boxes('[data-brain-md-code], [data-brain-md-table]'), boxes('[data-brain-md-heading]'));
}

/** Marks what starts under the cut inert; returns the undo. */
function hideBelow(el: HTMLElement, cut: number): () => void {
  const limit = el.getBoundingClientRect().top + cut - 0.5;
  const hidden: Element[] = [];
  const visit = (parent: Element): void => {
    for (const child of parent.children) {
      const r = child.getBoundingClientRect();
      if (r.top >= limit) {
        if (!child.hasAttribute('inert')) { child.setAttribute('inert', ''); hidden.push(child); }
      } else if (r.bottom > limit) visit(child);
    }
  };
  visit(el);
  return () => { for (const child of hidden) child.removeAttribute('inert'); };
}

/** The measured fold of a message: its height while folded, or null when it
 *  shows whole. Measured again when its width or its content's size changes;
 *  one not laid out (a hidden chat) folds at the full 12 lines until it is. */
export function useMessageFold(ref: RefObject<HTMLElement | null>, foldable: boolean, folded: boolean, text: string): number | null {
  const [cut, setCut] = useState<number | null>(FOLD_PX);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!foldable || !el) return undefined;
    let undo: (() => void) | null = null;
    const read = (): void => {
      if (el.getBoundingClientRect().width === 0) return;
      const next = measure(el);
      undo?.();
      undo = folded && next !== null ? hideBelow(el, next) : null;
      setCut(next);
    };
    read();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    observer?.observe(el);
    for (const child of el.children) observer?.observe(child);
    return () => { observer?.disconnect(); undo?.(); };
  }, [ref, foldable, folded, text]);
  return foldable ? cut : null;
}
