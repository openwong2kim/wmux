import { act } from 'react';

/** Enter on the focused button as the browser does it, which jsdom does not:
 *  every keydown clicks it, a repeated one too, unless it was prevented. */
export function pressEnter(repeat = false): void {
  act(() => {
    const target = document.activeElement as HTMLElement;
    if (target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }))) target.click();
  });
}
