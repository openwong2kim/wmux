// The owner's side of handing panes to a bot (shared/botHand.ts), through
// the preload bridge `electronAPI.factory.hands` (main-window IPC; main
// answers only the main window).
//
// One store for the whole window: the grants and the bots holding them,
// read again on every bot event (main pushes `hands-changed`), so each
// marker (tab chip, sidebar row, Fleet card, settings row) reads the same
// list without asking main itself.

import { useSyncExternalStore } from 'react';
import type { BotProfile } from '../../../shared/bot';
import type { HandGrant, HandGrantRequest, HandPaneCheck, HandResult, HandedPane } from '../../../shared/botHand';
import { getFactoryBotPort } from '../Room/factoryPorts';

export interface BotHandPort {
  readonly available: boolean;
  list(): Promise<{ ok: true; grants: HandGrant[] } | { ok: false; code: string; message: string }>;
  grant(req: HandGrantRequest): Promise<HandResult<{ grant: HandGrant }>>;
  extend(req: { grantId: string; until: number }): Promise<HandResult<{ grant: HandGrant }>>;
  takeBack(req: { grantId: string } | { botId: string } | { ptyId: string }): Promise<HandResult<{ ended: number }>>;
  check(req: { workspaceId: string; ptyIds: string[]; botId?: string }): Promise<{ ok: true; panes: HandPaneCheck[] } | { ok: false; code: string; message: string }>;
}

type Bridge = Partial<Omit<BotHandPort, 'available'>> & { available?: unknown };

const UNAVAILABLE = { ok: false as const, code: 'not_authorized' as const, message: 'Handing panes is not available in this build.' };

function bridgePort(): BotHandPort {
  const api = (globalThis as { electronAPI?: { factory?: { hands?: Bridge } } }).electronAPI;
  const b = api?.factory?.hands;
  return {
    // The desktop preload says so with a real `true`; the browser build's
    // shim (renderer/web/electronApiShim.ts) has no hands, and every member
    // it lacks reads as a callable stub, so presence alone proves nothing.
    available: b?.available === true,
    list: () => b?.list?.() ?? Promise.resolve(UNAVAILABLE),
    grant: (req) => b?.grant?.(req) ?? Promise.resolve(UNAVAILABLE),
    extend: (req) => b?.extend?.(req) ?? Promise.resolve(UNAVAILABLE),
    takeBack: (req) => b?.takeBack?.(req) ?? Promise.resolve(UNAVAILABLE),
    check: (req) => b?.check?.(req) ?? Promise.resolve(UNAVAILABLE),
  };
}

let port: BotHandPort | null = null;

export function getBotHandPort(): BotHandPort {
  port ??= bridgePort();
  return port;
}

/** Tests, or a host that wires it another way. Resets the store. */
export function setBotHandPort(next: BotHandPort | null): void {
  port = next;
  snapshot = EMPTY;
  started = false;
  offEvents?.();
  offEvents = null;
}

/** A bot holding a grant, as the markers draw it. */
export type HandBot = Pick<BotProfile, 'id' | 'name' | 'role' | 'avatar'>;

export interface HandState {
  grants: readonly HandGrant[];
  bots: ReadonlyMap<string, HandBot>;
}

const EMPTY: HandState = { grants: [], bots: new Map() };

let snapshot: HandState = EMPTY;
let started = false;
let offEvents: (() => void) | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function publish(next: HandState): void {
  snapshot = next;
  for (const fn of [...listeners]) fn();
}

/** Read the grants again, and the bots holding them when one is not known
 *  yet or `bots` asks (a factory bot event: a rename or a new avatar). */
export function reloadHandGrants(opts: { bots?: boolean } = {}): void {
  const p = getBotHandPort();
  if (!p.available) return;
  const mine = ++seq;
  p.list().then(async (r) => {
    if (mine !== seq || !r.ok) return;
    let bots = snapshot.bots;
    const missing = r.grants.some((g) => !bots.has(g.botId));
    if (missing || (opts.bots && r.grants.length > 0)) {
      const bp = getFactoryBotPort();
      const rows = bp.available ? await bp.list(undefined).catch(() => null) : null;
      if (mine !== seq) return;
      // A failed read keeps the bots already known.
      if (rows) bots = new Map(rows.map((row) => [row.bot.id, { id: row.bot.id, name: row.bot.name, role: row.bot.role, avatar: row.bot.avatar }]));
    }
    publish({ grants: r.grants, bots });
  }, () => undefined);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (!started) {
    started = true;
    reloadHandGrants();
    offEvents = getFactoryBotPort().subscribe(() => reloadHandGrants({ bots: true }));
  }
  return () => {
    listeners.delete(fn);
  };
}

/** The live grants and their bots, shared by every marker. */
export function useHandState(): HandState {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}

/** The grant and pane a pty is handed in, or null. Pure. */
export function handOfPty(state: HandState, ptyId: string | null | undefined): { grant: HandGrant; pane: HandedPane; bot: HandBot | null } | null {
  if (!ptyId) return null;
  for (const grant of state.grants) {
    const pane = grant.panes.find((p) => p.ptyId === ptyId);
    if (pane) return { grant, pane, bot: state.bots.get(grant.botId) ?? null };
  }
  return null;
}

/** The bots holding a grant in a workspace, each once, with whether any of
 *  its panes there is at the Drive level. Pure. */
export function handBotsOfWorkspace(state: HandState, workspaceId: string): Array<{ botId: string; bot: HandBot | null; drive: boolean }> {
  const out = new Map<string, { botId: string; bot: HandBot | null; drive: boolean }>();
  for (const g of state.grants) {
    if (g.workspaceId !== workspaceId) continue;
    const drive = g.panes.some((p) => p.level === 'drive');
    const had = out.get(g.botId);
    out.set(g.botId, { botId: g.botId, bot: state.bots.get(g.botId) ?? null, drive: (had?.drive ?? false) || drive });
  }
  return [...out.values()];
}

/** The grants one bot holds. Pure. */
export function handGrantsOfBot(state: HandState, botId: string): HandGrant[] {
  return state.grants.filter((g) => g.botId === botId);
}
