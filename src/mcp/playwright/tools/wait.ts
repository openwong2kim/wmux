import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PlaywrightEngine } from '../PlaywrightEngine';
import { withAutomationLease } from '../automationLease';
import { isBrowserWorkerServer } from '../../wmux-client';
import { isProtectedScope, protectedRefusal } from '../protectedPane';
import { detectDangerousPatterns } from '../security';
import { rpcEvaluator } from '../page-eval';
import { waitForIsolated } from '../isolated-eval';
import { allowScopedRpcFallback, type BrowserToolDeps } from '../browserScope';
import { describeToolError } from '../toolError';
import { bypassRefusal, codePreview, consentHostOf, requestBrowserConsent, scopedPageUrl } from '../consent';
import { browserPolicyRefusalCode } from '../../../shared/browserPolicy';
import { recordAction } from '../../browser-replay/actionRing';
import {
  defineWmuxTool,
  registerWmuxTools,
  type RegisterWmuxToolsOptions,
} from '../../toolCatalog';

// Optional surfaceId schema reused across tools
const optionalSurfaceId = z
  .string()
  .optional()
  .describe('Omit for the surface you opened last.');

// Module-scope parameter shape: hoisted out of the per-registration path so
// every createWmuxServer() instance shares one set of zod schema objects.
const BROWSER_WAIT_SHAPE = {
  url: z
    .string()
    .optional()
    .describe('URL glob, e.g. "**/dashboard**".'),
  selector: z
    .string()
    .optional()
    .describe('CSS selector to appear. With text, it scopes the text search instead.'),
  text: z
    .string()
    .optional()
    .describe('Substring to appear in document.body.innerText, or in the innerText of selector when one is given.'),
  fn: z
    .string()
    .optional()
    .describe('JS predicate body; waits until it returns truthy. One that browser_evaluate would block asks the user first.'),
  timeout: z
    .number()
    .optional()
    .describe('Milliseconds; default 30000.'),
  surfaceId: optionalSurfaceId,
};

// ---------------------------------------------------------------------------
// Packaged RPC fallback helpers (#114)
// ---------------------------------------------------------------------------
//
// On packaged builds playwright-core cannot surface the guest <webview> as a
// Playwright Page, so engine.getPage() returns null and page.waitFor* is
// unavailable. browser_wait then polls the condition over the main-process CDP
// channel (browser.evaluate), the same route the state/extraction tools use
// (#105/#106/#111). Each predicate mirrors the Playwright path's semantics as
// closely as the transport allows.

/**
 * Convert a Playwright-style URL glob to an anchored RegExp, ported from
 * playwright-core's `globToRegexPattern` so packaged builds match `waitForURL`
 * exactly:
 *   - a single `*` is confined to one path segment (`[^/]*`);
 *   - a "deep" `**` bounded by `/` or the string edge spans zero or more whole
 *     segments and absorbs the following slash, so a deep settings glob also
 *     matches `/settings` (zero segments), not just `/a/b/settings`.
 * Every other character is escaped to a regex literal.
 */
function urlGlobToRegExp(glob: string): RegExp {
  const tokens = ['^'];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      const beforeDeep = glob[i - 1];
      let starCount = 1;
      while (glob[i + 1] === '*') {
        starCount++;
        i++;
      }
      const afterDeep = glob[i + 1];
      const isDeep =
        starCount > 1 &&
        (beforeDeep === '/' || beforeDeep === undefined) &&
        (afterDeep === '/' || afterDeep === undefined);
      if (isDeep) {
        tokens.push('((?:[^/]*(?:/|$))*)');
        i++; // consume the trailing slash that the deep wildcard already spans
      } else {
        tokens.push('([^/]*)');
      }
    } else {
      tokens.push(c.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
    }
  }
  tokens.push('$');
  return new RegExp(tokens.join(''));
}

/**
 * Whether a JS string looks like a function expression (arrow or classic) rather
 * than a bare predicate expression. `page.waitForFunction(string)` invokes a
 * function-looking string on each poll, so the fallback must call it too — a bare
 * `() => cond` would otherwise be a truthy function object and satisfy the wait
 * immediately. Mirrors that branch over the CDP transport.
 */
function isFunctionExpression(source: string): boolean {
  const s = source.trim();
  return (
    /^(async\s+)?function\b/.test(s) ||
    /^(async\s+)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(s)
  );
}

