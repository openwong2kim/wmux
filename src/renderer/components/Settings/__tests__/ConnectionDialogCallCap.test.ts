// Max calls per task shows only for a connection whose calls go through wmux
// (a remote HTTP one with no key), and only such a connection saves a limit.
import { describe, expect, it } from 'vitest';
import { countsCalls } from '../ConnectionDialog';
import { connectorCountsCalls } from '../../../../shared/botConnector';

const base = { kind: 'remote' as const, remoteTransport: 'http' as const, keys: [] as Array<{ secret: string }>, headers: '' };

describe('countsCalls', () => {
  it('is true for a remote connection that sends no key', () => {
    expect(countsCalls(base as never)).toBe(true);
    expect(countsCalls({ ...base, headers: 'X-Org: acme' } as never)).toBe(true);
  });
  it('is false for a local connection, a key, or an Authorization or Cookie header', () => {
    expect(countsCalls({ ...base, kind: 'stdio' } as never)).toBe(false);
    // An SSE connection never goes through the gateway.
    expect(countsCalls({ ...base, remoteTransport: 'sse' } as never)).toBe(false);
    expect(countsCalls({ ...base, keys: [{ secret: 'IMG_KEY' }] } as never)).toBe(false);
    expect(countsCalls({ ...base, headers: 'Authorization: Bearer x' } as never)).toBe(false);
    expect(countsCalls({ ...base, headers: 'cookie: a=b' } as never)).toBe(false);
  });
});

describe('connectorCountsCalls (the rule main applies on save)', () => {
  it('is false for a local connection, a key, or an Authorization or Cookie header', () => {
    expect(connectorCountsCalls({ remote: true, hasKeys: false, headerNames: ['X-Org'] })).toBe(true);
    expect(connectorCountsCalls({ remote: false, hasKeys: false, headerNames: [] })).toBe(false);
    expect(connectorCountsCalls({ remote: true, hasKeys: true, headerNames: [] })).toBe(false);
    expect(connectorCountsCalls({ remote: true, hasKeys: false, headerNames: ['authorization'] })).toBe(false);
    expect(connectorCountsCalls({ remote: true, hasKeys: false, headerNames: [' Cookie '] })).toBe(false);
  });
});
