// A bot's own browser profile: the Electron session behind its partition.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { session, webContents, type Session, type WebContents } from 'electron';
import { botBrowserPartition, botOfBrowserPartition } from '../../shared/botBrowser';
import { denyBotBrowserPermissions } from './mediaPermission';
import { clearPrivateSession } from './privateSession';

/** The sessions made here, and whose they are. */
const botOf = new WeakMap<Session, string>();
const made = new Set<string>();

/** The session of a bot's partition, set up once: its pages get no downloads
 *  and none of the permissions denyBotBrowserPermissions refuses. */
export function botBrowserSession(partition: string): Session {
  const ses = session.fromPartition(partition);
  const botId = botOfBrowserPartition(partition);
  if (botId && !botOf.has(ses)) {
    botOf.set(ses, botId);
    made.add(botId);
    denyBotBrowserPermissions(ses);
    ses.on('will-download', (event) => event.preventDefault());
  }
  return ses;
}

/** Call before a tab's page is made (will-attach-webview): a bot's tab the
 *  app restored has had no browser call yet. */
export function guardBotBrowserPartition(partition: unknown): void {
  if (typeof partition === 'string' && botOfBrowserPartition(partition)) botBrowserSession(partition);
}

/** The bot whose own profile a tab's page runs in, or undefined. Its session
 *  was made here before the page was (guardBotBrowserPartition). */
export function botOfContents(wc: Pick<WebContents, 'session'>): string | undefined {
  return botOf.get(wc.session);
}

/** Whether a tab's page runs in `partition`'s session. */
export function runsInPartition(wc: Pick<WebContents, 'session' | 'isDestroyed'> | null | undefined, partition: string): boolean {
  return !!wc && !wc.isDestroyed() && wc.session === botBrowserSession(partition);
}

let clearer: ((botId: string) => Promise<void>) | null = null;

/** What a deleted bot's removal clears its browser data with (main/index.ts
 *  wires clearBotBrowserData to the window that closes the tabs). */
export function setBotBrowserClearer(fn: ((botId: string) => Promise<void>) | null): void {
  clearer = fn;
}

export function getBotBrowserClearer(): ((botId: string) => Promise<void>) | null {
  return clearer;
}

/**
 * Remove what a bot's browser profile holds: close its tabs, wait for their
 * pages to go, then clear storage, caches and saved HTTP sign-ins.
 */
export async function clearBotBrowserData(botId: string, closeTabs: (partition: string) => Promise<unknown>): Promise<void> {
  const partition = botBrowserPartition(botId);
  const ses = botBrowserSession(partition);
  const open = () => webContents.getAllWebContents().filter((wc) => !wc.isDestroyed() && wc.session === ses);
  await closeTabs(partition).catch((err) => console.warn(`[bot-browser] ${botId}'s tabs were not closed: ${String(err)}`));
  await clearPrivateSession({
    session: ses,
    liveCount: () => open().length,
    closeRemaining: () => { for (const wc of open()) wc.close(); },
    label: `[bot-browser] clearing ${botId}'s`,
  });
}

/**
 * At start: what a deleted bot's browser profile still holds goes (the app
 * quit or failed while clearing it). Only bots the store recorded as deleted;
 * a profile this app run already opened is cleared, any other removed whole.
 */
export async function clearDeletedBotBrowsers(userData: string, deleted: readonly { id: string }[]): Promise<void> {
  for (const { id } of deleted) {
    const partition = botBrowserPartition(id);
    const folder = path.join(userData, 'Partitions', partition.slice('persist:'.length));
    if (!fs.existsSync(folder)) continue;
    if (made.has(id)) await clearer?.(id);
    else await fs.promises.rm(folder, { recursive: true, force: true }).catch((err) => console.warn(`[bot-browser] ${id}'s browser data was not removed: ${String(err)}`));
  }
}
