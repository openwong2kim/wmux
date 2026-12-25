import { useEffect, type RefObject } from 'react';

/**
 * How a card opened from a pane's header closes: on Escape, a click outside, a
 * window resize, and with its pane. The card stands on the page, outside the
 * pane, so it does not go by itself when that is hidden (another workspace, a
 * zoomed neighbour): its trigger losing its box tells.
 *
 * `refocus`: Escape from inside gives the focus back to the trigger.
 */
export function useHeaderCardClose(
  cardRef: RefObject<HTMLElement | null>,
  triggerRef: RefObject<HTMLElement | null> | undefined,
  onClose: () => void,
  { refocus = false }: { refocus?: boolean } = {},
): void {
  useEffect(() => {
    const inside = (e: Event) => [cardRef, triggerRef].some((ref) => ref?.current?.contains(e.target as Node));
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Focus elsewhere (the terminal under a card that opened by itself):
      // close, and let the Esc reach it too.
      if (inside(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (refocus) triggerRef?.current?.focus();
      }
      onClose();
    };
    const onDown = (e: MouseEvent) => { if (!inside(e)) onClose(); };
    // Capture on keydown: the terminal swallows keys.
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onClose);
    };
  }, [cardRef, triggerRef, onClose, refocus]);
  useEffect(() => {
    const trigger = triggerRef?.current;
    if (!trigger || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (trigger.getClientRects().length === 0) onClose(); });
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [triggerRef, onClose]);
}
