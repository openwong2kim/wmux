import { describe, expect, it, vi } from 'vitest';
import { waitForDaemonInPlace } from '../daemonLauncherCore';

const answers = (...list: unknown[]) => vi.fn(async () => (list.length > 1 ? list.shift() : list[0]) as never);

describe('waitForDaemonInPlace', () => {
  it('waits through the old daemon and the silence until the new one answers under the same pid', async () => {
    const ping = answers({ pid: 7, spawnedByVersion: '1.0.0' }, null, { pid: 7, spawnedByVersion: '2.0.0' });
    expect(await waitForDaemonInPlace(7, '2.0.0', { ping, liveness: () => 'alive' })).toBe(true);
    expect(ping).toHaveBeenCalledTimes(3);
  });
  it('is over at once when the process is gone, so a new one can be started', async () => {
    expect(await waitForDaemonInPlace(7, '2.0.0', { ping: answers(null), liveness: () => 'dead' })).toBe(true);
  });
  it('gives up on a process that neither answers nor ends', async () => {
    expect(await waitForDaemonInPlace(7, '2.0.0', { ping: answers(null), liveness: () => 'unknown', timeoutMs: 150 })).toBe(false);
  });
});
