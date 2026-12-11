import { describe, expect, it } from 'vitest';
import { readAgyExhaustedResetAt, readAgyQuota } from '../agyAdapter';

const CAPTURED = Date.parse('2026-10-01T12:00:00Z');

function readerFor(record: unknown) {
  return async (filePath: string) => (filePath.endsWith('agy.json') ? JSON.stringify(record) : null);
}

describe('readAgyQuota reset_in_seconds', () => {
  const record = {
    quotaCapturedAtMs: CAPTURED,
    quota: { 'gemini-pro': { remaining_fraction: 0.5, reset_in_seconds: 600 } },
  };

  it('anchors the reset to the capture time, so it does not move between reads', async () => {
    const first = await readAgyQuota({ homeDir: '/h', now: () => CAPTURED + 60_000, readAgyFile: readerFor(record) });
    const later = await readAgyQuota({ homeDir: '/h', now: () => CAPTURED + 300_000, readAgyFile: readerFor(record) });
    expect(first.windows[0].resetAtMs).toBe(CAPTURED + 600_000);
    expect(later.windows[0].resetAtMs).toBe(CAPTURED + 600_000);
  });

  it('does not take the countdown for the window length', async () => {
    const q = await readAgyQuota({ homeDir: '/h', now: () => CAPTURED, readAgyFile: readerFor(record) });
    expect(q.windows[0].windowMins).toBeNull();
  });

  it('leaves the reset unknown when the record has no capture time', async () => {
    const bare = { quota: record.quota };
    const q = await readAgyQuota({ homeDir: '/h', now: () => CAPTURED, readAgyFile: readerFor(bare) });
    expect(q.windows[0].resetAtMs).toBeNull();
  });
});

describe('readAgyExhaustedResetAt', () => {
  const deps = (record: unknown) => ({ homeDir: '/h', now: () => CAPTURED, readAgyFile: readerFor(record), readAgySettings: async () => null });

  it('is the latest reset among the used-up buckets only', async () => {
    const record = {
      quotaCapturedAtMs: CAPTURED,
      quota: {
        'gemini-5h': { remaining_fraction: 0, reset_time: '2026-10-01T15:00:00Z' },
        'gemini-weekly': { remaining_fraction: 0, reset_time: '2026-10-02T00:00:00Z' },
        '3p-5h': { remaining_fraction: 0.4, reset_time: '2026-10-05T00:00:00Z' },
      },
    };
    expect(await readAgyExhaustedResetAt(deps(record))).toBe(Date.parse('2026-10-02T00:00:00Z'));
  });

  it('a bucket with a sliver left (rounds to 100%) is not used up, so its later reset is not the one', async () => {
    const record = {
      quotaCapturedAtMs: CAPTURED,
      quota: {
        'gemini-5h': { remaining_fraction: 0, reset_time: '2026-10-01T15:00:00Z' },
        'gemini-weekly': { remaining_fraction: 0.004, reset_time: '2026-10-08T00:00:00Z' },
      },
    };
    expect(await readAgyExhaustedResetAt(deps(record))).toBe(Date.parse('2026-10-01T15:00:00Z'));
  });

  it('is null with no bucket used up, or no sensor record', async () => {
    const record = { quota: { 'gemini-5h': { remaining_fraction: 0.2, reset_time: '2026-10-01T15:00:00Z' } } };
    expect(await readAgyExhaustedResetAt(deps(record))).toBeNull();
    expect(await readAgyExhaustedResetAt({ ...deps(null), readAgyFile: async () => null })).toBeNull();
  });
});
