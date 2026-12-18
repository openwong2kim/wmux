import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type * as http from 'node:http';
import type { Duplex } from 'node:stream';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChromeLauncher } from '../ChromeLauncher';
import { ProtectedProxy } from '../ProtectedProxy';
import { compileHostPolicy } from '../../../shared/browserHostPolicy';
import { requiredOnThisRunner } from '../../../test-utils/realBrowserHarness';
import { CHROME_TEARDOWN_TIMEOUT_MS, stopChrome, tempChromeProfile, type TempChromeProfile } from '../../../test-utils/chromeProfile';

// ---------------------------------------------------------------------------
// The route check of a protected start, against a REAL Chrome (headless)
// behind the production proxy. The check opens a probe tab on a URL only the
// proxy answers and waits for Chrome's own report of that navigation. Here the
// proxy's handling of the probe request is replaced per case, to stand in for
// a slow machine (the request held 12 s) and for a Chrome whose traffic does
// not end at the proxy (dropped, answered by something else, tab closed). One
// Chrome is told to bypass any proxy. Only a probe the proxy itself saw starts
// protected. A refusal's cause says whether Chrome reported the outcome
// (navigation-failed, answered-elsewhere, tab-gone) or the clock ran out
// (no-answer); the clock's own deadline is pinned in ChromeLauncher.routeCheck.test.ts.
// ---------------------------------------------------------------------------

const CASE_TIMEOUT_MS = 60_000;
const PROBE_DOMAIN = 'wmux-proxy-probe.invalid';

type ProbeHandling = 'normal' | 'held' | 'dropped' | 'elsewhere' | 'tab-closed' | 'silent';

