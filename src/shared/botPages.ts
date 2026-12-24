// The pages of bots' browser tabs, between the window that keeps the tabs and
// main, which makes their pages (main/browser-session/BotPages.ts).
import { botOfBrowserPartition } from './botBrowser';

/** A bot's browser tab as the window keeps it. */
export interface BotTab {
  surfaceId: string;
  workspaceId: string;
  partition: string;
  url: string;
}

/** What main tells the window of a page it cannot see. */
export interface BotPageState {
  surfaceId: string;
  url?: string;
  title?: string;
  loading?: boolean;
}

export const BOT_PAGES_IPC = {
  /** renderer → main: every bot tab there is. */
  sync: 'browser:bot-pages:sync',
  /** renderer → main: open an address in a bot's tab. */
  navigate: 'browser:bot-pages:navigate',
  /** main → renderer: a page went somewhere, or loads. */
  changed: 'browser:bot-pages:changed',
} as const;

export function readBotTabs(raw: unknown): BotTab[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((t): t is BotTab => !!t && typeof t === 'object'
    && ['surfaceId', 'workspaceId', 'partition', 'url'].every((k) => typeof (t as Record<string, unknown>)[k] === 'string')
    && !!(t as BotTab).surfaceId && !!botOfBrowserPartition((t as BotTab).partition));
}
