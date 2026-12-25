// The Activity list of a bot for the main window (shared/botActivity.ts):
// points botActivity.ts at the running records. A bot that was removed has
// none: its records went with it. No RPC is registered here.
import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, type BrowserWindow } from 'electron';
import { BOT_ACTIVITY_DAYS, BOT_ACTIVITY_IPC, type BotActivityList, type BotAppReads } from '../../shared/botActivity';
import { BOT_ID_RE, botEngineGatesTools, type BotProfile } from '../../shared/bot';
import type { Connector } from '../../shared/botConnector';
import { CONNECTOR_SERVICES } from '../../shared/connectorServices';
import type { Fact } from '../../shared/facts';
import type { LedgerEntry } from '../../shared/ledger';
import { normalizeRepoKey } from '../../shared/repoKey';
import { REVOKED_GUESTS_KEPT } from '../../daemon/web/GuestBotStore';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { listGuestBots } from '../ipc/handlers/guestBots.handler';
import { isMainWindowSender } from '../ipc/mainWindowSender';
import { taskPushRecordOf } from '../worktask/taskPushRecord';
import { wrapHandler } from '../ipc/wrapHandler';
import { getConnectApp } from '../connectors/connectApp';
import { appConnection } from './appAsks';
import { getApprovalService } from './approvals';
import { activityFact, listBotActivity, type BotActivitySources, type RepoSpan } from './botActivity';
import { getBotCommandLog } from './botCommandLog';
import { getBotFileRecords } from './botFileRecords';
import { getBotStore, type BotStore } from './botStore';
import { getConnectorStore } from './connectorStore';
import { liveTaskPrs } from './botTasks';
import { cappedSent, noteSent, SENT_KEEP_MS, type BotSentRecord } from './budget';
import { getFactLog, FACT_MEMORY_MAX, type FactLog } from './factLog';
import { registerFactoryRpcModule, type FactoryHostDeps } from './factoryHost';
import { mergeEffects } from './mergeLaneHost';
import { getRoomWriter } from './roomWriter';
import { getSecretUseLog } from './vaultLog';

function factsOf(match: (f: Fact) => boolean): { facts: Fact[]; since: number } | null {
  const log = getFactLog() as Partial<FactLog> | null;
  if (!log?.readWhere || !log.wholeSince) return null;
  return { facts: log.readWhere(0, match, FACT_MEMORY_MAX).facts, since: log.wholeSince() };
}

function tasksOf(botId: string): BotActivitySources['tasks'] {
  try {
    const ledger = getTaskLedger();
    const rows = ledger.list({}).filter((r) => r.dispatch?.origin.kind === 'bot' && r.dispatch.origin.botId === botId);
    // Lines it could not read may have been this bot's.
    return { rows, whole: !ledger.unreadable, lostUpTo: ledger.lostUpTo };
  } catch {
    return { rows: [], whole: false, lostUpTo: 0 };
  }
}

/** The connections `app_ask` and a routine would read through now (appAsks.ts). Pure. */
export function readsItself(bot: Pick<BotProfile, 'engine'>, connectors: readonly Connector[], works: (connectorId: string) => boolean, last: Readonly<Record<string, number>>, platform: NodeJS.Platform = process.platform): { connectorId: string; last?: number }[] {
  if (platform === 'win32' || !botEngineGatesTools(bot.engine)) return [];
  return CONNECTOR_SERVICES.flatMap((s) => {
    const c = appConnection(connectors, s, works);
    return c && works(c.id) ? [{ connectorId: c.id, ...(Object.hasOwn(last, c.name) ? { last: last[c.name] } : {}) }] : [];
  });
}

/** The repositories a bot had, each from when until when. */
export function reposOf(could: BotSentRecord): RepoSpan[] {
  return [...(could.repos ?? []), ...(could.repo ? [{ ...could.repo, until: Infinity }] : [])];
}

/** Keep the pull requests of a bot's tasks: a task's row in the ledger, and
 *  with it its branch, goes days after it ended. */
export async function rememberPrs(bot: BotProfile, tasks: readonly LedgerEntry[], store: Pick<BotStore, 'usageOf' | 'mutateUsage'>, now: number, prsOf: typeof liveTaskPrs = liveTaskPrs): Promise<NonNullable<BotSentRecord['prs']>> {
  const found = await prsOf(bot, tasks.map((r) => r.id));
  const sent = store.usageOf(bot.id).sent;
  const known = (sent?.prs ?? []).filter((p) => p.at > now - SENT_KEEP_MS);
  const fresh = tasks.flatMap((r) => {
    const pr = found.get(r.id);
    const repo = normalizeRepoKey(r.dispatch?.repoKey ?? bot.repo?.repoKey);
    return pr && repo && !known.some((p) => p.taskId === r.id && p.number === pr.number) ? [{ taskId: r.id, number: pr.number, repo, at: now }] : [];
  });
  const prs = [...known.filter((p) => !fresh.some((f) => f.taskId === p.taskId)), ...fresh];
  if (fresh.length > 0) store.mutateUsage(bot.id, (u) => { u.sent = cappedSent({ ...u.sent, ...(sent?.lostUpTo && { lostUpTo: sent.lostUpTo }), prs }); });
  return prs;
}

