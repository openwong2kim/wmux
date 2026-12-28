import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { validateNavigationUrl } from '../../../shared/types';
import { validateResolvedNavigationUrl } from '../../../shared/navigationPolicy';
import { readNavigationPolicy } from '../navigationPolicy';
import { sendRpc } from '../../wmux-client';
import { PlaywrightEngine } from '../PlaywrightEngine';
import {
  ensureOwnSurfaceScope,
  requireBrowserTargetScope,
  sendScopedBrowserRpc,
  type BrowserTargetScope,
  type BrowserToolDeps,
} from '../browserScope';
import { domainFromUrl } from '../../../shared/browserMemory/siteMemory';
import { normalizeUrlKey } from '../../../shared/browserReplay/actionTrace';
import { withAutomationLease } from '../automationLease';
import { assertProtectedNavigation, isProtectedScope } from '../protectedPane';
import { guardUnclaimedDownloads } from '../downloadGuard';
import { describeToolError } from '../toolError';
import {
  EFFECT_TRAILER_NOTE,
  createEffectProbe,
  taggedFailure,
  withEffectTrailer,
} from '../resultTrailer';
import { redactPasswordParams } from '../redact';
import { recordAction } from '../../browser-replay/actionRing';
import { refererFor } from '../../../shared/referer';
import { NavigationNotCommittedError, navigateFromPage } from '../link-navigation';
import { getOpenerKey, noteOpenedSurface } from '../surfaceRouting';
import { BORROW_RPC_TIMEOUT_MS } from '../../../shared/liveWriteScope';
import { CHROME_START_RPC_TIMEOUT_MS } from '../../../shared/chromeStart';
import {
  browserTabsError,
  isBrowserTabsResult,
  type BrowserTabDescriptor,
  type BrowserTabsAction,
  type BrowserTabsErrorResult,
  type BrowserTabsSuccessResult,
} from '../../../shared/browserTabs';

// Optional surfaceId schema reused across tools
const optionalSurfaceId = z
  .string()
  .optional()
  .describe('Omit for the surface you opened last.');

// Module-scope parameter shapes: hoisted out of the per-registration path so
// every createWmuxServer() instance shares one set of zod schema objects
// (per-connection memory reduction). Shapes carry no per-call state — only the
// handlers (which stay inside the register* functions) close over runtime deps.
const BROWSER_NAVIGATE_SHAPE = {
  url: z.string(),
  surfaceId: optionalSurfaceId,
};

const BROWSER_NAVIGATE_BACK_SHAPE = {
  surfaceId: optionalSurfaceId,
};

export const BROWSER_TABS_SHAPE = {
  action: z
    .enum(['list', 'new', 'select', 'close', 'borrow', 'return'])
    .optional()
    .describe('Defaults to "list".'),
  surfaceId: z
    .string()
    .min(1)
    .optional()
    .describe('Opaque ID from "list" or "new". Required for "select", "close", "borrow" and "return".'),
  url: z
    .string()
    .optional()
    .describe('For "new".'),
  scope: z
    .enum(['agent', 'user', 'all'])
    .optional()
    .describe('For "list" on Live Chrome: "agent" = tabs you may write to, "user" = the rest, "all" (default) = both.'),
  tabId: z
    .never()
    .optional()
    .describe('Removed. Use surfaceId.'),
};

/**
 * The error CLASS behind a failed navigation, or null if it was not one.
 *
 * This is the whole attribution rule for the navigation write hook. Several
 * paths in this file return `isError: true` for reasons that are wmux's own —
 * a tabs-tool error, no live page, an unresolved scope — and none of them say
 * anything about the host. Recording those would fill a site's memory with
 * this application's problems.
 *
 * So only two classes qualify, and both mean "the browser actually issued a
 * request to that host and it did not come back": a Playwright TimeoutError,
 * and a Chromium `net::ERR_*` code. The code string itself is the only thing
 * kept — never the message body, never page text.
 */
