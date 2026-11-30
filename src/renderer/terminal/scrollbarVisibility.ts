/**
 * Show the terminal scrollbar only while there is something to scroll.
 *
 * globals.css keeps the scrollbar from auto-hiding, but xterm marks a bar it
 * does not need with the same `.xterm-invisible` class it uses for an idle one,
 * so CSS alone would draw a full-height slider over an empty shell and over
 * vim, less, htop or Claude Code fullscreen (the alternate buffer has no
 * scrollback). This mirrors "the active buffer has scrollback" as a class on
 * the pane container; the stylesheet forces the bar visible only under it.
 */
export const HAS_SCROLLBACK_CLASS = 'wmux-has-scrollback';

interface Disposable {
  dispose(): void;
}

export interface ScrollbarVisibilityTerm {
  buffer: {
    active: { baseY: number };
    onBufferChange(listener: () => void): Disposable;
  };
  onWriteParsed(listener: () => void): Disposable;
  onResize(listener: () => void): Disposable;
}

export function attachScrollbarVisibility(term: ScrollbarVisibilityTerm, container: HTMLElement): () => void {
  // baseY is the number of rows above the screen: 0 on a fresh or cleared
  // shell, and always 0 on the alternate buffer.
  const sync = () => container.classList.toggle(HAS_SCROLLBACK_CLASS, term.buffer.active.baseY > 0);
  sync();
  const subscriptions = [
    term.buffer.onBufferChange(sync),
    term.onWriteParsed(sync),
    term.onResize(sync),
  ];
  return () => {
    for (const subscription of subscriptions) subscription.dispose();
    container.classList.remove(HAS_SCROLLBACK_CLASS);
  };
}
