// @vitest-environment jsdom
//
// Settings > Notifications > Finished pane: which beats of the shared clock
// light the whole pane, and when "three times" is over.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { FinishedPaneMode } from '../../../../shared/finishedPane';
import { useStore } from '../../../stores';
import { STATUS_BLINK_TICK_MS, STATUS_DIM_ATTR, installStatusBlinkClock, isStatusLit } from '../../../utils/statusBlink';
import { useFinishedPaneFill } from '../finishedPaneFill';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let running: boolean;
let visible: boolean;
let uninstall: () => void;
const before = useStore.getState();

function Probe({ mode, pty }: { mode: FinishedPaneMode; pty: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const finished = useStore((s) => !!s.surfaceAgentStatus[pty]);
  const fill = useFinishedPaneFill({ mode, finished, ptyId: pty, elementRef: ref });
  return createElement('div', {
    ref: (el: HTMLDivElement | null) => {
      ref.current = el;
      if (el) (el as unknown as { checkVisibility: () => boolean }).checkVisibility = () => visible;
    },
    'data-pty': pty, 'data-fill': fill,
  });
}
const render = (mode: FinishedPaneMode, ...ptys: string[]) =>
  act(() => root.render(ptys.map((pty) => createElement(Probe, { key: pty, mode, pty }))));
const finish = (pty: string) => act(() => useStore.getState().setSurfaceAgentStatus(pty, 'complete'));
/** One character per tick: # the pane is lit, . it is not. */
const watch = (ticks: number, pty = 'p1') => {
  let out = '';
  for (let i = 0; i < ticks; i++) {
    act(() => { vi.advanceTimersByTime(STATUS_BLINK_TICK_MS); });
    out += visible && isStatusLit() && host.querySelector(`[data-pty="${pty}"]`)?.getAttribute('data-fill') === 'true' ? '#' : '.';
  }
  return out;
};

beforeEach(() => {
  vi.useFakeTimers();
  running = true;
  visible = true;
  uninstall = installStatusBlinkClock(() => running);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  act(() => useStore.setState({ ...before, surfaceAgentStatus: {} }, true));
  uninstall();
  host.remove();
  vi.useRealTimers();
  document.documentElement.removeAttribute(STATUS_DIM_ATTR);
});

describe('a finished pane', () => {
  it('Border never lights the pane', () => {
    render('border', 'p1');
    finish('p1');
    expect(watch(8)).toBe('........');
  });

  it('Whole pane until I look blinks until the status goes', () => {
    render('pane', 'p1');
    expect(watch(2)).toBe('..');
    finish('p1');
    expect(watch(10)).toBe('#.#.#.#.#.');
    act(() => useStore.getState().setSurfaceAgentStatus('p1', null));
    expect(watch(4)).toBe('....');
  });

  it('Whole pane, three times, ends after three; the next finished turn gets three of its own', () => {
    render('pane-three', 'p1');
    finish('p1');
    expect(watch(12)).toBe('#.#.#.......');
    act(() => useStore.getState().setSurfaceAgentStatus('p1', 'running'));
    finish('p1');
    expect(watch(12)).toBe('#.#.#.......');
  });

  it('does not start with half a blink', () => {
    render('pane-three', 'p1');
    watch(1);
    expect(isStatusLit()).toBe(true);
    finish('p1');
    expect(host.querySelector('[data-pty="p1"]')?.getAttribute('data-fill')).toBe('false');
    expect(watch(10)).toBe('.#.#.#....');
  });

  it('counts only what was on the screen, and starts when the pane comes into view', () => {
    render('pane-three', 'p1');
    visible = false;
    finish('p1');
    expect(watch(20)).toBe('.'.repeat(20));
    visible = true;
    expect(watch(12).replace(/\./g, '')).toBe('###');
  });

  it('waits while the clock stands still, with nothing lit', () => {
    render('pane-three', 'p1');
    running = false;
    finish('p1');
    expect(watch(20)).toBe('.'.repeat(20));
    running = true;
    expect(watch(12)).toBe('#.#.#.......');
  });

  it('goes on, and does not start again, after a remount', () => {
    render('pane-three', 'p1');
    finish('p1');
    expect(watch(2)).toBe('#.');
    act(() => root.render(null));
    render('pane-three', 'p1');
    expect(watch(12)).toBe('#.#.........');
    act(() => root.render(null));
    render('pane-three', 'p1');
    expect(watch(12)).toBe('............');
  });

  it('several blink in step', () => {
    render('pane-three', 'p1', 'p2');
    finish('p1');
    watch(2);
    finish('p2');
    act(() => { vi.advanceTimersByTime(STATUS_BLINK_TICK_MS); });
    expect([...host.querySelectorAll('[data-fill]')].map((el) => el.getAttribute('data-fill'))).toEqual(['true', 'true']);
    expect(isStatusLit()).toBe(true);
  });
});
