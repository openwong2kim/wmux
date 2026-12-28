// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_BLINK_TICK_MS, STATUS_DIM_ATTR, installStatusBlinkClock, statusDimTokens } from '../statusBlink';

const dim = () => document.documentElement.getAttribute(STATUS_DIM_ATTR);

describe('status blink clock', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); document.documentElement.removeAttribute(STATUS_DIM_ATTR); });

  it('fast dims every other tick, slow every other pair: periods of 2 and 4 ticks', () => {
    expect([0, 1, 2, 3, 4, 5].map(statusDimTokens)).toEqual([null, 'fast', 'slow', 'fast slow', null, 'fast']);
  });

  it('steps the root attribute while active, goes steady and bright when not, and uninstall leaves it bright', () => {
    let active = true;
    const uninstall = installStatusBlinkClock(() => active);
    expect(dim()).toBeNull();
    vi.advanceTimersByTime(STATUS_BLINK_TICK_MS);
    expect(dim()).toBe('fast');
    vi.advanceTimersByTime(STATUS_BLINK_TICK_MS);
    expect(dim()).toBe('slow');
    active = false; // hidden, unfocused or reduced motion
    vi.advanceTimersByTime(STATUS_BLINK_TICK_MS);
    expect(dim()).toBeNull();
    vi.advanceTimersByTime(STATUS_BLINK_TICK_MS * 5);
    expect(dim()).toBeNull();
    active = true;
    vi.advanceTimersByTime(STATUS_BLINK_TICK_MS);
    expect(dim()).toBe('fast');
    uninstall();
    expect(dim()).toBeNull();
    vi.advanceTimersByTime(STATUS_BLINK_TICK_MS * 4);
    expect(dim()).toBeNull();
  });

  it('reduced motion keeps the marks bright with the default activity check', () => {
    const mq = vi.spyOn(window, 'matchMedia').mockImplementation((q: string) => ({ matches: q.includes('reduce'), media: q } as MediaQueryList));
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      const uninstall = installStatusBlinkClock();
      vi.advanceTimersByTime(STATUS_BLINK_TICK_MS * 3);
      expect(dim()).toBeNull();
      uninstall();
    } finally {
      mq.mockRestore();
      focus.mockRestore();
    }
  });
});

describe('status marks in globals.css', () => {
  // LF line endings: a Windows checkout can give the file CRLF, and the rules below span lines.
  const css = readFileSync(path.join(__dirname, '..', '..', 'styles', 'globals.css'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  it('no status mark runs a CSS animation: each dims only under the clock attribute', () => {
    for (const name of ['notification-ring-pulse', 'pane-complete-blink', 'tab-status-blink', 'sidebar-dot-breathe']) {
      expect(css).not.toContain(`@keyframes ${name}`);
    }
    for (const rule of [
      ":root[data-status-dim~='slow'] .notification-ring::before {\n  opacity: 0.35;",
      ":root[data-status-dim~='fast'] .pane-complete-blink::after {\n  opacity: 0;",
      ":root[data-status-dim~='fast'] .tab-status-blink {\n  opacity: 0.2;",
      ":root[data-status-dim~='slow'] .sidebar-dot-running::after,\n:root[data-status-dim~='fast'] .sidebar-dot-waiting::after {\n  opacity: 0.4;",
    ]) expect(css).toContain(rule);
    // The finished pane's fill is the other way round: lit only in a phase the running clock has.
    expect(css.match(/[^{}]*pane-finished-fill[^{}]*(?=\{)/g)?.every((selector) => selector.includes(":root[data-status-dim~='fast']"))).toBe(true);
    expect(css).not.toMatch(/\.(notification-ring|pane-complete-blink|tab-status-blink|sidebar-dot-running|sidebar-dot-waiting)[^{}]*\{[^{}]*animation:[^{}]*infinite/);
  });
});