interface ProxyInternals {
  onRequest(req: http.IncomingMessage, res: http.ServerResponse): void;
  onConnect(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
}
const proto = ProtectedProxy.prototype as unknown as ProxyInternals;
const original = { onRequest: proto.onRequest, onConnect: proto.onConnect };

let handling: ProbeHandling = 'normal';
let current: TempChromeProfile | null = null;
let launcher: ChromeLauncher | null = null;
let skipReason: string | null = null;

/** Closes the tabs through the DevTools port, as a user or an extension could. A
 *  tab whose navigation is still pending lists its old URL, so all of them go. */
async function closeTabs(profile: TempChromeProfile): Promise<void> {
  const port = Number(readFileSync(join(profile.dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ id: string; type: string }>;
  for (const t of list.filter((x) => x.type === 'page')) await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
}

/** Runs `go` for a request that is not the probe; handles the probe as the case says. */
function route(url: string | undefined, socket: Duplex, go: () => void, answerElsewhere: () => void): void {
  if (!(url ?? '').includes(PROBE_DOMAIN) || handling === 'normal') return go();
  switch (handling) {
    case 'held':
      setTimeout(go, 12_000);
      return;
    case 'dropped':
      socket.destroy();
      return;
    case 'elsewhere':
      answerElsewhere();
      return;
    case 'tab-closed':
      // Never answered: the tab goes away while Chrome waits.
      if (current) void closeTabs(current).catch(() => undefined);
      return;
    case 'silent':
      // Never answered, and Chrome has nothing to report.
      return;
  }
}

function launch(name: string, args: string[] = []): { launcher: ChromeLauncher; profile: TempChromeProfile } {
  const profile = tempChromeProfile('wmux-route-check-');
  current = profile;
  launcher = new ChromeLauncher(profile.dir, {
    portEnvVar: null,
    profileName: name,
    protectedPortAllowed: () => true,
    protection: () => ({
      matcher: () => compileHostPolicy({ mode: 'allowlist', allow: ['a.test'], block: [] }),
      resolve: (_host, p) => ({ host: '127.0.0.1', port: p }),
    }),
    extraArgs: ['--headless=new', '--use-mock-keychain', '--password-store=basic', ...args],
  });
  return { launcher, profile };
}

/** The refusal's cause, or null when the start was protected. */
async function routeCheck(name: string, args: string[] = []): Promise<string | null> {
  const { launcher: l } = launch(name, args);
  try {
    await l.ensureRunning();
    expect(l.isProtected()).toBe(true);
    return null;
  } catch (err) {
    const cause = (err as { cause?: { site?: string; error?: unknown } }).cause;
    expect(l.isProtected()).toBe(false);
    return `${cause?.site}: ${String(cause?.error)}`;
  }
}

beforeAll(async () => {
  proto.onRequest = function (this: ProxyInternals, req, res) {
    route(req.url, req.socket, () => original.onRequest.call(this, req, res), () => {
      res.writeHead(200, { 'content-type': 'text/html', connection: 'close' });
      res.end('<!doctype html><p>answered by another proxy</p>');
    });
  };
  proto.onConnect = function (this: ProxyInternals, req, socket, head) {
    // An https attempt at the probe is refused by the other proxy, so Chrome falls back to http.
    route(req.url, socket, () => original.onConnect.call(this, req, socket, head), () => socket.destroy());
  };
  // Chrome itself must start here; a refusal below is then the route check's.
  const { launcher: l } = launch('route-check-control');
  try {
    await l.ensureRunning();
  } catch (err) {
    skipReason = `Chrome could not be launched here: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
  }
  await stopChrome(launcher);
  await current?.remove();
  launcher = null;
  current = null;
}, 120_000);

afterEach(async () => {
  handling = 'normal';
  await stopChrome(launcher);
  await current?.remove();
  launcher = null;
  current = null;
}, CHROME_TEARDOWN_TIMEOUT_MS);

afterAll(() => {
  proto.onRequest = original.onRequest;
  proto.onConnect = original.onConnect;
});

function skipUnless(ctx: { skip: (note?: string) => void }): boolean {
  if (!skipReason) return false;
  if (requiredOnThisRunner({ name: 'headless', headless: true })) throw new Error(skipReason);
  ctx.skip(skipReason);
  return true;
}

describe('the route check of a protected start (real Chrome)', { timeout: CASE_TIMEOUT_MS }, () => {
  it('starts protected when the proxy sees the probe 12 s after Chrome sent it (a slow machine)', async (ctx) => {
    if (skipUnless(ctx)) return;
    handling = 'held';
    expect(await routeCheck('route-held')).toBeNull();
  });

  it('refuses, as Chrome reports, when the probe is dropped before the proxy sees it', async (ctx) => {
    if (skipUnless(ctx)) return;
    handling = 'dropped';
    expect(await routeCheck('route-dropped')).toBe('route-check: proxy route not proven (navigation-failed)');
  });

  it('refuses, as Chrome reports, when something other than the proxy answers the probe', async (ctx) => {
    if (skipUnless(ctx)) return;
    handling = 'elsewhere';
    expect(await routeCheck('route-elsewhere')).toBe('route-check: proxy route not proven (answered-elsewhere)');
  });

  // Chrome reads --no-proxy-server over --proxy-server: its traffic never
  // reaches the proxy, as with a managed policy or a proxy extension.
  it('refuses a Chrome whose traffic bypasses the proxy', async (ctx) => {
    if (skipUnless(ctx)) return;
    expect(await routeCheck('route-bypass', ['--no-proxy-server'])).toMatch(/^route-check: proxy route not proven \((navigation-failed|answered-elsewhere)\)$/);
  });

  it('refuses when the probe tab goes away before the proxy sees the probe', async (ctx) => {
    if (skipUnless(ctx)) return;
    handling = 'tab-closed';
    // The tab's end reaches the check as its destruction, as the navigation
    // reported aborted, or as the navigation command failing with the tab.
    expect(await routeCheck('route-tab-closed')).toMatch(/^route-check: proxy route not proven \((tab-gone|navigation-failed|cdp-error)\)$/);
  });

  // The check's allowance: the probe tab by the start ceiling (30 s from the
  // launch), then 10 s. It is the only bound left.
  it('refuses a probe Chrome never reports on, once the check\'s allowance runs out', async (ctx) => {
    if (skipUnless(ctx)) return;
    handling = 'silent';
    expect(await routeCheck('route-silent')).toBe('route-check: proxy route not proven (no-answer)');
  });
});
