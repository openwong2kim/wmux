// ─── Look around in the main window (shared/botLookAround.ts) ─────────────
//
// A bot's look-around view, its settings, Look now, Dismiss, Start and the
// draft's clearing. Main window only. Start returns the suggestion's ask
// for the message box and records it (lookPending.ts): the owner's next
// message to that bot carries the suggestion id, so its turn is
// outside-tainted. Turning looks on is refused for a bot that cannot look.

import type { BrowserWindow } from 'electron';
import type { BotProfile } from '../../../shared/bot';
import {
  type LookActionResult,
  type LookSettingsResult,
  type LookStartResult,
  type LookView,
  type LookViewResult,
} from '../../../shared/botLookAround';
import { getBotDirectory } from '../../factory/botStore';
import { getFactorySettings } from '../../factory/factorySettings';
import type { LookAroundStore } from '../../factory/lookAround';
import { clearPendingSuggestion, setPendingSuggestion } from '../../factory/lookPending';
import { currentWakeItem } from '../../factory/wakeQueue';
import { getLookAround, lookUnavailable, queueLook } from '../../pipe/handlers/look.rpc';
import { isMainWindowSender } from '../mainWindowSender';

const NOT_OPERATOR = { ok: false as const, code: 'refused' as const, message: 'Only the wmux window can do this.' };
const GONE = { ok: false as const, code: 'not_found' as const, message: 'That bot no longer exists.' };
const NOT_READY = { ok: false as const, code: 'unavailable' as const, message: 'Bots are still starting; try again in a moment.' };

export interface LookAroundHandlerDeps {
  store: () => LookAroundStore | null;
  bot: (botId: string) => BotProfile | null;
  running: (botId: string) => boolean;
  queue: (bot: BotProfile, slot: number) => boolean;
  factoryOn: () => boolean;
  now: () => number;
}

const defaults: LookAroundHandlerDeps = {
  store: getLookAround,
  bot: (botId) => getBotDirectory()?.get(botId) ?? null,
  running: (botId) => currentWakeItem(botId)?.reason.kind === 'look',
  queue: (bot, slot) => queueLook(bot, slot, true),
  factoryOn: () => getFactorySettings().enabled,
  now: Date.now,
};

type Ev = { sender?: unknown; senderFrame?: unknown };

function field(req: unknown, key: string): unknown {
  return req && typeof req === 'object' && !Array.isArray(req) ? (req as Record<string, unknown>)[key] : undefined;
}

/** A bot's look-around view. Pure but for the deps. */
export function lookView(botId: string, bot: BotProfile, store: LookAroundStore, deps: Pick<LookAroundHandlerDeps, 'running'>): LookView {
  const last = store.lastRun(botId);
  const next = store.nextAt(botId);
  return {
    settings: store.settings(botId),
    unavailable: lookUnavailable(bot),
    running: deps.running(botId),
    ...(last ? { lastRun: last } : {}),
    ...(next !== null ? { nextAt: next } : {}),
    suggestions: store.suggestions(botId),
  };
}

export function createLookAroundHandlers(getWindow: () => BrowserWindow | null, over: Partial<LookAroundHandlerDeps> = {}) {
  const deps = { ...defaults, ...over };
  const ctx = (e: Ev, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
    const id = field(req, 'botId');
    const bot = typeof id === 'string' ? deps.bot(id) : null;
    if (!bot) return GONE;
    const store = deps.store();
    if (!store) return NOT_READY;
    return { bot, store };
  };
  return {
    view: async (e: Ev, req: unknown): Promise<LookViewResult> => {
      const c = ctx(e, req);
      if ('ok' in c) return c;
      return { ok: true, view: lookView(c.bot.id, c.bot, c.store, deps) };
    },
    set: async (e: Ev, req: unknown): Promise<LookSettingsResult> => {
      const c = ctx(e, req);
      if ('ok' in c) return c;
      const next = field(req, 'settings');
      const on = !!next && typeof next === 'object' && (next as { on?: unknown }).on === true;
      const why = lookUnavailable(c.bot);
      if (on && why) return { ok: false, code: 'unavailable', message: `This bot cannot look around (${why}).` };
      c.store.setSettings(c.bot.id, next);
      return { ok: true, view: lookView(c.bot.id, c.bot, c.store, deps) };
    },
    lookNow: async (e: Ev, req: unknown): Promise<LookActionResult> => {
      const c = ctx(e, req);
      if ('ok' in c) return c;
      if (lookUnavailable(c.bot)) return { ok: false, code: 'unavailable', message: 'This bot cannot look around.' };
      if (deps.running(c.bot.id)) return { ok: false, code: 'running', message: 'It is looking around now.' };
      if (!c.bot.enabled || !deps.factoryOn()) return { ok: false, code: 'off', message: 'Turn the bot and Bots on first.' };
      // One look per minute: a second click joins the first.
      const slot = Math.floor(deps.now() / 60_000) * 60_000;
      deps.queue(c.bot, slot);
      return { ok: true };
    },
    dismiss: async (e: Ev, req: unknown): Promise<LookActionResult> => {
      const c = ctx(e, req);
      if ('ok' in c) return c;
      const id = field(req, 'suggestionId');
      if (typeof id !== 'string' || !c.store.dismiss(c.bot.id, id)) return { ok: false, code: 'not_found', message: 'That suggestion is gone.' };
      return { ok: true };
    },
    start: async (e: Ev, req: unknown): Promise<LookStartResult> => {
      const c = ctx(e, req);
      if ('ok' in c) return c;
      const id = field(req, 'suggestionId');
      const s = typeof id === 'string' ? c.store.started(c.bot.id, id) : null;
      if (!s) return { ok: false, code: 'not_found', message: 'That suggestion is gone.' };
      setPendingSuggestion(c.bot.id, s.id, deps.now());
      return { ok: true, ask: s.ask };
    },
    clearDraft: async (e: Ev, req: unknown): Promise<LookActionResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const id = field(req, 'botId');
      if (typeof id === 'string') clearPendingSuggestion(id);
      return { ok: true };
    },
  };
}