async function activityOf(bot: BotProfile, deps: Pick<FactoryHostDeps, 'wmuxDir' | 'getDaemonClient'>): Promise<BotActivityList> {
  const room = getRoomWriter();
  const store = getBotStore();
  if (!room || !store) return { ok: false, error: 'the bots are not running yet' };
  const now = Date.now();
  const after = now - BOT_ACTIVITY_DAYS * 24 * 3600_000;
  const usage = store.usageOf(bot.id);
  // One that runs now counts as of now, however long ago it started.
  const running = usage.workers.filter((w) => w.endedAt === undefined).map((w) => ({ taskId: w.taskId, at: now }));
  const could = { ...usage.sent, workers: [...(usage.sent?.workers ?? []), ...running] };
  const tasks = tasksOf(bot.id);
  const [prs, keys, guests] = await Promise.all([
    rememberPrs(bot, tasks.rows, store, now),
    getSecretUseLog()?.usesOfBot(bot.id, after) ?? null,
    listGuestBots(deps.getDaemonClient()),
  ]);
  const repos = reposOf(could);
  const folder = bot.folder?.path;
  return listBotActivity({
    now,
    bot,
    could,
    repos,
    facts: factsOf(activityFact(bot.id, repos)),
    tasks,
    pushed: (taskId) => taskPushRecordOf(deps.wmuxDir()).get(taskId),
    pushedAt: (taskId) => taskPushRecordOf(deps.wmuxDir()).at(taskId),
    prs: new Map(prs.map((p) => [p.taskId, p])),
    acts: getApprovalService()?.sentFor(bot.id) ?? null,
    merges: mergeEffects(),
    keys,
    commands: getBotCommandLog()?.ran(bot.id) ?? null,
    made: getBotFileRecords(deps.wmuxDir()).made(bot.id),
    sizeOf: async (rel) => (folder ? fs.promises.lstat(path.join(folder, rel)).then((st) => (st.isFile() ? st.size : null), () => null) : null),
    guests: guests.ok && guests.wholeSince !== null ? { list: guests.guests, kept: REVOKED_GUESTS_KEPT, since: guests.wholeSince } : null,
    cards: (workspaceId, match) => room.ownerCards(workspaceId, match),
  });
}

/** The body of both handlers. */
export function activityHandler<T>(getWindow: () => BrowserWindow | null, bot: (botId: string) => BotProfile | null, list: (bot: BotProfile) => Promise<T>) {
  return async (e: Parameters<typeof isMainWindowSender>[0], req: unknown): Promise<T | { ok: false; error: string }> => {
    if (!isMainWindowSender(e, getWindow())) return { ok: false, error: 'only the wmux window may do this' };
    const botId = req && typeof req === 'object' ? (req as { botId?: unknown }).botId : undefined;
    const profile = typeof botId === 'string' && BOT_ID_RE.test(botId) ? bot(botId) : null;
    return profile ? list(profile) : { ok: false, error: 'no such bot' };
  };
}

registerFactoryRpcModule('bot-activity', (_router, deps) => {
  let offFacts: (() => void) | null = null;
  return {
    start() {
      ipcMain.removeHandler(BOT_ACTIVITY_IPC.list);
      ipcMain.handle(BOT_ACTIVITY_IPC.list, wrapHandler(BOT_ACTIVITY_IPC.list, activityHandler(deps.getMainWindow, (id) => getBotStore()?.get(id) ?? null, (bot) => activityOf(bot, deps))));
      ipcMain.removeHandler(BOT_ACTIVITY_IPC.reads);
      ipcMain.handle(BOT_ACTIVITY_IPC.reads, wrapHandler(BOT_ACTIVITY_IPC.reads, activityHandler(deps.getMainWindow, (id) => getBotStore()?.get(id) ?? null, async (bot): Promise<BotAppReads> => ({ ok: true, apps: readsItself(bot, getConnectorStore()?.forBot(bot.id) ?? [], (id) => getConnectApp()?.works(id) === true, await getSecretUseLog()?.lastReads(bot.id) ?? {}) }))));
      const store = getBotStore();
      // A bot of before this record: what it did until now is not known.
      for (const bot of store?.list() ?? []) {
        const sent = store?.usageOf(bot.id).sent;
        const repo = normalizeRepoKey(bot.repo?.repoKey);
        if (repo && sent?.repo?.repo !== repo) store?.mutateUsage(bot.id, (u) => { u.sent = { ...u.sent, repo: { repo, from: Date.now() } }; });
        if (sent?.from === undefined) store?.mutateUsage(bot.id, (u) => noteSent(u, { from: Date.now() }));
        if (!sent?.webUses) store?.mutateUsage(bot.id, (u) => { u.sent = { ...u.sent, webUses: { from: Date.now(), searches: [], pages: [] } }; });
      }
      offFacts = getFactLog()?.subscribe((f) => {
        if (f.kind !== 'pr.opened' && f.kind !== 'task.done' && f.kind !== 'task.failed') return;
        const bots = getBotStore();
        for (const bot of bots?.list() ?? []) {
          const tasks = tasksOf(bot.id).rows;
          if (!bots || tasks.length === 0 || (f.kind === 'pr.opened' ? !tasks.some((r) => normalizeRepoKey(r.dispatch?.repoKey ?? bot.repo?.repoKey) === normalizeRepoKey(f.repoKey)) : f.ref?.botId !== bot.id)) continue;
          rememberPrs(bot, tasks, bots, Date.now()).catch((err) => console.warn(`[factory] pull requests of ${bot.id} not kept: ${String(err)}`));
        }
      }) ?? null;
    },
    dispose() {
      ipcMain.removeHandler(BOT_ACTIVITY_IPC.list);
      ipcMain.removeHandler(BOT_ACTIVITY_IPC.reads);
      offFacts?.();
      offFacts = null;
    },
  };
});
