// Max calls per task shows only for a connection whose calls go through wmux
// (a remote one with no key), and only such a connection saves a limit.
import { describe, expect, it } from 'vitest';
import { countsCalls } from '../ConnectionDialog';

const base = { kind: 'remote' as const, keys: [] as Array<{ secret: string }>, headers: '' };

describe('countsCalls', () => {
  it('is true for a remote connection that sends no key', () => {
    expect(countsCalls(base as never)).toBe(true);
    expect(countsCalls({ ...base, headers: 'X-Org: acme' } as never)).toBe(true);
  });
  it('is false for a local connection, a key, or an Authorization or Cookie header', () => {
    expect(countsCalls({ ...base, kind: 'stdio' } as never)).toBe(false);
    expect(countsCalls({ ...base, keys: [{ secret: 'IMG_KEY' }] } as never)).toBe(false);
    expect(countsCalls({ ...base, headers: 'Authorization: Bearer x' } as never)).toBe(false);
    expect(countsCalls({ ...base, headers: 'cookie: a=b' } as never)).toBe(false);
  });
});
