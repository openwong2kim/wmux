// ─── Look around in main (shared/botLookAround.ts, factory/lookAround.ts) ──
//
// The `look` factory module:
//   look.suggest  a bot, in a look turn only (wakeTaint.ts lookGate): one
//                 suggestion, kept for the look's end;
//   the schedule  once a minute, a `look` wake for each bot whose slot is
//                 due and that can look (a Claude bot with a repository
//                 or a connected folder, not in a guest workspace, on and not parked);
//   the runtime   a look's prompt context and its end (BotRuntime ports).
// The owner's settings, Look now, Dismiss and Start reach the store through
// getLookAround() (the renderer's IPC, a separate change).

import path from 'node:path';
import { botEngineGatesTools, type BotProfile } from '../../../shared/bot';
import { LOOK_LIMITS, LOOK_RPC, type LookSuggestResult, type LookView } from '../../../shared/botLookAround';
import type { RpcContext } from '../../../shared/rpc';
import { dmThreadId } from '../../../shared/room';
import type { WakeItem } from '../../../shared/wake';
import { botCommandsEnabled } from '../../factory/botCommandRules';
import { getBotDirectory } from '../../factory/botStore';
import { getBotRuntime, onBotRemoved, setBotRuntimePorts } from '../../factory/BotRuntime';
import { getFactLog } from '../../factory/factLog';
import { getFactorySettings } from '../../factory/factorySettings';
import { isGuestWorkspace } from '../../factory/guestWorkspaces';
import { conversationMaybeSignedIn, foldersOfWords, readNoSearch } from '../../factory/conversationMarks';
import { LookAroundStore } from '../../factory/lookAround';
import { foldersRead } from '../../factory/lookReads';
import { noticeBot } from '../../factory/botNotices';
import { currentWakeId, getWakeQueue } from '../../factory/wakeQueue';
import { lookGate } from '../../factory/wakeTaint';
import { readTimeZone } from '../../timeZone';
import { registerFactoryRpcModule, type FactoryRouter } from '../../factory/factoryHost';

/** How often the schedule looks for a due slot. */
const TICK_MS = 60_000;

let store: LookAroundStore | null = null;
/** The store started empty because its file could not be read. */
let unreadable = false;

/** The store, once the module started. */
export function getLookAround(): LookAroundStore | null {
  return store;
}

/** Whether the running store read its file (false while it is not running
 *  or started empty after a failed read): what it lists is all there is. */
export function lookAroundLoaded(): boolean {
  return store !== null && !unreadable;
}

/** Why `bot` cannot look around, or null. Its connected folders count while
 *  its file switch is on (`filesOn`): without it a look reads none of them. */
export function lookUnavailable(bot: Pick<BotProfile, 'id' | 'engine' | 'repo' | 'connected' | 'workspaceId'>, guestWorkspace: (id: string) => unknown = isGuestWorkspace, filesOn: (botId: string) => boolean = botCommandsEnabled): LookView['unavailable'] {
  if (!botEngineGatesTools(bot.engine)) return 'engine';
  if (!bot.repo?.repoKey && !(bot.connected?.length && filesOn(bot.id))) return 'no_repo';
  if (guestWorkspace(bot.workspaceId) !== false) return 'guest';
  return null;
}

export interface LookDeps {
  store: () => LookAroundStore | null;
  bot: (botId: string) => BotProfile | null;
  wakeId: (botId: string) => string | null;
  isLook: (botId: string) => boolean;
}

/** look.suggest: a bot, in its own look turn, keeps one suggestion. */
export function handleLookSuggest(raw: unknown, ctx: RpcContext | undefined, deps: LookDeps): LookSuggestResult {
  if (!ctx?.bot) return { ok: false, code: 'not_bot', message: 'a bot suggests in its own look' };
  const botId = ctx.bot.botId;
  if (!deps.isLook(botId)) return { ok: false, code: 'not_a_look', message: 'look_suggest works only while you look around' };
  const wakeId = deps.wakeId(botId);
  const s = deps.store();
  const bot = deps.bot(botId);
  if (!wakeId || !s || !bot) return { ok: false, code: 'not_a_look', message: 'look_suggest works only while you look around' };
  // Its words start work in another conversation, which would not know.
  if (conversationMaybeSignedIn(botId)) return { ok: false, code: 'invalid', message: 'this look has read something that may come from a signed-in app, so it suggests nothing; finish' };
  const folders = foldersRead(botId, wakeId);
  // forgetFolder cleared what this look had suggested; nothing is added to it.
  if (folders.some((f) => !bot.connected?.some((c) => c.path === f))) return { ok: false, code: 'invalid', message: 'the owner disconnected a folder this look has read, so it suggests nothing more; finish' };
  return s.suggest(botId, wakeId, raw, bot.repo?.repoKey, { ...(readNoSearch(botId) ? { noSearch: true as const } : {}), folders, from: foldersOfWords(botId) ?? undefined });
}