/** Setup errors (no target / dead WebContents / external backend / a surface
 *  that was opened for this caller and never registered, #1328) are not
 *  transient navigation races — re-raise them immediately instead of polling
 *  until the deadline. EXTERNAL_BACKEND_UNSUPPORTED (#517) is permanent by
 *  definition: the workspace delegates opens to the OS browser, so no target
 *  will ever appear and polling (forever, with timeout: 0) cannot succeed. */
function isSetupError(message: string): boolean {
  return /no webview target registered|WebContents unavailable|EXTERNAL_BACKEND_UNSUPPORTED|CHROME_BACKEND_RPC_UNSUPPORTED|BROWSER_SURFACE_NOT_REGISTERED/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build the wait-related MCP catalog for one server instance.
 *
 * Tools:
 *  - browser_wait — wait for a URL, selector, text, JS predicate, or network idle
 */
export function createWaitToolCatalog(deps: BrowserToolDeps) {
  const engine = PlaywrightEngine.getInstance();

  // -----------------------------------------------------------------------
  // browser_wait
  // -----------------------------------------------------------------------
  const tool = defineWmuxTool({
    name: 'browser_wait',
    description:
      'Wait for a condition. When several are given the priority is url > selector > text > fn > networkidle, EXCEPT that selector+text together wait for the text inside that element — the scope to use when the word you are waiting for also appears in a sidebar or nav. text alone is matched in document.body.innerText.',
    inputSchema: BROWSER_WAIT_SHAPE,
    profiles: ['full'],
    invoke: async ({ url, selector, text, fn, timeout, surfaceId }) => withAutomationLease(deps, surfaceId, async (scope) => {
      // A `fn` predicate is agent-authored page code, and on a protected pane it
      // stays refused: the ask-once consent covers browser_evaluate, not a wait
      // predicate, so no grant unlocks it here.
      if (fn && isProtectedScope(scope)) {
        return {
          content: [{
            type: 'text' as const,
            text: protectedRefusal('browser_wait', 'a fn predicate runs page scripts, which needs a consent grant').message,
          }],
          isError: true,
        };
      }
      if (fn && isBrowserWorkerServer()) {
        return {
          content: [{ type: 'text' as const, text: 'browser_wait: a fn predicate is not available to a browser task; wait for a url, a selector or a text.' }],
          isError: true,
        };
      }
      const resolvedTimeout = timeout ?? 30000;
      // A wait is part of the flow: a replay that skips it acts on the page
      // before the thing the agent waited for has happened (#1193). Recorded
      // on success only, like every other step, and only on the Playwright
      // lane — the RPC lane has no page to key a urlKey off. A `fn` wait is
      // not recorded at all: the cache file is untrusted input by the time a
      // replay reads it, so a stored script would never be evaluated, and a
      // hole would refuse the whole flow for a step the runner's own settle
      // covers in practice. No page and no shape are stamped: a wait touches
      // no element, so it must not become the trace's shape baseline either.
      const record = (page: { url?: () => string }): void => {
        if (fn && !url && !selector && !text) return;
        const args: Record<string, string | number> = { timeout: resolvedTimeout };
        if (url) args.urlGlob = url;
        else if (selector && text) {
          args.selector = selector;
          args.text = text;
        } else if (selector) args.selector = selector;
        else if (text) args.text = text;
        // Never lets a recording problem fail the wait that just succeeded.
        try {
          recordAction(deps, { scope, tool: 'browser_wait', page: null, url: page.url?.() ?? '', args });
        } catch {
          /* recording is observation only */
        }
      };

      try {
        const page = await engine.getPageForScope(scope).catch(allowScopedRpcFallback);

        // Unprotected pane: a fn predicate that trips the dangerous-pattern
        // scan runs only with the operator's consent, as browser_evaluate's
        // allowDangerous does. Asked only when fn is the condition that will be
        // evaluated (url, selector and text take priority over it).
        if (fn && !url && !selector && !text && detectDangerousPatterns(fn).length > 0) {
          const approvedUrl = await scopedPageUrl(page, scope);
          await requestBrowserConsent(scope, 'browser_wait', {
            action: 'evaluate',
            url: approvedUrl,
            detail: codePreview(fn),
            unprotected: true,
          });
          // Right before the first poll: still the site the operator approved.
          if (consentHostOf(await scopedPageUrl(page, scope)) !== consentHostOf(approvedUrl)) {
            throw bypassRefusal('browser_wait', 'the page moved to another site while the operator was being asked');
          }
        }

        // Packaged RPC fallback (#114): no Playwright Page, so poll the condition
        // over the CDP channel until it holds or the timeout elapses.
        if (!page) {
          const evaluate = rpcEvaluator(scope);
          let predicate: () => Promise<boolean>;
          let label: string;
          let warningPrefix = '';

          // Priority: url > selector > text > fn > networkidle (mirrors the
          // Playwright path below).
          if (url) {
            const re = urlGlobToRegExp(url);
            // waitForURL waits for the load state (default 'load') after the URL
            // matches, so require document.readyState === 'complete' too — without
            // it the fallback could complete against a partially loaded page.
            predicate = async () => {
              const href = await evaluate('location.href');
              if (!(typeof href === 'string' && (href === url || re.test(href)))) return false;
              return (await evaluate('document.readyState')) === 'complete';
            };
            label = `URL matched "${url}"`;
          } else if (selector && text) {
            // Scoped text (#1360): body.innerText matches the sidebar, the nav
            // and every other region that happens to spell the same word, so a
            // wait for "Done" returned before the panel under test said it.
            // The element must exist AND contain the text — a missing element
            // keeps polling rather than passing vacuously.
            const expr =
              `(() => { const el = document.querySelector(${JSON.stringify(selector)});` +
              ` return !!el && (el.innerText || el.textContent || '').includes(${JSON.stringify(text)}); })()`;
            predicate = async () => Boolean(await evaluate(expr));
            label = `text "${text}" found in "${selector}"`;
          } else if (selector) {
            // waitForSelector defaults to state 'visible', so match attachment AND
            // visibility (non-empty box, not display:none/visibility:hidden) rather
            // than mere DOM presence.
            const expr =
              `(() => { const el = document.querySelector(${JSON.stringify(selector)});` +
              ` if (!el) return false;` +
              ` const s = window.getComputedStyle(el);` +
              ` if (s.visibility === 'hidden' || s.display === 'none') return false;` +
              ` const r = el.getBoundingClientRect();` +
              ` return r.width > 0 && r.height > 0; })()`;
            predicate = async () => Boolean(await evaluate(expr));
            label = `selector "${selector}" found`;
          } else if (text) {
            const expr = `!!(document.body && document.body.innerText.includes(${JSON.stringify(text)}))`;
            predicate = async () => Boolean(await evaluate(expr));
            label = `text "${text}" found`;
          } else if (fn) {
            const warnings = detectDangerousPatterns(fn);
            if (warnings.length > 0) {
              console.warn(`[browser_wait] Dangerous patterns in fn: ${warnings.join(', ')}`);
              warningPrefix = `⚠ Security warning: fn contains potentially dangerous patterns: ${warnings.join(', ')}.\n`;
            }
            // fn is a JS predicate evaluated in page context (Playwright
            // waitForFunction(string) semantics). A function-looking string is
            // *called* each poll; a bare expression is evaluated as-is. Then
            // coerce to a boolean IN the page: browser.evaluate returns only the
            // CDP result.value, so a truthy but non-serializable result (e.g. a
            // DOM node from querySelector) would otherwise come back as null and
            // never satisfy the wait.
            const expr = isFunctionExpression(fn) ? `!!((${fn})())` : `!!(${fn})`;
            predicate = async () => Boolean(await evaluate(expr));
            label = 'custom predicate satisfied';
          } else {
            // networkidle has no page-target debugger equivalent over this
            // transport; approximate with document.readyState === 'complete'.
            predicate = async () => (await evaluate('document.readyState')) === 'complete';
            label = 'network idle (approximated by document.readyState === "complete" over the CDP fallback)';
          }

          // Playwright treats timeout:0 as "wait forever"; mirror that by polling
          // with no deadline rather than expiring on the first miss.
          const hasDeadline = resolvedTimeout > 0;
          const deadline = Date.now() + resolvedTimeout;
          for (;;) {
            let ok = false;
            try {
              ok = await predicate();
            } catch (error) {
              // A missing target / dead WebContents is a setup error, not a
              // transient navigation race — surface it immediately so the caller
              // gets an actionable message instead of a timeout.
              const message = describeToolError(error);
              if (isSetupError(message)) throw error;
              // Otherwise transient (e.g. body not ready mid-navigation): keep polling.
            }
            if (ok) {
              return {
                content: [{ type: 'text' as const, text: warningPrefix + `Wait completed: ${label}` }],
              };
            }
            if (hasDeadline && Date.now() >= deadline) {
              throw new Error(`Timeout ${resolvedTimeout}ms exceeded`);
            }
            await sleep(hasDeadline ? Math.min(250, Math.max(0, deadline - Date.now())) : 250);
          }
        }

        // Priority: url > selector > text > fn > networkidle
        if (url) {
          await page.waitForURL(url, { timeout: resolvedTimeout });
          record(page);
          return {
            content: [{ type: 'text' as const, text: `Wait completed: URL matched "${url}"` }],
          };
        }

        if (selector && text) {
          // Scoped text (#1360). waitForIsolated for the same reason the
          // unscoped branch below uses it: the page must not be able to watch
          // or answer the poll.
          await waitForIsolated(
            page,
            ([s, t]: [string, string]) => {
              const el = document.querySelector(s);
              return !!el && ((el as HTMLElement).innerText || el.textContent || '').includes(t);
            },
            [selector, text] as [string, string],
            resolvedTimeout,
          );
          record(page);
          return {
            content: [
              {
                type: 'text' as const,
                text: `Wait completed: text "${text}" found in "${selector}"`,
              },
            ],
          };
        }

        if (selector) {
          await page.waitForSelector(selector, { timeout: resolvedTimeout });
          record(page);
          return {
            content: [{ type: 'text' as const, text: `Wait completed: selector "${selector}" found` }],
          };
        }

        if (text) {
          // waitForIsolated rather than page.waitForFunction: the predicate
          // reads document.body, and a page that hooks innerText should not be
          // able to watch (or answer) the poll. Same timeout semantics,
          // timeout:0 included.
          await waitForIsolated(
            page,
            (t: string) => !!(document.body && document.body.innerText.includes(t)),
            text,
            resolvedTimeout,
          );
          record(page);
          return {
            content: [{ type: 'text' as const, text: `Wait completed: text "${text}" found` }],
          };
        }

        if (fn) {
          const warnings = detectDangerousPatterns(fn);
          if (warnings.length > 0) {
            console.warn(`[browser_wait] Dangerous patterns in fn: ${warnings.join(', ')}`);
          }
          // Mirrors page.waitForFunction(string): a function-looking string is
          // CALLED each poll, a bare expression is evaluated, and the result is
          // coerced to a boolean in the page so a non-serialisable truthy value
          // (a DOM node) still satisfies the wait.
          const expression = isFunctionExpression(fn) ? `!!((${fn})())` : `!!(${fn})`;
          await waitForIsolated(page, expression, undefined, resolvedTimeout);
          record(page);
          const warningPrefix = warnings.length > 0
            ? `⚠ Security warning: fn contains potentially dangerous patterns: ${warnings.join(', ')}.\n`
            : '';
          return {
            content: [{ type: 'text' as const, text: warningPrefix + 'Wait completed: custom predicate satisfied' }],
          };
        }

        // Default: wait for network idle
        await page.waitForLoadState('networkidle', { timeout: resolvedTimeout });
        record(page);
        return {
          content: [{ type: 'text' as const, text: `Wait completed: network idle` }],
        };
      } catch (error) {
        const message = describeToolError(error);
        // Provide clear timeout messaging. A consent refusal is reported as
        // itself, never as a wait timeout.
        if (browserPolicyRefusalCode(error) === null && (message.includes('Timeout') || message.includes('timeout'))) {
          const condition = url
            ? `URL "${url}"`
            : selector && text
              ? `text "${text}" in "${selector}"`
              : selector
                ? `selector "${selector}"`
                  : text
                    ? `text "${text}"`
                    : fn
                      ? 'custom predicate'
                      : 'network idle';
          return {
            content: [
              {
                type: 'text' as const,
                text: `Timed out after ${resolvedTimeout}ms waiting for ${condition}`,
              },
            ],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text' as const, text: message }],
          isError: true,
        };
      }
    }),
  });

  return Object.freeze([tool]);
}

/** Register the wait catalog through the wire-neutral current-SDK adapter. */
export function registerWaitTools(
  server: McpServer,
  deps: BrowserToolDeps,
  options: RegisterWmuxToolsOptions,
): void {
  registerWmuxTools(server, createWaitToolCatalog(deps), options);
}
