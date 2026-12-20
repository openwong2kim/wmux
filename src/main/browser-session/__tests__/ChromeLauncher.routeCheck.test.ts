import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A protected start proves its traffic reaches the proxy with a probe tab.
// A cold Chrome can take seconds to open that tab, and a stalled runner can
// hold the probe itself for longer than 10 s. The answer is the proxy seeing
// the probe, or Chrome reporting the navigation ended elsewhere; a clock only
// stops a Chrome that reports nothing. A fake transport and proxy stand in
// for Chrome.

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0' }, autoUpdater: {}, ipcMain: {}, net: {}, shell: {} }));

import { ChromeLauncher } from '../ChromeLauncher';
import type { ChromeTransport } from '../ChromeTransport';
import { CHROME_START_CEILING_MS, CHROME_START_RPC_TIMEOUT_MS } from '../../../shared/chromeStart';

const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/**
 * A Chrome that opens the probe tab after `tabMs` and whose request reaches
 * the proxy `probeMs` after the navigation starts (never, for Infinity). The
 * proxy answers 204, which Chrome reports as an aborted navigation. With
 * `elsewhereMs`, something other than the proxy answers the probe then. With
 * `attach: 'never'`, Chrome answers nothing on the probe tab at all, nor
 * the closing of it. Every
 * command fails after the connection's own timeout, as on a real connection.
 */
function rig(tabMs: number, probeMs: number, elsewhereMs?: number, opts: { attach?: 'never' } = {}) {
  let hitAt = Infinity;
  let timeoutMs = Infinity;
  const never = new Promise<never>(() => undefined);
  const answer = (method: string): Promise<unknown> => {
      if (method === 'Target.createTarget') return later(tabMs, { targetId: 'PROBE' });
      if (method === 'Target.attachToTarget') return opts.attach === 'never' ? never : Promise.resolve({ sessionId: 'S' });
      if (method === 'Target.closeTarget' && opts.attach === 'never') return never;
      if (method === 'Page.navigate') {
        if (elsewhereMs !== undefined) return later(elsewhereMs, { frameId: 'F' });
        hitAt = Date.now() + probeMs;
        return Number.isFinite(probeMs) ? later(probeMs + 50, { frameId: 'F', errorText: 'net::ERR_ABORTED' }) : never;
      }
      return Promise.resolve({});
  };
  const socket = {
    on: () => () => undefined,
    close: () => undefined,
    send: (method: string) => {
      const timedOut = new Promise<never>((_resolve, reject) => {
        if (Number.isFinite(timeoutMs)) setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      });
      return Promise.race([timedOut, answer(method)]);
    },
  };
  const transport = {
    kind: 'pipe',
    port: 0,
    browserEndpoint: async () => 'pipe:',
    connect: (_endpoint: string, o: { timeoutMs?: number }) => {
      timeoutMs = o.timeoutMs ?? Infinity;
      return socket;
    },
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

  it('a probe the proxy never sees, from a Chrome that reports nothing, is refused once the check\'s allowance runs out', async () => {
    const verify = rig(9_000, Infinity);
    let result: string | null | undefined;
    const done = outcome(verify(Date.now() + 30_000), 0).then((r) => { result = r; });
    // Still waiting well past where a clock started at the tab (9 s + 10 s) had refused.
    await vi.advanceTimersByTimeAsync(39_000);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_001);
    await done;
    expect(result).toBe('route-check: proxy route not proven (no-answer)');
  });

  // The probe connection's own command timeout is a backstop, not a second
  // clock: it used to end within milliseconds of the check's allowance, and on
  // a loaded runner it fired first and named the refusal cdp-error (CI,
  // 2026-12-19). A command still waiting at the deadline is Chrome answering
  // nothing, which is no-answer.
  it('a Chrome that answers nothing on the probe tab is refused as no-answer, not as a connection error', async () => {
    const verify = rig(0, Infinity, undefined, { attach: 'never' });
    let result: string | null | undefined;
    const done = outcome(verify(Date.now() + 30_000), 0).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(39_999);
    expect(result).toBeUndefined();
    // The tab's close is not answered either: it waits its own second, not
    // the connection's whole command timeout.
    await vi.advanceTimersByTimeAsync(1_002);
    await done;
    expect(result).toBe('route-check: proxy route not proven (no-answer)');
  });

  // A stalled Windows runner held a routed probe for more than 10 s after its
  // tab opened (issue #3841): the proxy saw it, after the clock had refused.
  it('a routed probe that reaches the proxy 15 s after its tab is proven', async () => {
    const verify = rig(10, 15_000);
    expect(await outcome(verify(Date.now() + 30_000), 16_000)).toBeNull();
  });

  it('a probe answered by something other than the proxy is refused as soon as Chrome says so', async () => {
    const verify = rig(10, Infinity, 500);
    expect(await outcome(verify(Date.now() + 30_000), 600)).toBe('route-check: proxy route not proven (answered-elsewhere)');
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
