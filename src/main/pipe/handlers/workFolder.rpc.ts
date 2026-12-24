// folder.move — a bot sorts the files of its work folder (shared/botWorkFolder.ts
// FOLDER_RPC), registered as the `work-folder` factory module
// (main/factory/factoryHost.ts). The bot comes from its token's binding and
// never names itself or its folder. main/factory/botFolderMove.ts decides from
// the running wake and does it; one call of a bot at a time. Refused where the
// owner switched the bot's commands and file tools off; a guest's wake and a
// look around do not reach it (RpcRouter: GUEST_SAFE_RPC, LOOK_SAFE_RPC).
//
// The module also says a routine's refused write to the owner, one line per
// run (botFiles.ts setRoutineWriteNotice).

import { shell } from 'electron';
import { FOLDER_RPC, type FolderMoveResult } from '../../../shared/botWorkFolder';
import { dmThreadId } from '../../../shared/room';
import type { RpcContext } from '../../../shared/rpc';
import { botCwd } from '../../factory/BotRuntime';
import { BOT_SWITCHED_OFF, logBotExecDecision } from '../../factory/botExec';
import { botCommandsEnabled } from '../../factory/botCommandRules';
import { getBotFileRecords } from '../../factory/botFileRecords';
import { sayRoutineRefusal, setRoutineWriteNotice, wakeWrites } from '../../factory/botFiles';
import { moveInFolder } from '../../factory/botFolderMove';
import { noticeBot } from '../../factory/botNotices';
import { getBotStore } from '../../factory/botStore';
import { ensureBotWorkFolder, type WorkFolder } from '../../factory/botWorkFolder';
import { registerFactoryRpcModule, type FactoryRouter } from '../../factory/factoryHost';
import { getFactLog } from '../../factory/factLog';
import { guestGateProvenance, lookGate } from '../../factory/wakeTaint';
import { getWakeQueue } from '../../factory/wakeQueue';

export interface FolderHandlerDeps {
  wmuxDir: () => string;
  /** The bot's work folder, made when it has none. */
  folder: (botId: string) => WorkFolder;
  trash: (abs: string) => Promise<void>;
  enabled?: (botId: string) => boolean;
}

const refuse = (code: 'not_authorized' | 'not_started', message: string): FolderMoveResult => ({ ok: false, code, message });

/** The calls of a bot, one after the other. */
const queues = new Map<string, Promise<unknown>>();

export async function handleFolderMove(raw: unknown, ctx: RpcContext | undefined, deps: FolderHandlerDeps): Promise<FolderMoveResult> {
  const botId = ctx?.bot?.botId;
  if (!botId) return refuse('not_authorized', 'only a bot moves files in its work folder');
  // RpcRouter refused these already; a second lock.
  if (guestGateProvenance(botId) !== false || lookGate(botId)) return refuse('not_authorized', 'this turn has no work folder');
  const switchedOff = (): string | null => ((deps.enabled ?? botCommandsEnabled)(botId) ? null : BOT_SWITCHED_OFF);
  if (switchedOff()) return refuse('not_authorized', BOT_SWITCHED_OFF);
  // Bound to the wake that asks now: by the time its turn in the queue comes,
  // another may run.
  const asked = wakeWrites({ botId });
  const wake = asked.ok ? asked.may.wake : '';
  const run = async (): Promise<FolderMoveResult> => {
    const folder = deps.folder(botId);
    if (!folder.ok) {
      sayRoutineRefusal(botId, folder.reason);
      return refuse('not_started', folder.reason);
    }
    const r = await moveInFolder(raw, { botId, wmuxDir: deps.wmuxDir(), folder: folder.path, hidden: botCwd(deps.wmuxDir(), botId), records: getBotFileRecords(deps.wmuxDir()), trash: deps.trash, wake, switchedOff });
    logBotExecDecision(botId, 'folder_move', r.ok ? { ok: true, layer: 'path', input: {} } : { ok: false, layer: 'path', reason: r.message });
    return r;
  };
  // Refused now: it neither waits nor holds up what does.
  if (!asked.ok) return run();
  const before = queues.get(botId) ?? Promise.resolve();
  const mine = before.then(run, run);
  const settled = mine.catch(() => undefined);
  queues.set(botId, settled);
  try {
    return await mine;
  } finally {
    if (queues.get(botId) === settled) queues.delete(botId);
  }
}

registerFactoryRpcModule('work-folder', (router: Pick<FactoryRouter, 'register'>, deps) => {
  router.register(FOLDER_RPC.move, async (raw, ctx?: RpcContext) => handleFolderMove(raw, ctx, {
    wmuxDir: deps.wmuxDir,
    folder: (botId) => {
      const store = getBotStore();
      const bot = store?.get(botId);
      return store && bot ? ensureBotWorkFolder(bot, (folder) => store.setFolder(botId, folder).ok) : { ok: false, reason: 'the bots are not running yet' };
    },
    trash: (abs) => shell.trashItem(abs),
  }));
  return {
    start() {
      setRoutineWriteNotice((botId, wakeId, reason) => {
        const bot = getBotStore()?.get(botId);
        if (!bot) return;
        noticeBot({ factLog: getFactLog, wakes: getWakeQueue }, {
          quiet: true,
          card: true,
          botId,
          workspaceId: bot.workspaceId,
          key: `routine-write-refused:${wakeId}`,
          topic: 'routine.write_refused',
          title: `A routine could not save a file: ${reason}`.slice(0, 280),
          threadId: dmThreadId(botId),
          // It may name a file whose name came from outside text.
          tainted: true,
        });
      });
    },
    dispose() {
      setRoutineWriteNotice(null);
    },
  };
});
