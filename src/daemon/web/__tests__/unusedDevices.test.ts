import { describe, expect, it } from 'vitest';
import { ServedDay, UNUSED_CHECK_MS, unusedEndsAt, unusedWarningDue } from '../unusedDevices';

const DAY = 24 * 60 * 60_000;
const YEAR = 365 * DAY;
const T0 = new Date(2027, 0, 1, 9).getTime();

/** The dates a run of checks counts, each once in a row, as the store counts them. */
function run(steps: Array<number>, start = T0): string[] {
  const served = new ServedDay(start);
  const out: string[] = [];
  let now = start;
  for (const step of steps) {
    now += step;
    const date = served.check(now);
    if (date && out[out.length - 1] !== date) out.push(date);
  }
  return out;
}
const onTime = (n: number): number[] => Array.from({ length: n }, () => UNUSED_CHECK_MS);

describe('ServedDay', () => {
  it('counts a date after 30 minutes served on it, not before', () => {
    expect(run(onTime(2))).toEqual([]);
    expect(run(onTime(3))).toEqual(['2027-01-01']);
  });

  it('counts one date a day on a computer that sleeps every night', () => {
    const day = [...onTime(50), DAY - 50 * UNUSED_CHECK_MS];
    expect(run([...day, ...day, ...day])).toEqual(['2027-01-01', '2027-01-02', '2027-01-03']);
  });

  it('counts nothing for four months off, nor for the short wakes of a sleeping computer', () => {
    expect(run([120 * DAY])).toEqual([]);
    expect(run(Array.from({ length: 500 }, () => 60 * 60_000))).toEqual([]);
  });

  it('counts a date a week for a computer on one hour a week', () => {
    const week = [...onTime(6), 7 * DAY - 6 * UNUSED_CHECK_MS];
    expect(run([...week, ...week])).toHaveLength(2);
  });

  it('a clock a year ahead and back adds at most the date it showed, and counting goes on', () => {
    // The jumps themselves add no time.
    expect(run([YEAR, -YEAR, YEAR, -YEAR])).toEqual([]);
    expect(run([...onTime(3), YEAR, ...onTime(3), -YEAR, ...onTime(3)])).toEqual(['2027-01-01', '2028-01-01', '2027-01-01']);
  });

  it('does not carry minutes over to the next date', () => {
    const late = new Date(2027, 0, 1, 23, 35).getTime();
    expect(run(onTime(4), late)).toEqual([]);
    expect(run(onTime(5), late)).toEqual(['2027-01-02']);
  });
});

describe('unusedEndsAt', () => {
  it('is the 91st day for a device that gets no pushes', () => {
    expect(unusedEndsAt({}, false)).toBe(91);
    expect(unusedEndsAt({ unusedDays: 80, unusedPushAt: 10 }, false)).toBe(91);
  });
  it('waits for a warning, then 14 days, never before the 91st', () => {
    expect(unusedEndsAt({ unusedDays: 200 }, true)).toBeNull();
    expect(unusedEndsAt({ unusedWarnedAt: 76 }, true)).toBe(91);
    expect(unusedEndsAt({ unusedWarnedAt: 95 }, true)).toBe(109);
  });
  it('gives 14 days from the last one with pushes, or from a warning that was there already', () => {
    expect(unusedEndsAt({ unusedDays: 120, unusedPushAt: 120 }, false)).toBe(134);
    expect(unusedEndsAt({ unusedDays: 95, unusedWarnedAt: 90, unusedPushAt: 95 }, false)).toBe(104);
  });
  it('a warning is due 14 days before the earliest end, until one was accepted', () => {
    expect(unusedWarningDue({})).toBe(false);
    expect(unusedWarningDue({ unusedDays: 76 })).toBe(false);
    expect(unusedWarningDue({ unusedDays: 77 })).toBe(true);
    expect(unusedEndsAt({ unusedWarnedAt: 77 }, true)).toBe(91);
    expect(unusedWarningDue({ unusedDays: 78, unusedWarnedAt: 77 })).toBe(false);
  });
});
