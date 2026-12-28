// The browser a bot's worker uses: the types, the methods main answers it,
// and the bot's own browser profile (a storage partition of its own).
//
// A browser worker drives the app's built-in browser through main only. Main
// decides on every call which bot the worker belongs to and which tab is that
// bot's (main/browser-session/botBrowserAccess.ts, botBrowserSession.ts).

/** Where a bot browses: its own profile, or the owner's signed-in Chrome
 *  (named so it can come later; main refuses it today). */
export type BotBrowserSource = 'bot' | 'owner_chrome';

/** BotProfile.browser. Written by the owner only; absent = off. */
export interface BotBrowserSettings {
  enabled: boolean;
  source: BotBrowserSource;
}

/** A browser task's ledger record: what it browses with, and whether a
 *  sign-in was made there. */
export interface LedgerDispatchBrowser {
  source: BotBrowserSource;
  signedIn?: true;
}

/** What main found for one call of a browser worker. Main only: no caller
 *  names any of it. */
export interface BrowserWorkerGrant {
  botId: string;
  taskId: string;
  workspaceId: string;
  source: BotBrowserSource;
  partition: string;
}

/** The bot fan-out preset of a browser task. */
export const BROWSER_PRESET = 'browser';

/** Set to 1 at launch in the environment of a browser worker's MCP server. The
 *  launch starts the full server itself for it, never through the shared
 *  broker, whose process does not see this environment. */
export const BROWSER_WORKER_ENV = 'WMUX_BROWSER_WORKER';

const BOT_ID = /^bot-[0-9a-f]{8}$/;
const PARTITION_PREFIX = 'persist:wmux-';

/** The storage partition of a bot's own browser profile. */
export function botBrowserPartition(botId: string): string {
  if (!BOT_ID.test(botId)) throw new Error('not a bot id');
  return `${PARTITION_PREFIX}${botId}`;
}

/** The bot whose own profile `partition` is, or null. */
export function botOfBrowserPartition(partition: string | undefined | null): string | null {
  if (!partition?.startsWith(PARTITION_PREFIX)) return null;
  const id = partition.slice(PARTITION_PREFIX.length);
  return BOT_ID.test(id) ? id : null;
}

/** Stored or patched settings, or null when malformed. Pure. */
export function sanitizeBotBrowser(raw: unknown): BotBrowserSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { enabled, source } = raw as Record<string, unknown>;
  if (typeof enabled !== 'boolean' || (source !== 'bot' && source !== 'owner_chrome')) return null;
  return { enabled, source };
}

/** The browser methods main answers a browser worker. Every other `browser.*`
 *  method is refused, a new one until it is listed here or below
 *  (__tests__/botBrowser.test.ts fails until it is). */
export const BROWSER_WORKER_RPC: ReadonlySet<string> = new Set([
  'browser.open',
  'browser.close',
  'browser.tabs',
  'browser.surface.adopt',
  'browser.navigate',
  'browser.goBack',
  'browser.navigationPolicy.get',
  'browser.cdp.info',
  'browser.lease.acquire',
  'browser.lease.renew',
  'browser.lease.release',
  'browser.lifecycle.get',
  'browser.evaluate',
  'browser.frames.tree',
  'browser.frames.read',
  'browser.screenshot',
  'browser.click.cdp',
  'browser.type.cdp',
  'browser.press.cdp',
  'browser.hover.cdp',
  'browser.drag.cdp',
  'browser.dialog.arm',
  'browser.help.request',
  'browser.help.status',
  'browser.help.cancel',
]);

/** The browser methods a browser worker does not have. */
export const BROWSER_WORKER_REFUSED_RPC: ReadonlySet<string> = new Set([
  'browser.actionCache.demote',
  'browser.actionCache.forget',
  'browser.actionCache.get',
  'browser.actionCache.list',
  'browser.actionCache.promote',
  'browser.actionCache.promoted',
  'browser.actionCache.put',
  'browser.actionCache.stats',
  'browser.cdp.grant',
  'browser.cdp.target',
  'browser.consent.awaitDownload',
  'browser.consent.release',
  'browser.consent.request',
  'browser.console.get',
  'browser.cookies',
  'browser.emulate',
  'browser.network.get',
  'browser.resize',
  'browser.responseBody.get',
  'browser.session.list',
  'browser.session.start',
  'browser.session.status',
  'browser.session.stop',
  'browser.siteGuides.match',
  'browser.siteMemory.forget',
  'browser.siteMemory.list',
  'browser.siteMemory.record',
  'browser.type.humanlike',
  'browser.upload.cdp',
]);
