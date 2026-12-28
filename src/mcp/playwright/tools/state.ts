import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Page } from 'playwright-core';
import { releaseResizedPage, resizeWindowPage, resizedSize, restoreResizedPage } from '../viewportSize';
import { z } from 'zod';
import { loadPlaywright } from '../lazyPlaywright';
import { PlaywrightEngine } from '../PlaywrightEngine';
import { withAutomationLease } from '../automationLease';
import {
  isProtectedScope,
  protectedCookieAllowed,
  protectedRefusal,
  protectedUrlAllowed,
} from '../protectedPane';
import { matchSensitiveCookieDomain, matchSensitiveDomain } from '../security';
import { bypassRefusal, consentHostOf, requestBrowserConsent } from '../consent';
import { evalFunctionOrRpc } from '../page-eval';
import { evaluateIsolated } from '../isolated-eval';
import { isChromiumUserAgent } from '../../../shared/uaMetadata';
import { describeToolError } from '../toolError';
import {
  applyUserAgentEmulation,
  clearUserAgentEmulation,
  hasUserAgentEmulation,
  resizePresetPage,
} from '../ua-emulation';
import {
  allowScopedRpcFallback,
  sendScopedBrowserRpc,
  type BrowserTargetScope,
  type BrowserToolDeps,
} from '../browserScope';

/**
 * The viewport a page had before a device preset replaced it (#1357).
 *
 * `device: null` used to clear the UA and tell the caller to run
 * browser_resize, so the page stayed at the phone's width: its media queries
 * and touch checks kept matching the preset, and a manual resize afterwards
 * landed the layout between breakpoints. Remembering the size here is what
 * lets the reset put it back in the same call. Keyed weakly, so a closed page
 * takes its entry with it.
 *
 * `null` is a recorded value, not a missing one: it means the page had no
 * Playwright viewport at all and followed its window — which is every page the
 * chrome backend drives. Such a page must never be given one, because
 * Playwright has no way to hand a pinned viewport back to the window: the reset
 * could then only keep the phone's size, and re-applying it dropped the real
 * devicePixelRatio to 1 (#1357, found on the chrome backend after the first fix).
 */
const prePresetViewport = new WeakMap<Page, { width: number; height: number } | null>();

/** Used only when a reset finds neither a remembered nor a current viewport. */
const DEFAULT_RESET_VIEWPORT = { width: 1280, height: 720 };

/**
 * What the page itself reports, read after an emulate call so the caller sees
 * the real state rather than the summary of what was asked for.
 */
const DEVICE_PROBE_EXPRESSION =
  '({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio,'
  + ' touch: navigator.maxTouchPoints })';

interface DeviceProbe {
  w: number;
  h: number;
  dpr: number;
  touch: number;
}

/** Format a probe reading, or undefined when the page could not be asked. */
export function formatDeviceProbe(probe: DeviceProbe | null | undefined): string | undefined {
  if (!probe || typeof probe.w !== 'number' || typeof probe.h !== 'number') return undefined;
  return `probe=${probe.w}x${probe.h} dpr=${probe.dpr} maxTouchPoints=${probe.touch}`;
}

async function deviceProbeLine(page: Page): Promise<string | undefined> {
  try {
    const probe = await evaluateIsolated<DeviceProbe>(page, DEVICE_PROBE_EXPRESSION);
    return formatDeviceProbe(probe);
  } catch {
    // A probe that cannot be read must not fail the emulation it describes.
    return undefined;
  }
}

// Optional surfaceId schema reused across tools
const optionalSurfaceId = z
  .string()
  .optional()
  .describe('Omit for the surface you opened last.');

// Module-scope parameter shapes: hoisted out of the per-registration path so
// every createWmuxServer() instance shares one set of zod schema objects.
const BROWSER_COOKIES_SHAPE = {
  action: z.enum(['get', 'set', 'clear']),
  url: z
    .string()
    .optional()
    .describe('Filter by URL, for "get".'),
  cookies: z
    .array(
      z.object({
        name: z.string(),
        value: z.string(),
        domain: z.string().optional(),
        path: z.string().optional(),
      }),
    )
    .optional()
    .describe('For "set".'),
  allowSensitiveDomains: z
    .boolean()
    .optional()
    .describe('Ask the user to allow sensitive-domain reads. Default false.'),
  surfaceId: optionalSurfaceId,
};

const BROWSER_STORAGE_SHAPE = {
  type: z.enum(['local', 'session']),
  action: z.enum(['get', 'set', 'clear']),
  key: z
    .string()
    .optional()
    .describe('Omit on "get" to return every entry.'),
  value: z
    .string()
    .optional()
    .describe('For "set".'),
  allowSensitiveDomains: z
    .boolean()
    .optional()
    .describe('Ask the user to allow sensitive-domain reads. Default false.'),
  surfaceId: optionalSurfaceId,
};

