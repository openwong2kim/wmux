// What a changed zone does to Date needs a running Electron and another system
// zone; here: when it is asked for, and that a TZ of the owner's stays.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MorningSchedule } from '../factory/morningSchedule';
import { TidyRunner } from '../factory/botMemoryTidyRun';
import { followTimeZone, readTimeZone } from '../timeZone';
import { restoreTimeZone } from '../../test-utils/timeZone';

const env = (vars: NodeJS.ProcessEnv) => {
  const deleted: string[] = [];
  return { deleted, env: new Proxy(vars, { deleteProperty: (t, k) => { deleted.push(String(k)); return Reflect.deleteProperty(t, k); } }) };
};

describe('the computer\'s time zone', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('is read again when TZ is not set; a TZ that is set stays', () => {
    const none = env({ PATH: '/bin' });
    readTimeZone(none.env);
    expect(none.deleted).toEqual(['TZ']);
    const own = env({ TZ: 'Asia/Seoul' });
    readTimeZone(own.env);
    expect([own.deleted, own.env.TZ]).toEqual([[], 'Asia/Seoul']);
  });

  it('is read before the morning report and the night\'s work look at the clock', () => {
    vi.useFakeTimers();
    const real = process.env;
    const own = env({});
    process.env = own.env;
    const looked: number[] = [];
    try {
      const morning = new MorningSchedule({ file: '/none', settings: () => { looked.push(own.deleted.length); return { enabled: false } as never; }, fire: async () => { throw new Error('off'); } });
      const night = new TidyRunner({ factoryOn: () => { looked.push(own.deleted.length); return false; } } as never);
      morning.start();
      vi.advanceTimersByTime(60_000);
      morning.dispose();
      night.start();
      vi.advanceTimersByTime(5 * 60_000);
      night.dispose();
      expect(looked).toEqual([0, 1, 2]);
    } finally {
      process.env = real;
    }
  });

  it('is the first one again after a test that named others', () => {
    const noon = Date.UTC(2027, 0, 2, 12);
    const first = new Date(noon).getHours();
    for (const zone of ['Asia/Seoul', 'America/New_York']) {
      process.env.TZ = zone;
      expect(new Date(noon).getHours()).toBe(zone === 'Asia/Seoul' ? 21 : 7);
      restoreTimeZone();
      expect(new Date(noon).getHours()).toBe(first);
    }
  });

  it('is asked for every minute, for the process itself', () => {
    vi.useFakeTimers();
    const real = process.env;
    const own = env({});
    process.env = own.env;
    try {
      followTimeZone();
      expect(own.deleted).toHaveLength(0);
      vi.advanceTimersByTime(3 * 60_000);
      expect(own.deleted).toEqual(['TZ', 'TZ', 'TZ']);
    } finally {
      process.env = real;
    }
  });
});
