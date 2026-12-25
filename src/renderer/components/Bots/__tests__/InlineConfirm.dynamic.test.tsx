// @vitest-environment jsdom
//
// The confirm takes the focus when it opens, so Enter, Enter deletes. The
// repeats of one held Enter must not.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { InlineConfirm } from '../InlineConfirm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onConfirm = vi.fn();

function Row() {
  const [open, setOpen] = useState(false);
  return open
    ? createElement(InlineConfirm, {
      text: 'Delete it?', confirmLabel: 'Delete', cancelLabel: 'Cancel', busy: false, onConfirm, onCancel: () => setOpen(false), testId: 'x',
    })
    : createElement('button', { type: 'button', 'data-testid': 'x-open', onClick: () => setOpen(true) }, 'Delete');
}

beforeEach(() => {
  onConfirm.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(Row)));
  act(() => (container.querySelector('[data-testid="x-open"]') as HTMLButtonElement).focus());
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** Enter as the browser does it, which jsdom does not: every keydown on a
 *  button clicks it, a repeated one too, unless the keydown was prevented. */
const enter = (repeat = false) => act(() => {
  const target = document.activeElement as HTMLElement;
  if (target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true }))) target.click();
});

describe('InlineConfirm', () => {
  it('a held Enter opens the row and does not confirm it', () => {
    enter();
    expect(document.activeElement?.getAttribute('data-testid')).toBe('x-confirm');
    enter(true);
    enter(true);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a second press of Enter confirms', () => {
    enter();
    enter(true);
    enter();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
