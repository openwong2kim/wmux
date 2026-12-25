// The Activity list of a bot for the main window (shared/botActivity.ts):
// points botActivity.ts at the running records. A bot that was removed has
// none: its records went with it. No RPC is registered here.
import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, type BrowserWindow } from 'electron';
import { BOT_ACTIVITY_DAYS, BOT_ACTIVITY_IPC, type BotActivityList } from '../../shared/botActivity';
import { BOT_ID_RE, type BotProfile } from '../../shared/bot';
import type { Fact } from '../../shared/facts';
import type { LedgerEntry } from '../../shared/ledger';
import { botRepo } from '../../shared/repoKey';
import { REVOKED_GUESTS_KEPT } from '../../daemon/web/GuestBotStore';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { listGuestBots } from '../ipc/handlers/guestBots.handler';
import { isMainWindowSender } from '../ipc/mainWindowSender';
import { wrapHandler } from '../ipc/wrapHandler';
import { HAND_CARD_PREFIX } from '../pipe/handlers/handSend.rpc';
import { getApprovalService } from './approvals';
import { activityFact, listBotActivity } from './botActivity';
import { getBotCommandLog } from './botCommandLog';
import { getBotFileRecords } from './botFileRecords';
import { getBotStore } from './botStore';
import { liveTaskPrs } from './botTasks';
import { getFactLog, FACT_MEMORY_MAX, type FactLog } from './factLog';
import { registerFactoryRpcModule, type FactoryHostDeps } from './factoryHost';
import { getRoomWriter } from './roomWriter';
import { getSecretUseLog } from './vaultLog';

function factsOf(match: (f: Fact) => boolean): { facts: Fact[]; since: number } | null {
  const log = getFactLog() as Partial<FactLog> | null;
  if (!log?.readWhere || !log.wholeSince) return null;
  return { facts: log.readWhere(0, match, FACT_MEMORY_MAX).facts, since: log.wholeSince() };
}

function tasksOf(botId: string): LedgerEntry[] | null {
  try {
    return getTaskLedger().list({}).filter((r) => r.dispatch?.origin.kind === 'bot' && r.dispatch.origin.botId === botId);
  } catch {
    return null;
  }
}

async function activityOf(bot: BotProfile, deps: Pick<FactoryHostDeps, 'wmuxDir' | 'getDaemonClient'>): Promise<BotActivityList> {
  const room = getRoomWriter();
  if (!room) return { ok: false, error: 'the bots are not running yet' };
  const now = Date.now();
  const tasks = tasksOf(bot.id);
  const [prs, keys, guests] = await Promise.all([
    liveTaskPrs(bot, (tasks ?? []).map((r) => r.id)),
    getSecretUseLog()?.usesOfBot(bot.id, now - BOT_ACTIVITY_DAYS * 24 * 3600_000) ?? null,
    listGuestBots(deps.getDaemonClient()),
  ]);
  const folder = bot.folder?.path;
  return listBotActivity({
    now,
    bot,
    facts: factsOf(activityFact(bot.id, botRepo(bot)?.repoKey ?? null)),
    tasks,
    prs,
    approvals: getApprovalService()?.listForOperator() ?? null,
    keys,
    commands: getBotCommandLog()?.ran(bot.id) ?? null,
    made: getBotFileRecords(deps.wmuxDir()).made(bot.id),
    sizeOf: async (rel) => (folder ? fs.promises.lstat(path.join(folder, rel)).then((st) => (st.isFile() ? st.size : null), () => null) : null),
    guests: guests.ok ? { list: guests.guests, kept: REVOKED_GUESTS_KEPT } : null,
    cards: (workspaceId, match) => room.ownerCards(workspaceId, match),
    workspaceId: bot.workspaceId,
    lastWeb: getBotStore()?.usageOf(bot.id).lastWeb,
    handPrefix: HAND_CARD_PREFIX,
  });
}

/** The body of the handler. */
export function activityHandler(getWindow: () => BrowserWindow | null, bot: (botId: string) => BotProfile | null, list: (bot: BotProfile) => Promise<BotActivityList>) {
  return async (e: Parameters<typeof isMainWindowSender>[0], req: unknown): Promise<BotActivityList> => {
    if (!isMainWindowSender(e, getWindow())) return { ok: false, error: 'only the wmux window may do this' };
    const botId = req && typeof req === 'object' ? (req as { botId?: unknown }).botId : undefined;
    const profile = typeof botId === 'string' && BOT_ID_RE.test(botId) ? bot(botId) : null;
    return profile ? list(profile) : { ok: false, error: 'no such bot' };
  };
}

registerFactoryRpcModule('bot-activity', (_router, deps) => ({
  start() {
    ipcMain.removeHandler(BOT_ACTIVITY_IPC.list);
    ipcMain.handle(BOT_ACTIVITY_IPC.list, wrapHandler(BOT_ACTIVITY_IPC.list, activityHandler(deps.getMainWindow, (id) => getBotStore()?.get(id) ?? null, (bot) => activityOf(bot, deps))));
  },
  dispose() {
    ipcMain.removeHandler(BOT_ACTIVITY_IPC.list);
  },
}));
