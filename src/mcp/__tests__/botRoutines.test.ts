// What a bot's schedule argument becomes for main (routine.set).
import { describe, expect, it } from 'vitest';
import { scheduleParam } from '../botRoutines';

describe('routine_set schedule', () => {
  it('a day of the month makes a kind of its own, never a daily one with a field an older wmux skips', () => {
    expect(scheduleParam({ kind: 'daily', hour: 9, minute: 0 })).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    expect(scheduleParam({ kind: 'daily', hour: 9, minute: 0, weekdays: [1] })).toEqual({ kind: 'daily', hour: 9, minute: 0, weekdays: [1] });
    expect(scheduleParam({ kind: 'daily', hour: 9, minute: 0, month_day: 31 })).toEqual({ kind: 'monthly', day: 31, hour: 9, minute: 0 });
    // Main says why not (parseSchedule).
    expect(scheduleParam({ kind: 'daily', hour: 9, minute: 0, month_day: 1, weekdays: [1] })).toMatchObject({ kind: 'monthly', weekdays: [1] });
  });
});
