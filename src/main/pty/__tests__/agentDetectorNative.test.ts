// The line scanner's circuit: a scanner a trial let through reports a later
// failure, so the next detector waits out a cooldown instead of retrying.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeLineScanCritical, openLineScanner } from '../agentDetectorNative';

describe.skipIf(!nativeLineScanCritical())('the line scanner circuit', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('cools down after a failure of a scanner its trial let through', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const open = () => openLineScanner([], [], []);
    open()?.failed();
    expect(open()).toBeNull();
    vi.setSystemTime(1_000_000 + 30_000);
    // The trial: the scanner opens, and the circuit closes.
    const trial = open();
    expect(trial).not.toBeNull();
    trial?.failed();
    expect(open()).toBeNull();
  });
});
