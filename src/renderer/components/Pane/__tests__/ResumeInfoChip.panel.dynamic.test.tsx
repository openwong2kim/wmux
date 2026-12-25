// @vitest-environment jsdom
//
// The header's resume button opens its panel under itself, wherever in the
// strip it stands, and the panel closes like the other chips' cards.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ResumeInfoChip from '../ResumeInfoChip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const binding = { agent: 'claude', sessionId: 'a1b2c3d4-0000-0000-0000-9f8e7d6c5b4a', cwd: '/x', ts: 1 } as const;
let host: HTMLDivElement;
let root: Root;
const button = () => host.querySelector<HTMLButtonElement>('button[aria-expanded]') as HTMLButtonElement;
const panel = () => document.querySelector<HTMLElement>('[data-resume-panel]');
const open = (right: number) => {
  button().getBoundingClientRect = () => ({ top: 8, bottom: 28, left: right - 100, right }) as DOMRect;
  act(() => button().click());
};

let resized: () => void = () => undefined;

beforeEach(() => {
  vi.stubGlobal('innerWidth', 1000);
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resized = cb; } observe = vi.fn(); disconnect = vi.fn(); });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(<ResumeInfoChip ptyId="p" binding={binding} paneCwds={['/x']} header="full" />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('the resume panel of a pane header', () => {
  it('opens under the button, and inside the window for one at its left edge', () => {
    open(900);
    expect([panel()?.style.top, panel()?.style.left, panel()?.style.width]).toEqual(['32px', '540px', '360px']);
    expect(panel()?.textContent).toContain(binding.sessionId);
    act(() => button().click());
    expect(panel()).toBeNull();
    open(200);
    expect(panel()?.style.left).toBe('8px');
  });

  it('closes on Escape, a click outside and a resize, not on a click in it', () => {
    const closers = [
      () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      () => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
      () => window.dispatchEvent(new Event('resize')),
    ];
    for (const close of closers) {
      open(900);
      act(() => { panel()?.firstElementChild?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
      expect(panel()).not.toBeNull();
      act(() => { close(); });
      expect(panel()).toBeNull();
    }
  });

  it('goes with its pane when that is hidden, not when the button only changes its size', () => {
    open(900);
    button().getClientRects = () => [{}] as unknown as DOMRectList;
    act(() => resized());
    expect(panel()).not.toBeNull();
    button().getClientRects = () => [] as unknown as DOMRectList;
    act(() => resized());
    expect(panel()).toBeNull();
  });

  it('takes the focus when opened with the keyboard and gives it back on Escape; the mouse leaves it alone', () => {
    act(() => { button().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); });
    expect(panel()?.contains(document.activeElement)).toBe(false);
    act(() => { button().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); });
    act(() => { button().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 })); });
    expect(panel()?.contains(document.activeElement)).toBe(true);
    act(() => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(button());
  });
});
