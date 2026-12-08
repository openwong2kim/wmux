import { describe, it, expect } from 'vitest';
import { isAppOnlyDaemonMethod } from '../daemonFirstParty';

describe('daemon.history.search is app-only', () => {
  it('so a refused call gets not_first_party and DaemonClient identifies again', () => {
    expect(isAppOnlyDaemonMethod('daemon.history.search')).toBe(true);
  });
});
