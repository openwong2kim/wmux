import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '../../DaemonClient';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
const setQuotaResetReader = vi.hoisted(() => vi.fn());
vi.mock('../paneUsageLimits', async (importOriginal) => ({
  ...await importOriginal<typeof import('../paneUsageLimits')>(),
  setQuotaResetReader,
}));
const readAgyExhaustedResetAt = vi.hoisted(() => vi.fn(async () => 42));
vi.mock('../../quota/agyAdapter', () => ({ readAgyExhaustedResetAt }));

import { registerUsageLimitHandlers } from '../usageLimit.handler';

function fakeDaemon(): DaemonClient {
  return {
    on: vi.fn(),
    removeListener: vi.fn(),
    listUsageLimits: vi.fn(async () => []),
    updateUsageLimit: vi.fn(async () => true),
  } as unknown as DaemonClient;
}

describe('registerUsageLimitHandlers and the quota reset readers', () => {
  beforeEach(() => { setQuotaResetReader.mockClear(); });

  it('registers a reader for every agent whose quota sensor names a reset (agy), and removes it on cleanup', async () => {
    const cleanup = registerUsageLimitHandlers(fakeDaemon(), () => null);
    const set = setQuotaResetReader.mock.calls.filter(([, fn]) => fn !== null);
    expect(set.map(([agent]) => agent)).toEqual(['agy']);
    expect(await (set[0][1] as () => Promise<number | null>)()).toBe(42);

    setQuotaResetReader.mockClear();
    cleanup();
    expect(setQuotaResetReader.mock.calls).toEqual([['agy', null]]);
  });

  it('registers no reader without a daemon, and cleanup still clears it', () => {
    const cleanup = registerUsageLimitHandlers(undefined, () => null);
    expect(setQuotaResetReader).not.toHaveBeenCalled();
    cleanup();
    expect(setQuotaResetReader.mock.calls).toEqual([['agy', null]]);
  });
});
