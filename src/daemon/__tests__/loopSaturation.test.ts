import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOOP_SATURATED_ENTER_MS as ENTER,
  LOOP_SATURATED_EXIT_MS as EXIT,
  isLoopSaturated,
  noteLoopLag,
  resetLoopSaturationForTests,
  LOOP_QUIET_MS,
  noteLoopOutput,
} from '../loopSaturation';

describe('loop saturation: hysteresis', () => {
  afterEach(() => {
    resetLoopSaturationForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('marks a tick later than the enter threshold, not one exactly at it', () => {
    noteLoopLag(ENTER);
    expect(isLoopSaturated()).toBe(false);
    noteLoopLag(ENTER + 0.1);
    expect(isLoopSaturated()).toBe(true);
  });

  it('once marked, stays marked down to the exit threshold and clears just under it', () => {
    noteLoopLag(ENTER + 1);
    noteLoopLag(ENTER);
    expect(isLoopSaturated()).toBe(true);
    noteLoopLag(EXIT);
    expect(isLoopSaturated()).toBe(true);
    noteLoopLag(EXIT - 0.1);
    expect(isLoopSaturated()).toBe(false);
  });

  it('unmarked, a tick between the thresholds leaves it unmarked', () => {
    noteLoopLag((ENTER + EXIT) / 2);
    expect(isLoopSaturated()).toBe(false);
  });

  it('the monitor marks a late tick and clears on a timely one', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    noteLoopOutput();
    now = 20;
    vi.advanceTimersByTime(20);
    expect(isLoopSaturated()).toBe(false);
    // A turn that kept the loop 15 ms past the tick.
    now = 55;
    vi.advanceTimersByTime(20);
    expect(isLoopSaturated()).toBe(true);
    now = 75;
    vi.advanceTimersByTime(20);
    expect(isLoopSaturated()).toBe(false);
  });

  it('runs no timer without output, and stops after a quiet second', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    expect(vi.getTimerCount()).toBe(0);
    noteLoopOutput();
    noteLoopOutput();
    expect(vi.getTimerCount()).toBe(1);
    now = LOOP_QUIET_MS - 1;
    vi.advanceTimersByTime(20);
    expect(isLoopSaturated()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    // Quiet for a second, but the loop was held up: the output may be waiting to be read.
    now = LOOP_QUIET_MS + 40;
    vi.advanceTimersByTime(20);
    expect(isLoopSaturated()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    now += 20;
    vi.advanceTimersByTime(20);
    expect(vi.getTimerCount()).toBe(0);
    expect(isLoopSaturated()).toBe(false);
    noteLoopOutput();
    expect(vi.getTimerCount()).toBe(1);
  });
});
