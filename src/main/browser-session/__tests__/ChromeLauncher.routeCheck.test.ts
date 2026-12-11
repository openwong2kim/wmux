import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A protected start proves its traffic reaches the proxy with a probe tab.
// A cold Chrome can take seconds to open that tab; the probe's own bound runs
// from when the tab exists, so a slow tab does not eat it. A fake transport
// and proxy stand in for Chrome.

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0' }, autoUpdater: {}, ipcMain: {}, net: {}, shell: {} }));

import { ChromeLauncher } from '../ChromeLauncher';
import type { ChromeTransport } from '../ChromeTransport';
import { CHROME_START_CEILING_MS, CHROME_START_RPC_TIMEOUT_MS } from '../../../shared/chromeStart';

const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/**
 * A Chrome that opens the probe tab after `tabMs` and whose request reaches
 * the proxy `probeMs` after that (never, for Infinity).
 */
function rig(tabMs: number, probeMs: number) {
  let hitAt = Infinity;
  const socket = {
    on: () => () => undefined,
    close: () => undefined,
    send: (method: string) => {
      if (method !== 'Target.createTarget') return Promise.resolve({});
      return later(tabMs, { targetId: 'PROBE' }).then((r) => {
        hitAt = Date.now() + probeMs;
        return r;
      });
    },
  };
  const transport = {
    kind: 'pipe',
    port: 0,
    browserEndpoint: async () => 'pipe:',
    connect: () => socket,
  } as unknown as ChromeTransport;
  const proxy = {
    isRunning: () => true,
    armProbe: () => ({
      url: 'http://probe.invalid/',
      seen: (ms: number) => {
        const wait = Math.max(0, Math.min(hitAt, Date.now() + ms) - Date.now());
        return later(wait, null).then(() => Date.now() >= hitAt);
      },
      dispose: () => undefined,
    }),
  };
  const launcher = new ChromeLauncher('/tmp/route-check-profile', { profileName: 'route-check' });
  const inner = launcher as unknown as { bound: unknown; proxy: unknown; verifyProxyRoute: (tabBy: number) => Promise<void> };
  inner.bound = { transport, ready: true };
  inner.proxy = proxy;
  return (tabBy: number) => inner.verifyProxyRoute(tabBy);
}

/** The route check's outcome: null when proven, else its refusal. */
async function outcome(run: Promise<void>, advanceMs: number): Promise<string | null> {
  const settled = run.then(() => null, (err: unknown) => {
    const cause = (err as { cause?: { site?: string; error?: unknown } }).cause;
    return `${cause?.site}: ${String(cause?.error)}`;
  });
  await vi.advanceTimersByTimeAsync(advanceMs);
  return settled;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('verifyProxyRoute: the probe tab and the probe', () => {
  // Measured on a cold Windows start: the probe tab took 7.5 s to open, and
  // the proxy saw the probe about 1 s after it.
  it('a slow probe tab does not eat the probe\'s own bound', async () => {
    const verify = rig(9_000, 1_500);
    expect(await outcome(verify(Date.now() + 10_000), 20_000)).toBeNull();
  });

  it('a probe the proxy never sees is still refused, once its bound runs out after the tab', async () => {
    const verify = rig(9_000, Infinity);
    const result = outcome(verify(Date.now() + 30_000), 40_000);
    expect(await result).toBe('route-check: proxy route not proven (no-answer)');
  });

  it('a fast tab and probe are proven at once', async () => {
    const verify = rig(10, 400);
    expect(await outcome(verify(Date.now() + 10_000), 1_000)).toBeNull();
  });

  it('a tab that opens only after its deadline is refused at the deadline, not waited on', async () => {
    const verify = rig(15_000, 100);
    const result = outcome(verify(Date.now() + 10_000), 10_001);
    expect(await result).toBe('route-check: proxy route not proven (no-tab)');
  });

  // The caller's RPC that starts Chrome waits for the start (ready by the
  // ceiling), the restored-tab pass (a few seconds once Chrome is up), the
  // probe tab (at least 10 s from the check) and the probe (10 s after it).
  it('the start RPC allowance covers a protected start that uses every bound', () => {
    expect(CHROME_START_RPC_TIMEOUT_MS).toBeGreaterThanOrEqual(CHROME_START_CEILING_MS + 5_000 + 10_000 + 10_000);
  });
});