export function registerLookHandlers(router: Pick<FactoryRouter, 'register'>, deps: LookDeps): void {
  router.register(LOOK_RPC.suggest, async (raw, ctx?: RpcContext) => handleLookSuggest(raw, ctx, deps));
}

/** Queue a look for each bot whose slot is due now. Never throws. */
export function tickLooks(s: LookAroundStore, bots: (id: string) => BotProfile | null, enqueue: (bot: BotProfile, slot: number) => boolean, factoryOn: () => boolean): number {
  if (!factoryOn()) return 0;
  let queued = 0;
  for (const botId of s.botsOn()) {
    try {
      const bot = bots(botId);
      if (!bot || !bot.enabled || bot.parked || lookUnavailable(bot) !== null) continue;
      const slot = s.due(botId);
      if (slot === null) continue;
      // The slot is spent whether or not the wake was taken (one per slot).
      s.markSlot(botId, slot);
      if (enqueue(bot, slot)) queued += 1;
    } catch (err) {
      console.warn(`[factory] look around: ${botId} not checked: ${String(err)}`);
    }
  }
  return queued;
}

/** Looks queued and not yet ended, by bot (when queued). A wake dropped
 *  without running is forgotten after LOOK_LIMITS.TURN_MS more. */
const queuedAt = new Map<string, number>();

/** Whether a look of `botId` is queued or running. */
export function lookQueued(botId: string, now = Date.now()): boolean {
  const at = queuedAt.get(botId);
  return at !== undefined && now - at < 2 * LOOK_LIMITS.TURN_MS;
}

/** Queue a look wake for `bot` (a slot, or the owner's Look now). */
export function queueLook(bot: BotProfile, slot: number, now = false): boolean {
  const item = getWakeQueue()?.enqueue({
    botId: bot.id,
    workspaceId: bot.workspaceId,
    reason: { kind: 'look', slot, ...(now ? { now: true as const } : {}) },
    priority: 2,
    threadId: dmThreadId(bot.id),
  });
  // A slot already queued or run returns that wake: nothing new.
  const queued = item?.state === 'queued' && item.reason.kind === 'look' && item.reason.slot === slot && item.attempts === 0;
  if (queued) {
    queuedAt.set(bot.id, Date.now());
    getBotRuntime()?.kick();
  }
  return queued;
}

function lookEnded(botId: string, item: WakeItem, outcome: 'done' | 'failed' | 'interrupted' | 'engine', startedAt: number): void {
  queuedAt.delete(botId);
  const s = store;
  if (!s) return;
  if (!s.ended(botId, item.id, outcome, startedAt)) return;
  // Turned off after failing again and again: one quiet card in its chat.
  const bot = getBotDirectory()?.get(botId);
  if (!bot) return;
  noticeBot({ factLog: getFactLog, wakes: getWakeQueue }, {
    quiet: true,
    card: true,
    botId,
    workspaceId: bot.workspaceId,
    key: `look-off:${botId}:${Date.now()}`,
    topic: 'look.off',
    title: 'Look around is off: its last looks failed. Turn it on again in the bot\'s settings.',
    threadId: dmThreadId(botId),
  });
}

registerFactoryRpcModule('look', (router, deps) => {
  registerLookHandlers(router, {
    store: () => store,
    bot: (botId) => getBotDirectory()?.get(botId) ?? null,
    wakeId: currentWakeId,
    isLook: lookGate,
  });
  let timer: ReturnType<typeof setInterval> | null = null;
  let offRemoved: (() => void) | null = null;
  return {
    start() {
      const dir = deps.wmuxDir();
      const s = new LookAroundStore({ file: path.join(dir, 'factory', 'look-around.json') });
      unreadable = false;
      try {
        s.load();
      } catch (err) {
        unreadable = true;
        console.warn(`[factory] look around: the file could not be read; starting empty: ${String(err)}`);
      }
      store = s;
      setBotRuntimePorts({
        lookEnded,
        lookContext: (botId) => store?.context(botId) ?? null,
        lookRefused: (profile) => lookUnavailable(profile),
      });
      offRemoved = onBotRemoved((botId) => store?.forget(botId));
      const tick = (): void => {
        readTimeZone();
        const cur = store;
        if (cur) tickLooks(cur, (id) => getBotDirectory()?.get(id) ?? null, (bot, slot) => queueLook(bot, slot), () => getFactorySettings().enabled);
      };
      timer = setInterval(tick, TICK_MS);
      timer.unref?.();
    },
    async dispose() {
      if (timer) clearInterval(timer);
      timer = null;
      offRemoved?.();
      offRemoved = null;
      const s = store;
      store = null;
      await s?.flush();
    },
  };
});
