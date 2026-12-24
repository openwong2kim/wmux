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
  /** The record of sign-ins was lost once: every bot counts as signed in,
   *  but those whose profile was cleared since. */
  private lost = false;
  private readonly clearedBots = new Set<string>();

  constructor(userData: string) {
    this.file = join(userData, 'bot-browser-state.json');
    let raw: { holds?: unknown; signedIn?: unknown; lost?: unknown; cleared?: unknown } = { signedIn: [] };
    try {
      raw = (JSON.parse(readFileSync(this.file, 'utf8')) ?? {}) as typeof raw;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.lost = true;
        console.warn(`[bot-browser] saved state not read: ${String(err)}`);
      }
    }
    for (const [id, mode] of Object.entries((raw.holds ?? {}) as Record<string, unknown>)) {
      if (mode === 'paused' || mode === 'user') this.holdsOf.set(id, mode);
    }
    const bots = (v: unknown): string[] => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string' && BOT_ID.test(id)) : []);
    if (raw.lost === true || !Array.isArray(raw.signedIn)) this.lost = true;
    for (const id of bots(raw.signedIn)) this.signedInBots.add(id);
    for (const id of bots(raw.cleared)) this.clearedBots.add(id);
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

  /** Whether a sign-in was made in the bot's profile; true when not known. */
  signedIn(botId: string): boolean {
    return this.signedInBots.has(botId) || (this.lost && !this.clearedBots.has(botId));
  }

  setSignedIn(botId: string, on: boolean): void {
    if (!BOT_ID.test(botId) || this.signedIn(botId) === on) return;
    if (on) this.signedInBots.add(botId);
    else {
      this.signedInBots.delete(botId);
      if (this.lost) this.clearedBots.add(botId);
    }
    this.save();
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, holds: Object.fromEntries(this.holdsOf), signedIn: [...this.signedInBots], ...(this.lost ? { lost: true, cleared: [...this.clearedBots] } : {}) }), 'utf8');
      renameSync(tmp, this.file);
    } catch (err) {
      console.warn(`[bot-browser] state not saved: ${String(err)}`);
    }
  }
}

let state: BotBrowserState | null = null;
/** What main does when someone acts in a bot's tab. */
export interface BotTabActs {
  /** The owner acted there, where they may have signed in: they took it over,
   *  used it from their phone, or finished a help request. */
  person: (surfaceId: string) => void;
  /** They are done there: they gave it back, or pressed Done. */
  left: (surfaceId: string) => void;
  /** The bot's worker typed into a password field. */
  password: (surfaceId: string) => void;
}
let acts: BotTabActs | null = null;

/** Installed once by main/index.ts. */
export function setBotBrowserState(s: BotBrowserState | null, on: BotTabActs | null = null): void {
  state = s;
  acts = on;
}

/** Whether a sign-in was made in a bot's own profile, so that what its browser
 *  tasks read is the bot's alone (shared/ledger.ts taskSignedIn); true when
 *  it cannot be told. */
export function botBrowserSignedIn(botId: string): boolean {
  return state?.signedIn(botId) !== false;
}

export function noteOwnerActedInTab(surfaceId: string): void {
  acts?.person(surfaceId);
}

export function noteOwnerLeftTab(surfaceId: string): void {
  acts?.left(surfaceId);
}

export function noteWorkerTypedPassword(surfaceId: string): void {
  acts?.password(surfaceId);
}