const BROWSER_EMULATE_SHAPE = {
  offline: z.boolean().optional(),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe('Extra headers on every request.'),
  credentials: z
    .object({
      username: z.string(),
      password: z.string(),
    })
    .nullable()
    .optional()
    .describe('Basic/Digest auth; null clears.'),
  geo: z
    .object({
      latitude: z.number(),
      longitude: z.number(),
      accuracy: z.number().optional(),
    })
    .nullable()
    .optional()
    .describe('Geolocation; null clears.'),
  media: z
    .enum(['dark', 'light', 'no-preference'])
    .nullable()
    .optional()
    .describe('Color-scheme emulation; null resets.'),
  timezone: z
    .string()
    .nullable()
    .optional()
    .describe('e.g. "America/New_York"; null resets.'),
  locale: z
    .string()
    .nullable()
    .optional()
    .describe('e.g. "en-US"; null resets.'),
  device: z
    .string()
    .nullable()
    .optional()
    .describe('Playwright device preset, e.g. "iPhone 13"; null resets.'),
  surfaceId: optionalSurfaceId,
};

const BROWSER_RESIZE_SHAPE = {
  width: z.number().describe('Pixels.'),
  height: z.number().describe('Pixels.'),
  surfaceId: optionalSurfaceId,
};

// ---------------------------------------------------------------------------
// Packaged RPC fallback (#111)
// ---------------------------------------------------------------------------
//
// On packaged builds playwright-core cannot surface the guest <webview> as a
// Playwright Page, so engine.getPage() returns null. These state tools then
// route the same operation through the main-process CDP channel (browser.* RPC),
// exactly as the extraction/capture tools already do (#105/#106). Each tool tries
// the Playwright Page first and falls back to RPC only when no Page is available.

