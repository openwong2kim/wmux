// Main stops reading a session's pipe while the renderer has too much of its
// output unfinished, and never stays stopped on an acknowledgement that is lost.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OUTPUT_ACK_STALL_MS, OUTPUT_PAUSE_CHARS, OUTPUT_RESUME_CHARS, RendererOutputFlow } from '../rendererOutputFlow';
import { OUTPUT_ACK_CHARS } from '../../../../renderer/terminal/outputFlow';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const calls: Array<[string, boolean]> = [];
  const flow = new RendererOutputFlow({ setReadPaused: (id, paused) => { calls.push([id, paused]); } });
  return { flow, calls };
}

describe('RendererOutputFlow', () => {
  it('pauses past the bound and resumes once the renderer caught up', () => {
    const { flow, calls } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS);
    expect(calls).toEqual([]);
    flow.sent('a', 1);
    expect(calls).toEqual([['a', true]]);
    flow.acked('a', OUTPUT_PAUSE_CHARS - OUTPUT_RESUME_CHARS);
    expect(flow.isPaused('a')).toBe(true);
    flow.acked('a', 1);
    expect(calls).toEqual([['a', true], ['a', false]]);
  });

  it('counts each session alone', () => {
    const { flow, calls } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS + 1);
    flow.sent('b', 10);
    expect(calls).toEqual([['a', true]]);
    expect(flow.isPaused('b')).toBe(false);
  });

  it('reads the rest of an ended session without a pause, until it starts over', () => {
    const { flow, calls } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS + 1);
    flow.end('a');
    expect(calls).toEqual([['a', true], ['a', false]]);
    flow.sent('a', 3 * OUTPUT_PAUSE_CHARS);
    expect(calls).toHaveLength(2);
    flow.reset('a');
    flow.sent('a', OUTPUT_PAUSE_CHARS + 1);
    expect(calls).toHaveLength(3);
  });

  it('never pauses for a renderer that never acknowledges', () => {
    const { flow, calls } = setup();
    flow.sent('a', OUTPUT_PAUSE_CHARS * 10);
    expect(calls).toEqual([]);
  });

  it('what the renderer keeps back before an acknowledgement cannot keep a session paused', () => {
    expect(OUTPUT_ACK_CHARS).toBeLessThan(OUTPUT_RESUME_CHARS);
  });

  it('a new page (reload, crash) reads every session again and starts from zero', () => {
    const { flow, calls } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS + 1);
    flow.pageReady();
    expect(calls).toEqual([['a', true], ['a', false]]);
    flow.sent('a', OUTPUT_PAUSE_CHARS);
    expect(flow.isPaused('a')).toBe(false);
  });

  it('reads on after a stall, and counts again from the next acknowledgement', () => {
    const { flow, calls } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS + 1);
    vi.advanceTimersByTime(OUTPUT_ACK_STALL_MS - 1);
    expect(flow.isPaused('a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([['a', true], ['a', false]]);
    flow.sent('a', OUTPUT_PAUSE_CHARS * 3);
    expect(flow.isPaused('a')).toBe(false);
    flow.acked('a', 1);
    flow.sent('a', 1);
    expect(flow.isPaused('a')).toBe(true);
  });

  it('an acknowledgement that is not enough yet puts the stall off', () => {
    const { flow } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS * 2);
    vi.advanceTimersByTime(OUTPUT_ACK_STALL_MS - 10);
    flow.acked('a', 100);
    vi.advanceTimersByTime(OUTPUT_ACK_STALL_MS - 10);
    expect(flow.isPaused('a')).toBe(true);
  });

  it('a replaced pipe, a gone session and a dispose leave nothing paused', () => {
    const { flow, calls } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS + 1);
    flow.sent('b', OUTPUT_PAUSE_CHARS + 1);
    flow.reset('a');
    flow.dispose();
    expect(calls).toEqual([['a', true], ['b', true], ['a', false], ['b', false]]);
    flow.sent('a', OUTPUT_PAUSE_CHARS * 2);
    vi.advanceTimersByTime(OUTPUT_ACK_STALL_MS * 2);
    expect(calls).toHaveLength(4);
  });

  it('ignores a malformed count', () => {
    const { flow } = setup();
    flow.pageReady();
    flow.sent('a', OUTPUT_PAUSE_CHARS + 1);
    flow.acked('a', Number.NaN);
    flow.acked('a', -5);
    expect(flow.isPaused('a')).toBe(true);
  });
});
