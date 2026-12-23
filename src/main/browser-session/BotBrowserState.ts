// What main keeps about bots' own browser profiles over a restart
// (userData/bot-browser-state.json): the bot tabs the owner paused or took
// over, and the bots whose profile a sign-in was made in.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrowserAgentControlMode } from '../../shared/browserAgentControl';

export type TabHold = Exclude<BrowserAgentControlMode, 'agent'>;

const BOT_ID = /^bot-[0-9a-f]{8}$/;
/** Holds kept: a tab whose close was never seen must not stay for ever. */
const MAX_HOLDS = 200;

export class BotBrowserState {
  private readonly file: string;
  private holdsOf = new Map<string, TabHold>();
  private readonly signedInBots = new Set<string>();

  constructor(userData: string) {
    this.file = join(userData, 'bot-browser-state.json');
    let raw: { holds?: unknown; signedIn?: unknown } | null = null;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8')) as typeof raw;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[bot-browser] saved state not read: ${String(err)}`);
    }
    for (const [id, mode] of Object.entries((raw?.holds ?? {}) as Record<string, unknown>)) {
      if (mode === 'paused' || mode === 'user') this.holdsOf.set(id, mode);
    }
    if (Array.isArray(raw?.signedIn)) for (const id of raw.signedIn) if (typeof id === 'string' && BOT_ID.test(id)) this.signedInBots.add(id);
  }

  holds(): ReadonlyMap<string, TabHold> {
    return this.holdsOf;
  }

  /** The holds as they are now: `modes` narrowed to bots' tabs. One saved
   *  earlier is a bot's, though its page may not have loaded yet. */
  saveHolds(modes: ReadonlyMap<string, TabHold>, isBotTab: (surfaceId: string) => boolean): void {
    const next = [...modes].filter(([id]) => this.holdsOf.has(id) || isBotTab(id)).slice(-MAX_HOLDS);
    if (JSON.stringify(next) === JSON.stringify([...this.holdsOf])) return;
    this.holdsOf = new Map(next);
    this.save();
  }

  signedIn(botId: string): boolean {
    return this.signedInBots.has(botId);
  }

  setSignedIn(botId: string, on: boolean): void {
    if (!BOT_ID.test(botId) || this.signedInBots.has(botId) === on) return;
    if (on) this.signedInBots.add(botId);
    else this.signedInBots.delete(botId);
    this.save();
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, holds: Object.fromEntries(this.holdsOf), signedIn: [...this.signedInBots] }), 'utf8');
      renameSync(tmp, this.file);
    } catch (err) {
      console.warn(`[bot-browser] state not saved: ${String(err)}`);
    }
  }
}

let state: BotBrowserState | null = null;
let onSignIn: (surfaceId: string) => void = () => undefined;

/** Installed once by main/index.ts. `signIn`: the owner acted in a tab, where
 *  they may have signed in (they took it over, or finished a help request). */
export function setBotBrowserState(s: BotBrowserState | null, signIn: (surfaceId: string) => void = () => undefined): void {
  state = s;
  onSignIn = signIn;
}

/** Whether a sign-in was made in a bot's own profile, so that what its browser
 *  tasks read is the bot's alone (shared/ledger.ts taskSignedIn). */
export function botBrowserSignedIn(botId: string): boolean {
  return state?.signedIn(botId) === true;
}

export function noteOwnerActedInTab(surfaceId: string): void {
  onSignIn(surfaceId);
}