/** Current page URL, transport-agnostic. Used for sensitive-domain checks. */
async function currentUrl(page: Page | null, scope: BrowserTargetScope): Promise<string> {
  if (page) return page.url();
  try {
    const r = await sendScopedBrowserRpc<{ value: unknown }>('browser.evaluate', scope, {
      expression: 'location.href',
    });
    return typeof r.value === 'string' ? r.value : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Protected panes: sensitive sites
// ---------------------------------------------------------------------------

/**
 * The sensitive site a URL or cookie domain belongs to, canonical (so a
 * trailing dot or letter case cannot slip past the list), or null.
 */
export function protectedSensitiveHost(urlOrDomain: string | undefined): string | null {
  const host = consentHostOf(urlOrDomain ?? '');
  return host && matchSensitiveDomain(host) ? host : null;
}

/** The same for a cookie's domain, which a sensitive site also reads when it
 *  is that site's parent domain (`.naver.com` for mail.naver.com). */
export function protectedSensitiveCookieHost(domain: string | undefined): string | null {
  const host = consentHostOf(domain ?? '');
  return host ? matchSensitiveCookieDomain(host) : null;
}

/**
 * On a protected pane the operator answers for sensitive sites; the agent's
 * allowSensitiveDomains flag only asks. One question names every site the
 * operation touches, and approving it opens those sites alone.
 */
async function consentToSensitive(scope: BrowserTargetScope, tool: string, hosts: Iterable<string>, verb: string): Promise<void> {
  const unique = [...new Set(hosts)];
  if (unique.length === 0) return;
  await requestBrowserConsent(scope, tool, {
    action: 'sensitive',
    hosts: unique,
    detail: `${tool} ${verb}`,
  });
}

/** The most sites one question can name (main refuses more). */
const MAX_CONSENT_HOSTS = 20;

/**
 * On an unprotected pane allowSensitiveDomains only asks: one question names
 * every sensitive site the call would reveal, and nothing is revealed without
 * the operator's yes. A call that touches no sensitive site asks nobody.
 */
async function consentToSensitiveBypass(scope: BrowserTargetScope, tool: string, hosts: Iterable<string>): Promise<void> {
  const unique = [...new Set(hosts)];
  if (unique.length === 0) return;
  if (unique.length > MAX_CONSENT_HOSTS) {
    throw bypassRefusal(tool, `the call would reveal data of ${unique.length} sensitive sites, more than one question can name; pass url to name one site`);
  }
  await requestBrowserConsent(scope, tool, {
    action: 'sensitive',
    hosts: unique,
    detail: `${tool} get`,
    unprotected: true,
  });
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * A device preset's screen size, which differs from its viewport (an iPhone 13
 * is 390x664 of viewport inside a 390x844 screen). Playwright's device table
 * ships it, but its public `DeviceDescriptor` type does not list the field, so
 * it is read through a narrowing rather than assumed present.
 */
function screenOf(
  descriptor: { viewport: { width: number; height: number } },
): { width: number; height: number } | undefined {
  const screen = (descriptor as { screen?: { width?: number; height?: number } }).screen;
  return typeof screen?.width === 'number' && typeof screen?.height === 'number'
    ? { width: screen.width, height: screen.height }
    : undefined;
}

/**
 * Register state-management MCP tools on the given server.
 *
 * Tools:
 *  - browser_cookies  -- get, set, or clear cookies
 *  - browser_storage  -- get, set, or clear localStorage / sessionStorage
 *  - browser_emulate  -- apply various emulation settings
 *  - browser_resize   -- change the viewport size
 */
export function registerStateTools(server: McpServer, deps: BrowserToolDeps): void {
  const engine = PlaywrightEngine.getInstance();

  // -----------------------------------------------------------------------
  // browser_cookies
  // -----------------------------------------------------------------------
  server.tool(
    'browser_cookies',
    'Get, set, or clear cookies. Sensitive domains (email, banking, auth) are blocked on read and redacted unless allowSensitiveDomains:true and the user allows it.',
    BROWSER_COOKIES_SHAPE,
    async ({ action, url, cookies, allowSensitiveDomains, surfaceId }) => withAutomationLease(deps, surfaceId, async (scope) => {
      try {
        // Playwright Page when available (dev), else CDP over RPC (packaged, #111).
        // 'get' is a read; set/clear write, and on Live Chrome a cookie write
        // aimed at someone else's tab is refused before it reaches the page.
        const page = await engine
          .getPageForScope(scope, { intent: action === 'get' ? 'read' : 'write' })
          .catch(allowScopedRpcFallback);

        // The write gate above proves the agent may write to THIS tab. A
        // cookie write is not a tab write: `page.context()` on Live Chrome is
        // the user's whole profile, so `clearCookies()` logs them out of every
        // site and `addCookies()` plants cookies every tab will send. With the
        // agent-window policy in force there is no tab-sized version of this
        // mutation to allow, so it is refused as a scope refusal.
        // Protected pane: cookies of the allowed hosts only, on every action and
        // with or without a URL. The RPC lane is refused by main outright.
        const isProtected = isProtectedScope(scope);
        if (isProtected && !page) {
          throw protectedRefusal('browser_cookies', 'cookies are reachable only through the pane\'s own browser page');
        }
        if (isProtected && url && !protectedUrlAllowed(scope, url)) {
          throw protectedRefusal('browser_cookies', "that host is not on this pane's allowed list");
        }
        const refuseProfileWideWriteOnLive = async (verb: 'set' | 'clear'): Promise<void> => {
          if (!(await engine.isLiveWriteConfined(scope.workspaceId))) return;
          throw new Error(
            `agent_window_scope: browser_cookies ${verb} on Live Chrome changes the shared browser ` +
              "profile — every tab and every site, not just this workspace's tabs — so it is refused " +
              'while liveWriteScope is "agent". Ask the user to change the cookie in Chrome, or have ' +
              'the operator set liveWriteScope to "all" in browser-backend.json.',
          );
        };

        switch (action) {
          case 'get': {
            if (url) {
              const sensitive = isProtected ? protectedSensitiveHost(url) : matchSensitiveDomain(url);
              if (sensitive && !allowSensitiveDomains) {
                throw new Error(
                  `browser_cookies get blocked: "${sensitive}" is on the sensitive-domain blocklist (email / banking / auth). ` +
                  `Pass allowSensitiveDomains:true to ask the user to allow it.`,
                );
              }
            }
            const allCookies: Array<{ domain?: string; value: string; [k: string]: unknown }> = page
              ? await page.context().cookies(url ? [url] : [])
              : (await sendScopedBrowserRpc<{
                  cookies: Array<{ domain?: string; value: string }>;
                }>('browser.cookies', scope, {
                  action: 'get',
                  urls: url ? [url] : [],
                })).cookies;
            const visible = isProtected
              ? allCookies.filter((c) => protectedCookieAllowed(scope, c.domain))
              : allCookies;
            if (isProtected) {
              // Values of sensitive sites are shown only with the operator's
              // consent for exactly those sites; without the flag they stay
              // redacted and nobody is asked.
              const sensitiveHosts = new Set<string>();
              for (const c of visible) {
                const h = protectedSensitiveCookieHost(c.domain);
                if (h) sensitiveHosts.add(h);
              }
              const urlHost = url ? protectedSensitiveHost(url) : null;
              if (urlHost) sensitiveHosts.add(urlHost);
              if (allowSensitiveDomains) await consentToSensitive(scope, 'browser_cookies', sensitiveHosts, 'get');
              const reveal = allowSensitiveDomains === true;
              const shown = visible.map((c) =>
                protectedSensitiveCookieHost(c.domain) && !reveal ? { ...c, value: '<REDACTED sensitive-domain>' } : c,
              );
              return {
                content: [{ type: 'text' as const, text: JSON.stringify(shown, null, 2) }],
              };
            }
            if (allowSensitiveDomains) {
              const revealed = visible.flatMap((c) => {
                const hit = matchSensitiveDomain(c.domain ?? '');
                return hit ? [hit] : [];
              });
              const urlHit = url ? matchSensitiveDomain(url) : null;
              await consentToSensitiveBypass(scope, 'browser_cookies', urlHit ? [urlHit, ...revealed] : revealed);
            }
            const safe = visible.map((c) => {
              const hit = matchSensitiveDomain(c.domain ?? '');
              if (hit && !allowSensitiveDomains) {
                return { ...c, value: '<REDACTED sensitive-domain>' };
              }
              return c;
            });
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(safe, null, 2),
                },
              ],
            };
          }

          case 'set': {
            if (!cookies || cookies.length === 0) {
              throw new Error('No cookies provided for "set" action.');
            }

            // Playwright (and CDP Network.setCookies) require url or domain+path
            // per cookie. In RPC mode page is null, so we leave url undefined for
            // bare cookies and the handler defaults it to the live page URL.
            const cookiesToAdd = cookies.map((c) => ({
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path ?? '/',
              url: !c.domain ? (url ?? (page ? page.url() : undefined)) : undefined,
            }));

            if (
              isProtected
              && cookiesToAdd.some((c) =>
                c.domain ? !protectedCookieAllowed(scope, c.domain) : !c.url || !protectedUrlAllowed(scope, c.url),
              )
            ) {
              throw protectedRefusal('browser_cookies', "a cookie names a host that is not on this pane's allowed list");
            }
            if (isProtected) {
              await consentToSensitive(
                scope,
                'browser_cookies',
                cookiesToAdd.flatMap((c) => {
                  const h = c.domain ? protectedSensitiveCookieHost(c.domain) : protectedSensitiveHost(c.url);
                  return h ? [h] : [];
                }),
                'set',
              );
            }
            if (page) {
              await refuseProfileWideWriteOnLive('set');
              await page.context().addCookies(cookiesToAdd);
            } else {
              await sendScopedBrowserRpc('browser.cookies', scope, {
                action: 'set',
                cookies: cookiesToAdd,
              });
            }

            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Set ${cookies.length} cookie(s).`,
                },
              ],
            };
          }

          case 'clear': {
            if (page && isProtected) {
              // Only the allowed hosts' cookies, never the whole profile; a
              // sensitive site's only with the operator's consent.
              const context = page.context();
              const targets = (await context.cookies()).filter((c) => protectedCookieAllowed(scope, c.domain));
              await consentToSensitive(
                scope,
                'browser_cookies',
                targets.flatMap((c) => {
                  const h = protectedSensitiveCookieHost(c.domain);
                  return h ? [h] : [];
                }),
                'clear',
              );
              for (const c of targets) {
                await context.clearCookies({ name: c.name, domain: c.domain, path: c.path });
              }
            } else if (page) {
              await refuseProfileWideWriteOnLive('clear');
              await page.context().clearCookies();
            } else {
              await sendScopedBrowserRpc('browser.cookies', scope, {
                action: 'clear',
              });
            }
            return {
              content: [{ type: 'text' as const, text: 'Cookies cleared.' }],
            };
          }

          default:
            throw new Error(`Unknown action: ${action}`);
        }
      } catch (error) {
        const message = describeToolError(error);
        return {
          content: [{ type: 'text' as const, text: message }],
          isError: true,
        };
      }
    }),
  );

  // -----------------------------------------------------------------------
  // browser_storage
  // -----------------------------------------------------------------------
  server.tool(
    'browser_storage',
    'Get, set, or clear local or session storage. Reads on sensitive pages (email, banking, auth) are blocked unless allowSensitiveDomains:true and the user allows it.',
    BROWSER_STORAGE_SHAPE,
    async ({ type, action, key, value, allowSensitiveDomains, surfaceId }) => withAutomationLease(deps, surfaceId, async (scope) => {
      try {
        // browser_storage is pure page.evaluate, so it unifies over the same
        // evaluate transport the extraction tools use: a Playwright Page when
        // available, else browser.evaluate over RPC (packaged builds, #111).
        const page = await engine
          .getPageForScope(scope, { intent: action === 'get' ? 'read' : 'write' })
          .catch(allowScopedRpcFallback);

        const storageName = type === 'local' ? 'localStorage' : 'sessionStorage';
        // Protected pane: storage of an allowed host's page only.
        if (isProtectedScope(scope)) {
          const pageUrl = await currentUrl(page, scope);
          if (!protectedUrlAllowed(scope, pageUrl)) {
            throw protectedRefusal('browser_storage', "the current page is not on this pane's allowed list");
          }
          // A sensitive site's storage: reads need the flag to even ask (as
          // today), and every verb needs the operator's consent.
          const sensitive = protectedSensitiveHost(pageUrl);
          if (sensitive) {
            if (action === 'get' && !allowSensitiveDomains) {
              throw new Error(
                `browser_storage get blocked: current page "${sensitive}" is on the sensitive-domain blocklist (email / banking / auth). ` +
                `Pass allowSensitiveDomains:true to ask the user to allow it.`,
              );
            }
            await consentToSensitive(scope, 'browser_storage', [sensitive], action);
            // Right before dispatch: still that site.
            if (consentHostOf(await currentUrl(page, scope)) !== consentHostOf(pageUrl)) {
              throw protectedRefusal('browser_storage', 'the page moved to another site while the operator was being asked');
            }
          }
        }

        switch (action) {
          case 'get': {
            if (!allowSensitiveDomains && !isProtectedScope(scope)) {
              const sensitive = matchSensitiveDomain(await currentUrl(page, scope));
              if (sensitive) {
                throw new Error(
                  `browser_storage get blocked: current page "${sensitive}" is on the sensitive-domain blocklist (email / banking / auth). ` +
                  `Pass allowSensitiveDomains:true to ask the user to allow it.`,
                );
              }
            }
            // Set when the operator was asked: the host they approved, which
            // the read itself must still be on.
            let approvedHost: string | null | undefined;
            if (allowSensitiveDomains && !isProtectedScope(scope)) {
              const pageUrl = await currentUrl(page, scope);
              // An address that cannot be read cannot be checked: refused,
              // never read as "not sensitive".
              if (!pageUrl) {
                throw bypassRefusal('browser_storage', 'the page address could not be read to check it against the sensitive-domain list');
              }
              const sensitive = matchSensitiveDomain(pageUrl);
              if (sensitive) {
                await consentToSensitiveBypass(scope, 'browser_storage', [sensitive]);
                approvedHost = consentHostOf(pageUrl);
              }
            }
            const read = await evalFunctionOrRpc(
              page,
              ([sName, sKey, withHref]: [string, string | undefined, boolean]) => {
                const storage = (window as any)[sName] as Storage;
                let value: string | null | Record<string, string>;
                if (sKey) {
                  value = storage.getItem(sKey);
                } else {
                  // Return all entries
                  const entries: Record<string, string> = {};
                  for (let i = 0; i < storage.length; i++) {
                    const k = storage.key(i);
                    if (k !== null) {
                      entries[k] = storage.getItem(k) ?? '';
                    }
                  }
                  value = entries;
                }
                // The page's address, read in the same evaluation as the
                // storage, when the operator's approval names a site.
                return withHref ? { href: location.href, value } : value;
              },
              [storageName, key, approvedHost !== undefined] as [string, string | undefined, boolean],
              scope,
            );
            let result = read;
            if (approvedHost !== undefined) {
              const r = read as { href?: unknown; value?: unknown } | null;
              const href = r && typeof r.href === 'string' ? r.href : '';
              if (consentHostOf(href) !== approvedHost) {
                throw bypassRefusal('browser_storage', 'the page moved to another site while the operator was being asked');
              }
              result = r?.value as typeof read;
            }

            const text =
              typeof result === 'string' ? result : JSON.stringify(result, null, 2);

            return {
              content: [{ type: 'text' as const, text: text ?? 'null' }],
            };
          }

          case 'set': {
            if (!key) {
              throw new Error('Key is required for "set" action.');
            }

            await evalFunctionOrRpc(
              page,
              ([sName, sKey, sValue]: [string, string, string]) => {
                const storage = (window as any)[sName] as Storage;
                storage.setItem(sKey, sValue);
              },
              [storageName, key, value ?? ''] as [string, string, string],
              scope,
            );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: `${storageName}.${key} = "${value ?? ''}"`,
                },
              ],
            };
          }

          case 'clear': {
            await evalFunctionOrRpc(
              page,
              (sName: string) => {
                const storage = (window as any)[sName] as Storage;
                storage.clear();
              },
              storageName,
              scope,
            );

            return {
              content: [
                { type: 'text' as const, text: `${storageName} cleared.` },
              ],
            };
          }

          default:
            throw new Error(`Unknown action: ${action}`);
        }
      } catch (error) {
        const message = describeToolError(error);
        return {
          content: [{ type: 'text' as const, text: message }],
          isError: true,
        };
      }
    }),
  );

  // -----------------------------------------------------------------------
  // browser_emulate
  // -----------------------------------------------------------------------
  server.tool(
    'browser_emulate',
    'Apply page emulation settings. Pass only the fields to change.',
    BROWSER_EMULATE_SHAPE,
    async ({ offline, headers, credentials, geo, media, timezone, locale, device, surfaceId }) => withAutomationLease(deps, surfaceId, async (scope) => {
      try {
        const page = await engine.getPageForScope(scope, { intent: 'write' }).catch(allowScopedRpcFallback);
        const applied: string[] = [];

        // Resolve a device preset (if any) up front: both transports need its
        // viewport + user agent, and the lookup throws on an unknown name before
        // any partial emulation is applied.
        // B0: devices lives in the lazy playwright chunk (first use loads it).
        const deviceDescriptor = device ? loadPlaywright().devices[device] : undefined;
        const deviceScreen = deviceDescriptor ? screenOf(deviceDescriptor) : undefined;
        if (device && !deviceDescriptor) {
          throw new Error(
            `Unknown device "${device}". Use a name from Playwright's device list (e.g. "iPhone 13", "Pixel 5").`,
          );
        }

        if (page) {
          const context = page.context();

          // offline
          if (offline !== undefined) {
            await context.setOffline(offline);
            applied.push(`offline=${offline}`);
          }

          // headers
          if (headers !== undefined) {
            await context.setExtraHTTPHeaders(headers);
            applied.push(`headers=${Object.keys(headers).length} header(s)`);
          }

          // credentials
          if (credentials !== undefined) {
            try {
              await context.setHTTPCredentials(credentials as { username: string; password: string } | null);
              applied.push(credentials ? 'credentials=set' : 'credentials=cleared');
            } catch {
              applied.push(
                'credentials=failed (HTTP credentials via context is not supported in CDP mode. Use browser_emulate headers with a Base64-encoded Authorization header instead.)',
              );
            }
          }

          // geo
          if (geo !== undefined) {
            if (geo) {
              await context.setGeolocation(geo);
              await context.grantPermissions(['geolocation']);
              applied.push(`geo=${geo.latitude},${geo.longitude}`);
            } else {
              await context.setGeolocation(null as any);
              applied.push('geo=cleared');
            }
          }

          // media / color scheme
          if (media !== undefined) {
            await page.emulateMedia({
              colorScheme: media as 'dark' | 'light' | 'no-preference' | null,
            });
            applied.push(media ? `colorScheme=${media}` : 'colorScheme=reset');
          }

          // timezone via CDP
          if (timezone !== undefined) {
            const client = await context.newCDPSession(page);
            try {
              await client.send('Emulation.setTimezoneOverride', {
                timezoneId: timezone || '',
              });
              applied.push(timezone ? `timezone=${timezone}` : 'timezone=reset');
            } finally {
              await client.detach().catch(() => undefined);
            }
          }

          // locale via CDP
          if (locale !== undefined) {
            const client = await context.newCDPSession(page);
            try {
              await client.send('Emulation.setLocaleOverride', {
                locale: locale || '',
              });
              applied.push(locale ? `locale=${locale}` : 'locale=reset');
            } finally {
              await client.detach().catch(() => undefined);
            }
          }

          // device preset
          if (device !== undefined) {
            if (deviceDescriptor) {
              // Remember what the preset is about to replace, so `device: null`
              // can put it back instead of leaving the page on a phone width
              // (#1357). Only the first preset in a chain records: two presets
              // in a row must still reset to the pre-emulation desktop size.
              if (!prePresetViewport.has(page)) {
                const before = page.viewportSize();
                prePresetViewport.set(page, before ? { ...before } : null);
              }
              // A window-sized page (chrome backend) gets the preset's size from
              // the device-metrics override applyUserAgentEmulation sends below,
              // which the reset can clear. Pinning a Playwright viewport here
              // instead is what left it stuck at the phone's size.
              const windowSized = prePresetViewport.get(page) === null;
              // The preset below reaches every tab, resized ones included.
              for (const tab of context.pages()) await releaseResizedPage(tab);
              if (!windowSized) {
                await page.setViewportSize(deviceDescriptor.viewport);
              }
              // Apply user agent via extra headers
              await context.setExtraHTTPHeaders({
                ...(headers ?? {}),
                'User-Agent': deviceDescriptor.userAgent,
              });
              // The header alone leaves navigator.userAgentData — and the
              // Sec-CH-UA* headers built from it — answering out of the REAL
              // browser, so an emulated phone announced itself as a phone in
              // one place and as this desktop in the other. ua-emulation holds
              // the CDP session open (the override dies with its session) and
              // re-applies to tabs opened later, matching the context-wide
              // reach of the header above.
              // The UA string and the viewport were the whole of the preset;
              // navigator.platform, devicePixelRatio, maxTouchPoints and the
              // mobile flag stayed on the real machine and contradicted it.
              // The descriptor already carries all four, so hand them over
              // with the UA rather than applying half a device.
              const ok = await applyUserAgentEmulation(
                context,
                page,
                deviceDescriptor.userAgent,
                locale ?? undefined,
                {
                  width: deviceDescriptor.viewport.width,
                  height: deviceDescriptor.viewport.height,
                  deviceScaleFactor: deviceDescriptor.deviceScaleFactor,
                  mobile: deviceDescriptor.isMobile,
                  hasTouch: deviceDescriptor.hasTouch,
                  ...(deviceScreen && {
                    screenWidth: deviceScreen.width,
                    screenHeight: deviceScreen.height,
                  }),
                },
              );
              if (!ok) {
                // Client Hints stay on the real browser's values; the UA header
                // is still applied. Worth reporting, not worth failing on.
                applied.push('clientHints=unavailable (UA header applied without matching hints or device metrics)');
                if (windowSized) {
                  // Without the held session there is no override to carry the
                  // size, so fall back to a Playwright viewport — and forget the
                  // window-sized record, because that viewport cannot be undone
                  // and a reset must not claim it returned to the window.
                  await page.setViewportSize(deviceDescriptor.viewport);
                  prePresetViewport.delete(page);
                  applied.push('note=viewport pinned by Playwright; device:null cannot return this page to its window size');
                }
              }
              applied.push(`device=${device} (${deviceDescriptor.viewport.width}x${deviceDescriptor.viewport.height})`);
              // A Safari/iOS preset on a Chromium browser cannot be made whole:
              // navigator.userAgentData and the Sec-CH-UA* headers are
              // Chromium's own and there is no Safari value to give them. Say
              // so where the caller reads the result, rather than let them
              // assume the identity is seamless.
              // What the touchscreen half of the preset now means for input,
              // said where the caller reads the result: browser_click stops
              // being a mouse press and becomes a real touch sequence, and the
              // two gestures a touchscreen does not have keep the mouse. Only
              // worth saying for a preset that claims touch in the first place.
              // `ok` gates it: without the held session there is no emulated
              // touchscreen to report and nothing to dispatch a tap on.
              if (deviceDescriptor.hasTouch && ok) {
                applied.push(
                  'note=touch is dispatched: browser_click sends touchstart/touchend, so a page gating on touch events sees them. A double click and browser_hover stay mouse input — a touchscreen has neither.',
                );
              }
              if (!isChromiumUserAgent(deviceDescriptor.userAgent)) {
                applied.push(
                  'note=this preset emulates a non-Chromium browser; navigator.userAgentData and Sec-CH-UA* still report Chromium. A Chrome-based preset (e.g. "Pixel 7") gives a consistent mobile identity.',
                );
              }
            } else {
              // A reset has to undo the UA too. Leaving the override and the
              // User-Agent header in place meant a caller who switched to a
              // phone preset and then reset stayed on the mobile identity for
              // every subsequent page.
              if (hasUserAgentEmulation(context)) {
                await clearUserAgentEmulation(context);
                for (const tab of context.pages()) {
                  if (tab !== page && !tab.viewportSize()) await restoreResizedPage(tab).catch(() => null);
                }
                // Re-send the caller's headers without the preset's User-Agent.
                // setExtraHTTPHeaders replaces the whole set, so passing the
                // rest back is what removes just that one.
                await context.setExtraHTTPHeaders({ ...(headers ?? {}) });
                applied.push('userAgent=reset');
              }
              // clearUserAgentEmulation above drops the device metrics and the
              // touch points on the sessions the preset was applied through,
              // but the viewport is Playwright's own and survives it. Put the
              // pre-preset size back here rather than telling the caller to run
              // browser_resize: a page left at the phone width keeps matching
              // the preset's media queries (#1357).
              const hadRecord = prePresetViewport.has(page);
              const remembered = prePresetViewport.get(page);
              prePresetViewport.delete(page);
              const current = page.viewportSize();
              let summary: string;
              // Without a Playwright viewport the size is browser_resize's own
              // or the window's. One Playwright holds was there before the
              // preset (a resize under it adds none); then only Playwright may
              // set the size, or the two disagree.
              const restored = current ? null : await restoreResizedPage(page);
              if (restored) {
                summary = `viewport ${restored.width}x${restored.height} restored`;
              } else if (hadRecord && remembered === null && !current) {
                // Window-sized page: the preset only ever lived in the metrics
                // override, and clearUserAgentEmulation above has already
                // dropped it. Setting any viewport now would pin the page again.
                summary = 'window size restored';
              } else {
                const before = remembered ?? (hadRecord ? resizedSize(page) : undefined);
                const target = before ?? current ?? DEFAULT_RESET_VIEWPORT;
                const how = before
                  ? 'restored'
                  : current
                    ? 'kept (no pre-preset viewport recorded)'
                    : 'default (no pre-preset viewport recorded)';
                await page.setViewportSize(target);
                summary = `viewport ${target.width}x${target.height} ${how}`;
              }
              // The page's media queries and `ontouchstart` checks already ran
              // under the preset, so their results cannot be trusted without a
              // fresh evaluation.
              let reloaded = true;
              await page.reload().catch(() => {
                reloaded = false;
              });
              applied.push(
                `device=reset (${summary}, ${reloaded ? 'reloaded' : 'reload failed'})`,
              );
            }
            // Say what the page actually reports now, on apply and on reset
            // alike, so the caller does not have to trust the summary.
            const probe = await deviceProbeLine(page);
            if (probe) applied.push(probe);
          }
        } else {
          // Packaged RPC fallback (#111). The main-process handler applies each
          // setting over CDP and returns the same `applied` summary. Device
          // presets are resolved here so playwright-core's device table stays out
          // of the main process — only the viewport + UA cross the wire.
          const emulateParams: Record<string, unknown> = {};
          if (offline !== undefined) emulateParams.offline = offline;
          if (headers !== undefined) emulateParams.headers = headers;
          if (credentials !== undefined) emulateParams.credentialsRequested = true;
          if (geo !== undefined) emulateParams.geo = geo;
          if (media !== undefined) emulateParams.media = media;
          if (timezone !== undefined) emulateParams.timezone = timezone;
          if (locale !== undefined) emulateParams.locale = locale;
          if (device !== undefined) {
            if (deviceDescriptor) {
              emulateParams.deviceMetrics = {
                width: deviceDescriptor.viewport.width,
                height: deviceDescriptor.viewport.height,
                // Same reason as the Playwright branch above: without these the
                // packaged lane emulates a phone's UA on a desktop's pixel
                // ratio, touch points and viewport semantics.
                deviceScaleFactor: deviceDescriptor.deviceScaleFactor,
                mobile: deviceDescriptor.isMobile,
                hasTouch: deviceDescriptor.hasTouch,
                ...(deviceScreen && {
                  screenWidth: deviceScreen.width,
                  screenHeight: deviceScreen.height,
                }),
              };
              emulateParams.deviceLabel = `${device} (${deviceDescriptor.viewport.width}x${deviceDescriptor.viewport.height})`;
              emulateParams.userAgent = deviceDescriptor.userAgent;
            } else {
              emulateParams.deviceReset = true;
            }
          }
          const res = await sendScopedBrowserRpc<{ applied: string[] }>(
            'browser.emulate',
            scope,
            emulateParams,
          );
          applied.push(...res.applied);
        }

        if (applied.length === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'No emulation settings provided. Pass at least one option.',
              },
            ],
          };
        }

        return {
          content: [
            {
              type: 'text' as const,
              text: `Emulation applied:\n${applied.map((a) => `  - ${a}`).join('\n')}`,
            },
          ],
        };
      } catch (error) {
        const message = describeToolError(error);
        return {
          content: [{ type: 'text' as const, text: message }],
          isError: true,
        };
      }
    }),
  );

  // -----------------------------------------------------------------------
  // browser_resize
  // -----------------------------------------------------------------------
  server.tool(
    'browser_resize',
    'Resize the viewport.',
    BROWSER_RESIZE_SHAPE,
    async ({ width, height, surfaceId }) => withAutomationLease(deps, surfaceId, async (scope) => {
      try {
        const page = await engine.getPageForScope(scope, { intent: 'write' }).catch(allowScopedRpcFallback);

        if (page) {
          // A page with a Playwright viewport or a device preset keeps that lane:
          // its pixel ratio was chosen, not the display's.
          if (hasUserAgentEmulation(page.context()) && (await resizePresetPage(page, { width, height }))) {
            // Done on the preset's session.
          } else if (page.viewportSize() || hasUserAgentEmulation(page.context())) {
            await releaseResizedPage(page);
            await page.setViewportSize({ width, height });
          } else {
            await resizeWindowPage(page, { width, height });
          }
        } else {
          // Packaged RPC fallback (#111): CDP Emulation.setDeviceMetricsOverride.
          await sendScopedBrowserRpc('browser.resize', scope, {
            width,
            height,
          });
        }

        return {
          content: [
            {
              type: 'text' as const,
              text: `Viewport resized to ${width}x${height}`,
            },
          ],
        };
      } catch (error) {
        const message = describeToolError(error);
        return {
          content: [{ type: 'text' as const, text: message }],
          isError: true,
        };
      }
    }),
  );
}
