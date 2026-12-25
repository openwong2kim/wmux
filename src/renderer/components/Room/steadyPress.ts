// ─── When an approval card takes a press ───────────────────────────────────
//
// A card can appear, change or move while the owner is about to press on
// something else, and part of its text can be folded or scrolled away. So its
// buttons wait a moment after it came or changed, a click counts only where the
// buttons have stood still for one, and Approve waits until every part of the
// text was seen to its end. A key press needs the first and the last only: it
// goes to the button that has the focus, which no card takes by itself.
import { useCallback, useEffect, useRef, useState } from 'react';

/** After the card came or changed (as an agent's approval, ChatV2/Cards.tsx). */
export const PRESS_ARM_MS = 1_500;
/** After it moved. */
export const PRESS_STILL_MS = 500;
const LOOK_MS = 200;
/** Less than a line: a rounding, not a text that goes on. */
const SLACK_PX = 8;

/** Whether part of the card's text has not been on the screen: folded, or in a
 *  box that was not scrolled to its end. `read`: the boxes that were. */
export function hasUnseen(card: Element, read: WeakSet<Element>): boolean {
  let unseen = false;
  for (const el of card.querySelectorAll('*')) {
    if (el.scrollHeight - el.clientHeight <= SLACK_PX || el.clientHeight < 2 * SLACK_PX || el instanceof HTMLTextAreaElement) continue;
    const { overflowY, webkitLineClamp } = getComputedStyle(el);
    const box = overflowY === 'auto' || overflowY === 'scroll';
    if (box && el.scrollTop + el.clientHeight >= el.scrollHeight - SLACK_PX) read.add(el);
    if (box ? !read.has(el) : overflowY === 'hidden' || (!!webkitLineClamp && webkitLineClamp !== 'none')) unseen = true;
  }
  return unseen;
}

export interface SteadyPress {
  /** For the row the buttons are in. */
  ref: React.RefObject<HTMLDivElement | null>;
  /** The card has been there, as it is, for a moment. */
  armed: boolean;
  /** Part of the text was not on the screen yet. */
  unseen: boolean;
  /** `act`, unless the buttons moved just now under a pointer. */
  press: (e: React.MouseEvent, act: () => void) => void;
}

/** `key`: what the card shows; `on`: it waits for an answer. */
export function useSteadyPress(key: string, on: boolean): SteadyPress {
  const ref = useRef<HTMLDivElement>(null);
  const [armed, setArmed] = useState(false);
  const [unseen, setUnseen] = useState(false);
  const place = useRef<{ left: number; top: number; since: number } | null>(null);
  const read = useRef(new WeakSet<Element>());
  const look = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const { left, top } = el.getBoundingClientRect();
    const was = place.current;
    if (!was || Math.abs(was.left - left) > 2 || Math.abs(was.top - top) > 2) place.current = { left, top, since: was ? Date.now() : 0 };
    setUnseen(hasUnseen(el.closest('[data-room-card-id]') ?? el.parentElement ?? el, read.current));
  }, []);
  useEffect(() => {
    if (!on) return undefined;
    setArmed(false);
    place.current = null;
    read.current = new WeakSet();
    look();
    const arm = setTimeout(() => setArmed(true), PRESS_ARM_MS);
    const timer = setInterval(look, LOOK_MS);
    return () => { clearTimeout(arm); clearInterval(timer); };
  }, [key, on, look]);
  const press = (e: React.MouseEvent, act: () => void): void => {
    look();
    // `detail` is 0 for a key: nothing can move under it.
    if (!armed || (e.detail > 0 && Date.now() - (place.current?.since ?? 0) < PRESS_STILL_MS)) return;
    act();
  };
  return { ref, armed, unseen, press };
}
