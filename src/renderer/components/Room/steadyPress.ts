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

/** The parts that hold what is approved and can be longer than they show: a
 *  code block, a task's text, a list of files. Nothing else on a card counts
 *  (a cut name, a picture): there the owner could not scroll or open anything. */
const BOXES = '[data-brain-md-code] pre, [data-key-use-text], [data-approval-list]';

/** Whether a part of the text was not on the screen yet: behind "Show more", a
 *  task's text that is closed, or the rest of a box that was not scrolled to its
 *  end. `read`: what was, kept when it is closed again. */
export function hasUnseen(card: Element, read: Set<string>): boolean {
  let unseen = false;
  const more = card.querySelector('[data-card-more]');
  const body = card.querySelector('[data-card-body]');
  if (more && body && body.clientHeight > 0) {
    if (more.getAttribute('aria-expanded') !== 'false' || body.scrollHeight - body.clientHeight <= SLACK_PX) read.add('body');
    if (!read.has('body')) unseen = true;
  }
  const boxRead = (el: Element): boolean => {
    // Not drawn yet: neither read nor missing.
    if (el.clientHeight === 0) return true;
    const rest = el.scrollHeight - el.clientHeight;
    const key = `box ${el.textContent ?? ''}`;
    // Only what the owner can scroll.
    if (rest <= SLACK_PX || !/^(auto|scroll)$/.test(getComputedStyle(el).overflowY) || el.scrollTop >= rest - SLACK_PX) read.add(key);
    return read.has(key);
  };
  for (const el of card.querySelectorAll(BOXES)) if (!boxRead(el)) unseen = true;
  card.querySelectorAll('[data-key-use-task]').forEach((task, i) => {
    const box = task.querySelector('[data-key-use-text]');
    if (box && box.clientHeight > 0 && boxRead(box)) read.add(`task ${i}`);
    if (!box && task.querySelector('[data-key-use-toggle]') && !read.has(`task ${i}`)) unseen = true;
  });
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
  // What was armed, not only that something was: the first drawing of another
  // card, or of a changed one, is not.
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const armed = on && armedKey === key;
  const [unseen, setUnseen] = useState(false);
  const place = useRef<{ left: number; top: number; since: number } | null>(null);
  const read = useRef(new Set<string>());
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
    place.current = null;
    read.current = new Set();
    look();
    const arm = setTimeout(() => setArmedKey(key), PRESS_ARM_MS);
    const timer = setInterval(look, LOOK_MS);
    return () => { clearTimeout(arm); clearInterval(timer); setArmedKey(null); };
  }, [key, on, look]);
  const press = (e: React.MouseEvent, act: () => void): void => {
    look();
    // `detail` is 0 for a key: nothing can move under it.
    if (!armed || (e.detail > 0 && Date.now() - (place.current?.since ?? 0) < PRESS_STILL_MS)) return;
    act();
  };
  return { ref, armed, unseen, press };
}