function navigationErrorClass(error: unknown): string | null {
  const err = error as { name?: unknown; message?: unknown } | null | undefined;
  const message = typeof err?.message === 'string' ? err.message : '';
  const netCode = /net::ERR_[A-Z0-9_]+/.exec(message);
  if (netCode) return netCode[0];
  if (err?.name === 'TimeoutError' || /\bTimeoutError\b/.test(message)) return 'TimeoutError';
  return null;
}

/**
 * How long a navigation result waits for its own failure to be recorded.
 *
 * Fire-and-forget lost the record outright: a stdio MCP process can exit as
 * soon as it has written the tool response, and an in-flight RPC goes with it.
 * Measured — no file at all without a hold, the file present with one — so the
 * write is awaited, briefly.
 *
 * Short, because the cost is paid on a path the agent is already waiting on,
 * and one-and-a-half seconds is generous for a local pipe write. If the bound
 * is hit, the record is abandoned rather than chased: the failure will happen
 * again if it is real, and the agent's error is the thing that must not be
 * held up.
 */
const SITE_MEMORY_RECORD_TIMEOUT_MS = 1500;

/**
 * File a failed navigation against the host that was attempted.
 *
 * Awaited with a bound, never allowed to throw: a navigation that already
 * failed must not fail twice, and must not hang either.
 */
async function recordNavigationFailure(
  deps: BrowserToolDeps,
  surfaceId: string | undefined,
  url: string,
  error: unknown,
  leasedScope?: BrowserTargetScope,
): Promise<void> {
  const errorClass = navigationErrorClass(error);
  if (!errorClass) return;
  const domain = domainFromUrl(url);
  if (!domain) return;
  const scoped = leasedScope ? Promise.resolve(leasedScope) : requireBrowserTargetScope(deps, surfaceId);
  const write = scoped.then((scope) =>
    sendScopedBrowserRpc('browser.siteMemory.record', scope, {
      // A protected pane's record names the epoch it was authorized at, like
      // every other memory completion; main files it in that pane's account
      // namespace, or refuses it if the identity has changed since.
      ...(scope.protection?.protected === true && { policyEpoch: scope.protection.epoch }),
      domain,
      kind: 'failure',
      source: 'navigate',
      // normalizeUrlKey drops the query and the userinfo, so the stored key
      // can never carry a credential or a one-time token.
      urlKey: normalizeUrlKey(url),
      what: 'navigation failed',
      cause: errorClass,
      tryInstead: 'check the host is reachable before starting a flow here',
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      write,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SITE_MEMORY_RECORD_TIMEOUT_MS);
        // The bound must not be the reason the process stays alive.
        timer.unref?.();
      }),
    ]);
  } catch {
    /* memory is bookkeeping; it never fails a navigation */
  } finally {
    if (timer) clearTimeout(timer);
  }
  // The race leaves `write` unhandled when the timeout won, and an unhandled
  // rejection would be reported against a navigation that already returned.
  write.catch(() => undefined);
}

function tabsToolError(result: BrowserTabsErrorResult) {
  return {
    content: [
      {
        type: 'text' as const,
        text: `Error [${result.error.code}]: ${result.error.message}`,
      },
    ],
    isError: true,
  };
}

/**
 * Who opened this tab, from the caller's point of view.
 *
 * `true` — this connection opened it, so it is where an omitted surfaceId
 * lands. `false` — another connection opened it: still reachable by passing
 * its surfaceId (ownership is not a permission boundary), just never the
 * silent default. `"unknown"` — nobody claims it (restored after a restart,
 * opened by a person, or opened before openers were recorded), which makes it
 * the fallback default when this connection has opened nothing.
 *
 * The opener key itself is dropped here: it answers exactly one question, and
 * that answer is this field.
 */
function mineFlag(tab: BrowserTabDescriptor): boolean | 'unknown' {
  if (tab.opener === undefined) return 'unknown';
  return tab.opener === 'mine';
}

