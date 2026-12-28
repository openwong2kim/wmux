import { describe, it, expect } from 'vitest';
import {
  DAEMON_OWN_RUNTIME_ENV, DAEMON_PROTOCOL, MIN_DAEMON_PROTOCOL, keepOlderDaemon, takeOwnRuntimeFlag, withOwnRuntimeFlag,
} from '../daemonCompat';

const KEPT = { daemonProtocol: 3, ownRuntime: true, liveSessions: 2 };

describe('keepOlderDaemon', () => {
  it('keeps a daemon this app works with while a pane runs in it', () => {
    expect(keepOlderDaemon(KEPT, 3).keep).toBe(true);
    expect(keepOlderDaemon({ ...KEPT, daemonProtocol: 4 }, 3).keep).toBe(true);
  });

  it.each([
    ['no answer', null],
    ['a daemon from before the protocol number', { liveSessions: 2 }],
    ['a protocol that is not a whole number', { ...KEPT, daemonProtocol: '3' }],
    ['a protocol below the minimum', { ...KEPT, daemonProtocol: 2 }],
    ['a daemon run from the installed files', { ...KEPT, ownRuntime: false }],
    ['a daemon that does not say where it runs from', { ...KEPT, ownRuntime: undefined }],
    ['no running pane', { ...KEPT, liveSessions: 0 }],
    ['an unknown number of panes', { ...KEPT, liveSessions: undefined }],
    ['a pane count that is not a number', { ...KEPT, liveSessions: NaN }],
  ])('replaces: %s', (_name, pong) => {
    expect(keepOlderDaemon(pong, 3).keep).toBe(false);
  });

  it('this build keeps a daemon of its own protocol', () => {
    expect(MIN_DAEMON_PROTOCOL).toBeLessThanOrEqual(DAEMON_PROTOCOL);
    expect(keepOlderDaemon({ ...KEPT, daemonProtocol: DAEMON_PROTOCOL }).keep).toBe(true);
  });
});

describe('the own-runtime flag', () => {
  it('is set for a daemon run from its own copy and never inherited by another', () => {
    expect(withOwnRuntimeFlag({ PATH: 'bin' }, true)).toEqual({ PATH: 'bin', [DAEMON_OWN_RUNTIME_ENV]: '1' });
    expect(withOwnRuntimeFlag({ PATH: 'bin', [DAEMON_OWN_RUNTIME_ENV]: '1' }, false)).toEqual({ PATH: 'bin' });
  });

  it('is read once and removed', () => {
    const env: Record<string, string | undefined> = { PATH: 'bin', [DAEMON_OWN_RUNTIME_ENV]: '1' };
    expect(takeOwnRuntimeFlag(env)).toBe(true);
    expect(env).toEqual({ PATH: 'bin' });
    expect(takeOwnRuntimeFlag(env)).toBe(false);
  });
});
