// The pages of bots' browser tabs, between the window that keeps the tabs and
// main, which makes their pages (main/browser-session/BotPages.ts).
import { botOfBrowserPartition } from './botBrowser';

/** Where main makes a bot's pages, and so where a bot can browse. Only macOS is
 *  measured: elsewhere a page may not draw in a window that was never shown, or
 *  may take the focus. */
export const botPagesSupported = (platform: string = process.platform): boolean => platform === 'darwin';

/** A bot's browser tab as the window keeps it. */
export interface BotTab {
  surfaceId: string;
  workspaceId: string;
  partition: string;
  url: string;
}

/** Main to the window: where a page it cannot see went. */
export interface BotPageState {
  surfaceId: string;
  url: string;
}

export const BOT_PAGES_IPC = {
  /** renderer → main: every bot tab there is. */
  sync: 'browser:bot-pages:sync',
  /** renderer → main: open an address in a bot's tab. */
  navigate: 'browser:bot-pages:navigate',
  /** renderer → main: a person's click opens a tab's page in a window. */
  open: 'browser:bot-pages:open',
  /** main → renderer: a page went somewhere. */
  changed: 'browser:bot-pages:changed',
} as const;

export function readBotTabs(raw: unknown): BotTab[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((t): t is BotTab => !!t && typeof t === 'object'
    && ['surfaceId', 'workspaceId', 'partition', 'url'].every((k) => typeof (t as Record<string, unknown>)[k] === 'string')
    && !!(t as BotTab).surfaceId && !!botOfBrowserPartition((t as BotTab).partition));
}

/** `asks` heads a question of the page's own; its {host} is filled in by main. */
export interface BotPageWords { held: string; handBack: string; done: string; cancel: string; asks: string; ok: string; payment: string; outside: string }

/** Page text for a box of wmux's: one run of plain characters, so that it
 *  cannot look like the box's own words, end its quotation or turn direction. */
export function plainPageText(raw: string, max = 300): string {
  const plain = raw.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').replace(/["“”„‟«»＂]/g, "'").trim();
  const chars = Array.from(plain);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : plain;
}

/** What the window that opens a page gives its bar: it has no words or theme of its own. */
export interface BotPageLook {
  theme: string;
  words: BotPageWords;
}

export function readBotPageLook(raw: unknown): BotPageLook | null {
  const look = raw as BotPageLook | null;
  const words = look?.words;
  if (typeof look?.theme !== 'string' || !words) return null;
  const { held, handBack, done, cancel, asks, ok, payment, outside } = words;
  if (![held, handBack, done, cancel, asks, ok, payment, outside].every((w) => typeof w === 'string')) return null;
  return { theme: look.theme, words: { held, handBack, done, cancel, asks, ok, payment, outside } };
}

/** Of each of the bar's rows: the address, below it a note on a task that
 *  outside text began, then an open request. */
export const BOT_BAR_HEIGHT = 44;

export interface BotBarState {
  /** Where the page is, never where it says it is. */
  url: string;
  look: BotPageLook;
  /** What the bot asks of the person, when it asks. */
  request?: { id: string; prompt: string };
  /** The task ends once the person is done here; the bar says so. */
  outside?: true;
}

export type BotBarAct = 'done' | 'cancel' | 'handBack';

export const BOT_BAR_IPC = {
  ready: 'browser:bot-bar:ready',
  act: 'browser:bot-bar:act',
  /** main → the bar. */
  state: 'browser:bot-bar:state',
} as const;

/** An address without what may carry a person's data: its query and fragment. */
export function addressWithoutQuery(url: string): string {
  return url.replace(/[?#].*$/s, '');
}