function publicTab(tab: BrowserTabDescriptor) {
  return {
    surfaceId: tab.surfaceId,
    paneId: tab.paneId,
    // Live Chrome only: whether this workspace may WRITE to the tab. Absent on
    // the other backends, where every addressable tab is one wmux opened.
    ...(tab.owner !== undefined && { owner: tab.owner }),
    // A private tab (browser_open private:true): in-memory session, never restored.
    ...(tab.private === true && { private: true }),
    // Every rendered tab URL passes through here (list / new / select / close),
    // so this is the single place a credential in a query string or in
    // `scheme://user:pass@host` gets masked before the agent reads it.
    url: redactPasswordParams(tab.url),
    title: tab.title,
    selected: tab.selected,
    mine: mineFlag(tab),
  };
}

function tabsToolSuccess(result: BrowserTabsSuccessResult) {
  let payload: Record<string, unknown>;
  switch (result.action) {
    case 'list':
      payload = { action: result.action, tabs: result.tabs.map(publicTab) };
      break;
    case 'new':
      // #517 external backend: the tab opened in the OS default browser and
      // wmux holds no handle on it — report the delegation honestly instead of
      // inventing a descriptor.
      payload = 'backend' in result
        ? { action: result.action, backend: result.backend, opened: result.opened, url: redactPasswordParams(result.url) }
        : { action: result.action, tab: publicTab(result.tab), ...(result.note !== undefined && { note: result.note }) };
      break;
    case 'select':
      payload = { action: result.action, tab: publicTab(result.tab), ...(result.note !== undefined && { note: result.note }) };
      break;
    case 'close':
      payload = { action: result.action, closed: publicTab(result.closed) };
      break;
    case 'borrow':
      payload = { action: result.action, result: result.result, tab: publicTab(result.tab) };
      break;
    case 'return':
      payload = { action: result.action, surfaceId: result.surfaceId, returned: result.returned };
      break;
  }
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Register navigation-related MCP tools on the given server.
 *
 * Tools:
 *  - browser_navigate      — navigate to a URL
 *  - browser_navigate_back — go back in history
 *  - browser_tabs          — list / new / select / close tabs
 */
/** How a URL opened through {@link openWithDownloadGuard} loaded. */
export type GuardedLoad = { ok: true; url: string } | { ok: false; error: string };

/**
 * Open a tab for `url` (browser_open, browser_tabs new).
 *
 * Main opens a tab by loading its URL straight away, before this lane holds
 * a Page for it, so on an unprotected pane a URL that downloads would be
 * saved before the download guard could be armed. On an unprotected Chrome
 * pane the tab is therefore opened on about:blank, handed out through the
 * engine (which arms the guard, armed again here explicitly), and only then
 * sent to `url`. Main never sees that URL, so its policy is applied here
 * first, as browser_navigate applies it. Everywhere else — a protected pane,
 * another backend, or no URL — main opens it as before.
 *
 * `open` performs the RPC (with the URL, or without it on the guarded path)
 * and `surfaceOf` names the surface it produced.
 */
export async function openWithDownloadGuard<R>(
  deps: BrowserToolDeps,
  tool: string,
  workspaceId: string,
  url: string | undefined,
  open: (url: string | undefined) => Promise<R>,
  surfaceOf: (result: R) => string | undefined,
): Promise<{ result: R; load?: GuardedLoad }> {
  const engine = PlaywrightEngine.getInstance();
  if (!url) return { result: await open(url) };
  let guarded: boolean;
  try {
    guarded = await engine.isUnprotectedChrome(workspaceId);
  } catch (err) {
    // Unknown is not "not Chrome": refused rather than opened unguarded.
    throw taggedFailure(
      'unknown_error',
      `${tool}: the URL was not opened: ${describeToolError(err)}. Retry, or open without a url.`,
    );
  }
  if (!guarded) return { result: await open(url) };
  const policy = await readNavigationPolicy();
  const check = validateNavigationUrl(url, policy);
  if (!check.valid) throw taggedFailure('invalid_params', `URL blocked: ${check.reason}`);
  const resolvedCheck = await validateResolvedNavigationUrl(url, policy);
  if (!resolvedCheck.valid && !resolvedCheck.unresolved) {
    throw taggedFailure('invalid_params', `URL blocked: ${resolvedCheck.reason}`);
  }
  const result = await open(undefined);
  const surfaceId = surfaceOf(result);
  if (!surfaceId) return { result };
  try {
    const finalUrl = await withAutomationLease(deps, surfaceId, async (scope) => {
      // The pane may have become protected since it was asked: its own rule.
      assertProtectedNavigation(scope, tool, url);
      const page = await engine.getPageForScope(scope, { intent: 'write' });
      if (!page) throw new Error(`${tool}: no page resolved for the opened tab`);
      if (!isProtectedScope(scope)) guardUnclaimedDownloads(page);
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      return page.url();
    });
    return { result, load: { ok: true, url: finalUrl } };
  } catch (err) {
    return { result, load: { ok: false, error: describeToolError(err) } };
  }
}

/** The line a guarded load adds to a tool's answer. */
export function describeGuardedLoad(load: GuardedLoad): string {
  return load.ok
    ? `Loaded ${redactPasswordParams(load.url)}`
    : `The tab opened, but loading the URL failed: ${load.error}`;
}

export function registerNavigationTools(server: McpServer, deps: BrowserToolDeps): void {
  // -----------------------------------------------------------------------
  // browser_navigate
  // -----------------------------------------------------------------------
  server.tool(
    'browser_navigate',
    'Navigate to a URL. Returns the final URL after any redirects.' + EFFECT_TRAILER_NOTE,
    BROWSER_NAVIGATE_SHAPE,
    async ({ url, surfaceId }) => {
      // Outside the lease call, because this tool's try/catch is outside it
      // too: a scope refusal raised before the body reaches that catch, and the
      // trailer there is what says nothing was navigated.
      const effect = createEffectProbe();
      // The authorized scope, for the failure record in the catch: on a
      // protected pane it carries the policy epoch main checks the record by.
      let leasedScope: BrowserTargetScope | undefined;
      try {
        // One read per navigation, shared by both halves of the policy below.
        const policy = await readNavigationPolicy();
        const urlCheck = validateNavigationUrl(url, policy);
        if (!urlCheck.valid) {
          return withEffectTrailer(
            {
              content: [{ type: 'text' as const, text: `URL blocked: ${urlCheck.reason}` }],
              isError: true,
            },
            { effect: 'none', code: 'invalid_params' },
          );
        }

        // Leased like every other browser tool (#1063 follow-up): the lease's
        // post-body drain is what attributes this call's own `navigated`
        // events (redirect chains included) to this result instead of the
        // next tool call. The self-echo — a lone navigated matching the URL
        // this result already reports — is suppressed via opts.
        let finalUrl: string | undefined;
        // Set when the in-page (referer-carrying) route did not commit and the
        // plain navigation was used instead: the agent asked for one request
        // and got a differently-shaped one, so the result says so.
        let refererRetryNote: string | undefined;
        return await withAutomationLease(
          deps,
          surfaceId,
          async (scope) => {
            leasedScope = scope;
            // Protected pane: only the allowed hosts, http(s) only. The proxy
            // refuses the request anyway; this refuses the schemes it never
            // sees (file:, javascript:, data:, chrome:, …) and says why.
            assertProtectedNavigation(scope, 'browser_navigate', url);
            // Chrome backend (dogfood P1): the RPC lane cannot target a chrome
            // tab — its fallback would open a NEW tab and report success while
            // the agent keeps reading the old page. Navigate the resolved page
            // over Playwright instead. Builtin keeps the fast RPC lane.
            const engine = PlaywrightEngine.getInstance();
            if ((await engine.resolveWorkspaceBackend(scope.workspaceId)) === 'chrome') {
              // #1359: this lane drives the page directly and never reaches
              // main's `browser.navigate`, which is where the resolving half of
              // the URL policy runs. Without this call, one URL got two
              // verdicts — `browser_tabs new` (always an RPC) refused the
              // hostname its DNS answer put in a blocked range, while
              // `browser_navigate` loaded it. Same policy, same answer.
              //
              // Only a POSITIVE block refuses here: a host that does not
              // resolve is left to the browser, which names the failure better
              // than this guard can (and there is nothing to reach anyway).
              const resolvedCheck = await validateResolvedNavigationUrl(url, policy);
              if (!resolvedCheck.valid && !resolvedCheck.unresolved) {
                throw taggedFailure('invalid_params', `URL blocked: ${resolvedCheck.reason}`);
              }
              const page = await engine.getPageForScope(scope, { intent: 'write' });
              if (!page) {
                throw taggedFailure(
                  'not_supported',
                  'browser_navigate: no chrome page resolved for this scope.',
                );
              }
              // A person reaching this URL by clicking a link arrives with the
              // page they left in the Referer header; page.goto() sends none
              // unless told to. refererFor() decides when there is a real one
              // to send — see shared/referer.
              //
              // But goto with a referer is not a link click: it is an
              // address-bar navigation carrying someone else's Referer, and
              // Chromium labels it `Sec-Fetch-Site: none` + `Sec-Fetch-User:
              // ?1` — a combination that contradicts the header it was given.
              // So when there IS a referer to send, navigate from inside the
              // page instead and let Chromium fill the whole set in agreement
              // (see link-navigation). goto keeps the first navigation, the
              // ones leaving about:blank, and anything the in-page route
              // cannot do.
              const referer = refererFor(page.url(), url);
              if (referer) {
                try {
                  await effect.dispatch(() => navigateFromPage(page, url));
                } catch (error) {
                  // Only one failure may be retried: the one where nothing was
                  // requested. A navigation that was attempted and failed is
                  // the caller's answer — repeating it would issue the same
                  // request twice, which for a download or a one-time token
                  // URL is not a retry but a second consumption.
                  if (!(error instanceof NavigationNotCommittedError)) throw error;
                  refererRetryNote =
                    'referer navigation did not commit; retried without a referer';
                  // Plain address-bar navigation, WITHOUT a referer: the
                  // contradictory pair is worse than the missing header.
                  await effect.dispatch(() => page.goto(url, { waitUntil: 'domcontentloaded' }));
                }
              } else {
                await effect.dispatch(() => page.goto(url, { waitUntil: 'domcontentloaded' }));
              }
              finalUrl = page.url();
              // The landing URL, not the requested one: a trace filed under a
              // redirect's source would never match the page it actually runs
              // against. `url` is what the step replays, so both are kept.
              recordAction(deps, {
                scope,
                tool: 'browser_navigate',
                page,
                args: { url },
                url: finalUrl,
              });
              return withEffectTrailer(
                {
                  content: [
                    {
                      type: 'text' as const,
                      text: refererRetryNote
                        ? `Navigated to ${redactPasswordParams(finalUrl)}\n${refererRetryNote}`
                        : `Navigated to ${redactPasswordParams(finalUrl)}`,
                    },
                  ],
                },
                effect.success(),
              );
            }
            // Builtin RPC lane: settle WHICH surface first. This lane never
            // asks for a Page, so nothing else in the call would resolve the
            // caller's surface, and main answers an unnamed navigate with the
            // workspace's first live session — another agent's tab as often as
            // this one's (live dogfood: agent B's navigate landed on agent A's
            // page). Resolving here also means the recorded action and the
            // baseline keys below describe the surface actually navigated.
            const target = await ensureOwnSurfaceScope(scope);
            // Use RPC for fast, reliable navigation (bypasses Playwright CDP discovery)
            await effect.dispatch(() => sendScopedBrowserRpc('browser.navigate', target, { url }));
            // The RPC resolves on commit (#756); the CDP Page.frameNavigated
            // that feeds the lifecycle ring races it. A short settle lets the
            // post-body drain catch this call's own events — a miss is only a
            // delay (next op's pre-drain), not a loss. Chrome needs none: its
            // in-process mirror is populated before goto() resolves.
            await new Promise((resolve) => setTimeout(resolve, 150));
            // Report where the page actually LANDED (navigate_back's existing
            // pattern): on a redirect the requested URL is not the final one,
            // and the self-echo match needs the final URL to fire. Fall back
            // to the requested URL when the read fails mid-load.
            finalUrl = await sendScopedBrowserRpc<{ value: string }>('browser.evaluate', target, {
              expression: 'location.href',
            }).then((r) => r?.value || url).catch(() => url);
            recordAction(deps, {
              scope: target,
              tool: 'browser_navigate',
              page: null,
              args: { url },
              url: finalUrl,
            });
            return withEffectTrailer(
              {
                content: [{ type: 'text' as const, text: `Navigated to ${redactPasswordParams(finalUrl)}` }],
              },
              effect.success(),
            );
          },
          { redundantNavigationUrl: () => finalUrl, step: true },
        );
      } catch (error) {
        // Only a real network failure to the requested host is remembered —
        // see navigationErrorClass. wmux's own errors reach here too and are
        // deliberately not this site's problem.
        //
        // Awaited: the MCP process may exit the moment this response is
        // written, taking an in-flight RPC with it.
        await recordNavigationFailure(deps, surfaceId, url, error, leasedScope);
        const message = describeToolError(error);
        return withEffectTrailer(
          {
            content: [{ type: 'text' as const, text: message }],
            isError: true,
          },
          effect.failure(error),
        );
      }
    },
  );

  // -----------------------------------------------------------------------
  // browser_navigate_back
  // -----------------------------------------------------------------------
  server.tool(
    'browser_navigate_back',
    'Go back in history. Returns the resulting URL.' + EFFECT_TRAILER_NOTE,
    BROWSER_NAVIGATE_BACK_SHAPE,
    async ({ surfaceId }) => {
      const effect = createEffectProbe();
      try {
        // Leased for the same reason as browser_navigate above: the post-body
        // drain attributes this call's own navigation to this result.
        let finalUrl: string | undefined;
        return await withAutomationLease(
          deps,
          surfaceId,
          async (scope) => {
            // Chrome backend: browser.goBack has no chrome lane — go back on the
            // resolved page over Playwright (dogfood P2).
            const engine = PlaywrightEngine.getInstance();
            if ((await engine.resolveWorkspaceBackend(scope.workspaceId)) === 'chrome') {
              const page = await engine.getPageForScope(scope, { intent: 'write' });
              if (!page) {
                throw taggedFailure(
                  'not_supported',
                  'browser_navigate_back: no chrome page resolved for this scope.',
                );
              }
              // Playwright resolves null when there is no history entry to go
              // back to: nothing moved, and the trailer must say `none` rather
              // than assert an effect that did not happen. A goBack that
              // REJECTED (the wait timed out, the navigation was blocked) is
              // different — the page may or may not have moved — so that one
              // goes out as a failure, which the probe classifies as `unknown`.
              let wentBack: unknown;
              try {
                wentBack = await effect.dispatch(() => page.goBack({ waitUntil: 'domcontentloaded' }));
              } catch (error) {
                finalUrl = page.url();
                return withEffectTrailer(
                  {
                    content: [{ type: 'text' as const, text: `Go back did not complete: ${describeToolError(error)} Current URL: ${redactPasswordParams(finalUrl)}` }],
                    isError: true,
                  },
                  effect.failure(error),
                );
              }
              finalUrl = page.url();
              if (wentBack === null) {
                return withEffectTrailer(
                  {
                    content: [{ type: 'text' as const, text: `Did not go back: no history entry to return to. Current URL: ${redactPasswordParams(finalUrl)}` }],
                  },
                  { effect: 'none' },
                );
              }
              return withEffectTrailer(
                {
                  content: [{ type: 'text' as const, text: `Went back. Current URL: ${redactPasswordParams(finalUrl)}` }],
                },
                effect.success(),
              );
            }
            // Same reason as browser_navigate's builtin lane: this one never
            // asks for a Page, so the surface is settled here rather than left
            // for main to guess.
            const target = await ensureOwnSurfaceScope(scope);
            await effect.dispatch(() => sendScopedBrowserRpc('browser.goBack', target));

            await new Promise((resolve) => setTimeout(resolve, 300));

            // Get current URL
            const urlResult = await sendScopedBrowserRpc<{ value: string }>('browser.evaluate', target, {
              expression: 'location.href',
            });

            finalUrl = urlResult.value;
            return withEffectTrailer(
              {
                content: [{ type: 'text' as const, text: `Navigated back to ${redactPasswordParams(finalUrl)}` }],
              },
              effect.success(),
            );
          },
          { redundantNavigationUrl: () => finalUrl, step: true },
        );
      } catch (error) {
        const message = describeToolError(error);
        return withEffectTrailer(
          {
            content: [{ type: 'text' as const, text: message }],
            isError: true,
          },
          effect.failure(error),
        );
      }
    },
  );

  // -----------------------------------------------------------------------
  // browser_tabs
  // -----------------------------------------------------------------------
  server.tool(
    'browser_tabs',
    'Manage browser surfaces in the calling workspace. On Live Chrome you read every tab but write only to the tabs you opened plus tabs the user lends you: each list row carries owner "agent" / "borrowed" / "user", scope filters the list, borrow asks the user for one of their tabs (they may refuse, or not answer in time) and return gives it back. Address one only by the opaque surfaceId from list or new, never by list position. select moves UI focus only and does NOT retarget the other browser tools, so pass surfaceId explicitly on follow-up calls. selected likewise reports UI focus (always false on the chrome backend), not tool targeting. list rows carry mine: true (you opened it), false (another agent did), or "unknown" (nobody claims it). Omitting surfaceId targets the surface YOU most recently opened; if you opened none, one no other agent opened, or a new one — so to act on any earlier tab pass its surfaceId explicitly.',
    BROWSER_TABS_SHAPE,
    async ({ action, surfaceId, url, scope }) => {
      const resolvedAction: BrowserTabsAction = action ?? 'list';
      try {
        if (resolvedAction !== 'list' && scope !== undefined) {
          return tabsToolError(
            browserTabsError(
              'BROWSER_TABS_INVALID_ARGUMENT',
              `browser_tabs ${resolvedAction} does not accept scope.`,
            ),
          );
        }
        if (
          (resolvedAction === 'select'
            || resolvedAction === 'close'
            || resolvedAction === 'borrow'
            || resolvedAction === 'return')
          && !surfaceId
        ) {
          return tabsToolError(
            browserTabsError(
              'BROWSER_TABS_INVALID_ARGUMENT',
              `browser_tabs ${resolvedAction} requires a surfaceId returned by browser_tabs list.`,
            ),
          );
        }
        if ((resolvedAction === 'list' || resolvedAction === 'new') && surfaceId) {
          return tabsToolError(
            browserTabsError(
              'BROWSER_TABS_INVALID_ARGUMENT',
              `browser_tabs ${resolvedAction} does not accept surfaceId.`,
            ),
          );
        }
        if (resolvedAction !== 'new' && url !== undefined) {
          return tabsToolError(
            browserTabsError(
              'BROWSER_TABS_INVALID_ARGUMENT',
              `browser_tabs ${resolvedAction} does not accept url.`,
            ),
          );
        }
        if (resolvedAction === 'new' && url !== undefined) {
          const urlCheck = validateNavigationUrl(url, await readNavigationPolicy());
          if (!urlCheck.valid) {
            return tabsToolError(
              browserTabsError(
                'BROWSER_TAB_URL_BLOCKED',
                urlCheck.reason ?? 'Browser tab URL is not allowed.',
              ),
            );
          }
        }

        let workspaceId: string;
        try {
          workspaceId = await deps.resolveWorkspaceId();
        } catch (err) {
          // The resolver's own message says why and what to do; keep it.
          return tabsToolError(
            browserTabsError(
              'BROWSER_TABS_WORKSPACE_UNRESOLVED',
              err instanceof Error && err.message ? err.message : 'The calling workspace is unavailable.',
            ),
          );
        }
        if (!workspaceId) {
          return tabsToolError(
            browserTabsError(
              'BROWSER_TABS_WORKSPACE_UNRESOLVED',
              'The calling workspace is unavailable.',
            ),
          );
        }

        const tabsParams = (withUrl: string | undefined) => ({
          action: resolvedAction,
          workspaceId,
          ...(surfaceId && { surfaceId }),
          ...(withUrl !== undefined && { url: withUrl }),
          ...(scope !== undefined && { scope }),
          // Only `new` opens something, but the key rides along on every action
          // so main can answer "is this one mine?" per row on `list` — as a
          // verdict; the key itself never comes back.
          openerKey: getOpenerKey(),
        });
        // `borrow` blocks on a human, so it cannot share the 10 s default: that
        // capped the user's 60 s answer window at ten seconds and reported a
        // prompt still on screen as "temporarily unavailable". `new` may start
        // wmux's own Chrome, which can take up to 30 s on a cold disk: on the
        // default the call failed here while main went on to open the tab, and
        // a retry opened a second one. Every other action keeps the default.
        // Spread rather than a ternary over two calls: only borrow and new carry
        // a timeout argument at all, and every other action reaches sendRpc with
        // exactly the arguments it had before.
        const call = async (withUrl: string | undefined) => {
          const params = tabsParams(withUrl);
          const tabsArgs: [typeof params, number?] =
            resolvedAction === 'borrow' ? [params, BORROW_RPC_TIMEOUT_MS]
              : resolvedAction === 'new' ? [params, CHROME_START_RPC_TIMEOUT_MS] : [params];
          const result = await sendRpc('browser.tabs', ...tabsArgs);
          if (!isBrowserTabsResult(result)) {
            throw new Error('Invalid browser.tabs response from wmux main.');
          }
          // A tab this call created becomes this connection's default target,
          // the same promise browser_open makes. Only creation moves it: select
          // is UI focus, and close leaves the pin to be re-resolved.
          if (result.ok && result.action === 'new' && 'tab' in result) {
            noteOpenedSurface(workspaceId, result.tab.surfaceId);
          }
          return result;
        };
        // `new` with a URL: on an unprotected Chrome pane the tab opens on
        // about:blank and the URL loads once the download guard is armed.
        const { result, load } = resolvedAction === 'new' && url !== undefined
          ? await openWithDownloadGuard(
            deps,
            'browser_tabs',
            workspaceId,
            url,
            call,
            (r) => (r.ok && r.action === 'new' && 'tab' in r ? r.tab.surfaceId : undefined),
          )
          : { result: await call(url), load: undefined };
        if (!result.ok) return tabsToolError(result);
        const out = tabsToolSuccess(result);
        if (!load) return out;
        return {
          ...out,
          content: [...out.content, { type: 'text' as const, text: describeGuardedLoad(load) }],
          ...(!load.ok && { isError: true }),
        };
      } catch (error) {
        const message = describeToolError(error);
        if (/Unknown method:\s*browser\.tabs/i.test(message)) {
          return tabsToolError(
            browserTabsError(
              'BROWSER_TABS_UNSUPPORTED',
              'The connected wmux main process does not support workspace-scoped browser tabs.',
            ),
          );
        }
        // A workspace-scope refusal is TERMINAL and carries its own remedy
        // ("omit workspaceId and this resolves to…", "Do not retry unchanged").
        // #922 PR-C routed browser.tabs through the caller-scope table, which
        // reports a refusal by THROWING — so without this branch the catch-all
        // below would relabel it "temporarily unavailable" and the agent would
        // retry a call that can never succeed, never seeing the one sentence
        // that says how to fix it. Pass the message through verbatim: rewriting
        // a terminal refusal as a transient failure is the exact anti-pattern
        // `scopeRefusalError` exists to prevent.
        if (/BROWSER_SCOPE_REFUSED/.test(message)) {
          return tabsToolError(
            browserTabsError('BROWSER_TABS_SCOPE_REFUSED', message),
          );
        }
        // openWithDownloadGuard's refusal says why the URL was not opened.
        return tabsToolError(
          browserTabsError(
            'BROWSER_TABS_UNAVAILABLE',
            message.includes('the URL was not opened')
              ? message
              : 'Workspace-scoped browser tabs are temporarily unavailable.',
          ),
        );
      }
    },
  );
}
