/**
 * Hide the terminal scrollbar while a full-screen program owns the screen.
 *
 * vim, less, htop and Claude Code's fullscreen mode draw on xterm's alternate
 * buffer, which has no scrollback, so the always-visible scrollbar that
 * globals.css forces on would show an empty track. CSS cannot see which buffer
 * is active, so this mirrors it as a class on the pane container and the
 * stylesheet hides the bar under that class.
 */
import { isAltScreen } from './altScreenWheel';

export const ALT_BUFFER_CLASS = 'wmux-alt-buffer';

export interface AltBufferTerm {
  buffer: {
    active: { type: string };
    onBufferChange(listener: () => void): { dispose(): void };
  };
}

export function attachAltBufferScrollbar(term: AltBufferTerm, container: HTMLElement): () => void {
  const sync = () => container.classList.toggle(ALT_BUFFER_CLASS, isAltScreen(term));
  sync();
  const subscription = term.buffer.onBufferChange(sync);
  return () => {
    subscription.dispose();
    container.classList.remove(ALT_BUFFER_CLASS);
  };
}
