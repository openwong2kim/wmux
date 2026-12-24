import type { KeyboardEvent } from 'react';

/**
 * `onKeyDown` for the confirm button of an in-place confirmation: the repeats
 * of a held Enter do not press it. The browser clicks the focused button for
 * every repeat, so where the confirm has the focus as soon as it is armed, the
 * key press that armed it would confirm it too. A fresh press works as always.
 * Space needs nothing: it clicks when it is let go.
 */
export function ignoreHeldEnter(e: KeyboardEvent): void {
  if (e.key === 'Enter' && e.repeat) e.preventDefault();
}
