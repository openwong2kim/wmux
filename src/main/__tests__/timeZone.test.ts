// What a changed zone does to Date needs a running Electron and another system
// zone; here: when it is asked for, and that a TZ of the owner's stays.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followTimeZone, readTimeZone } from '../timeZone';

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
