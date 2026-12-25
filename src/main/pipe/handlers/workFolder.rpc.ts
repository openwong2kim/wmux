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

import os from 'node:os';
import path from 'node:path';
import { dialog, ipcMain, shell, type BrowserWindow, type OpenDialogOptions, type WebContents } from 'electron';
import { BOT_ID_RE, type BotProfile } from '../../../shared/bot';
import { BOT_WORK_FOLDER_IPC, FOLDER_RPC, type BotWorkFolderPutResult, type BotWorkFolderSimpleResult, type BotWorkFolderView, type BotWorkPreview, type BotWorkRootView, type FolderMoveResult } from '../../../shared/botWorkFolder';
import { dataSuffix } from '../../../shared/constants';
import { dmThreadId } from '../../../shared/room';
import { ROOM_ATTACHMENT_LIMITS } from '../../../shared/roomAttachments';
import { accountConfigDirsDefault } from '../../agents/botWorkerFence';
import type { RpcContext } from '../../../shared/rpc';
import { botCwd } from '../../factory/BotRuntime';
import { BOT_SWITCHED_OFF, logBotExecDecision } from '../../factory/botExec';
import { homeShortPath } from '../../factory/botCreate';
import { botCommandsEnabled } from '../../factory/botCommandRules';
import { getBotFileRecords } from '../../factory/botFileRecords';
import { sayRoutineRefusal, setRoutineWriteNotice, wakeWrites } from '../../factory/botFiles';
import { keptVersions, putFiles, putPhotos, restoreVersion } from '../../factory/botFolderOwner';
import { chooseRoot, readRootChoice, resetRoot } from '../../factory/botRootChoice';
import { connectedFolderHandlers, type ConnectedOwnerDeps } from '../../factory/connectedFolderOwner';
import { BOT_CONNECTED_IPC } from '../../../shared/botConnectedFolder';
import { botSandboxDenyRead } from '../../factory/botExecSandbox';
import { listBotFiles, madeFilePath, readBotFile } from '../../factory/botFilesList';
import { moveInFolder } from '../../factory/botFolderMove';
import { getRoomFileStore } from '../../factory/roomFiles';
import { getRoomWriter, type RoomWriter } from '../../factory/roomWriter';
import type { BotFileReadResult, BotFileRef, BotFilesList } from '../../../shared/botFilesList';
import { noticeBot } from '../../factory/botNotices';
import { getBotStore } from '../../factory/botStore';
import { botWorkRoot, botWorkRoots, ensureBotWorkFolder, nextWorkFolder, type WorkFolder } from '../../factory/botWorkFolder';
import { folderClosed } from '../../factory/folderChanges';
import { registerFactoryRpcModule, type FactoryRouter } from '../../factory/factoryHost';
import { getFactLog } from '../../factory/factLog';
import { guestGateProvenance, lookGate } from '../../factory/wakeTaint';
import { getWakeQueue } from '../../factory/wakeQueue';
import { getLookAround } from './look.rpc';
import { resolveAccessiblePath } from '../../ipc/handlers/fs.handler';
import { takeDroppedPaths } from '../../ipc/handlers/remote.handler';
import { isMainWindowSender } from '../../ipc/mainWindowSender';
import { trashItem } from '../../systemTrash';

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

const DENIED = { ok: false as const, error: 'only the wmux window may do this' };
const NO_BOT = { ok: false as const, error: 'no such bot' };

export interface WorkFolderIpcDeps {
  wmuxDir: () => string;
  bot: (botId: string) => BotProfile | null;
  folder: (botId: string) => WorkFolder;
  /** shell.openPath: '' when it opened. */
  open: (abs: string) => Promise<string>;
  /** The places the bots' folders are in now. */
  held: () => string[];
  /** The folder the owner picks; null: none. */
  pick: () => Promise<string | null>;
  dropped?: typeof takeDroppedPaths;
  /** The rooms' cards; null while the rooms are not up. */
  room?: () => Pick<RoomWriter, 'ownerCards' | 'get'> | null;
  /** shell.showItemInFolder. */
  reveal?: (abs: string) => void;
}

type Sender = Parameters<typeof isMainWindowSender>[0];

/** The bodies of the owner's handlers. The folder is always main's own, of the
 *  bot named; the window names no path. */
export function workFolderIpcHandlers(getWindow: () => BrowserWindow | null, deps: WorkFolderIpcDeps) {
  const named = (e: Sender, req: unknown): { bot: BotProfile; req: Record<string, unknown> } | { ok: false; error: string } => {
    if (!isMainWindowSender(e, getWindow())) return DENIED;
    const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {};
    const bot = typeof r.botId === 'string' && BOT_ID_RE.test(r.botId) ? deps.bot(r.botId) : null;
    return bot ? { bot, req: r } : NO_BOT;
  };
  const withFolder = (e: Sender, req: unknown): { bot: BotProfile; req: Record<string, unknown>; folder: string } | { ok: false; error: string } => {
    const n = named(e, req);
    if ('error' in n) return n;
    if (n.bot.engine.kind !== 'claude-sdk') return { ok: false, error: 'This bot keeps no files.' };
    const f = deps.folder(n.bot.id);
    return f.ok ? { ...n, folder: f.path } : { ok: false, error: `The work folder cannot be used: ${f.reason}.` };
  };
  const rootView = (): BotWorkRootView => {
    try {
      const root = botWorkRoot(undefined, undefined, deps.wmuxDir());
      return { ok: true, path: root, shown: homeShortPath(root, os.homedir()), chosen: readRootChoice(deps.wmuxDir()).root !== null };
    } catch {
      return { ok: false, error: 'The saved place of the bots\' files cannot be read. Use default starts over: the bots keep their folders, and a place with only deleted bots\' files is no longer kept from workers.', resettable: true };
    }
  };
  /** A file of the bot's own folder, never made for this. */
  const madePath = (botId: string, rel: string): string | null => {
    const folder = deps.bot(botId)?.folder?.path;
    return folder ? madeFilePath(getBotFileRecords(deps.wmuxDir()), botId, folder, rel) : null;
  };
  /** The bot may be gone: its cards stay. */
  const fileAsked = (e: Sender, raw: unknown): { botId: string; ref: BotFileRef } | { ok: false; error: string } => {
    if (!isMainWindowSender(e, getWindow())) return DENIED;
    const r = raw && typeof raw === 'object' ? (raw as { botId?: unknown; ref?: unknown }) : {};
    const ref = r.ref && typeof r.ref === 'object' ? (r.ref as Record<string, unknown>) : {};
    if (typeof r.botId !== 'string' || !BOT_ID_RE.test(r.botId)) return NO_BOT;
    if (ref.kind === 'folder' && typeof ref.path === 'string') return { botId: r.botId, ref: { kind: 'folder', path: ref.path } };
    if (ref.kind === 'report' && typeof ref.workspaceId === 'string' && typeof ref.cardId === 'string') return { botId: r.botId, ref: { kind: 'report', workspaceId: ref.workspaceId, cardId: ref.cardId } };
    return { ok: false, error: 'no such file' };
  };
  return {
    files: async (e: Sender, req: unknown): Promise<BotFilesList> => {
      if (!isMainWindowSender(e, getWindow())) return DENIED;
      const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {};
      const { botId, workspaceId } = r;
      if (typeof botId !== 'string' || !BOT_ID_RE.test(botId) || typeof workspaceId !== 'string') return NO_BOT;
      const room = deps.room?.();
      if (!room) return { ok: false, error: 'the bots are not running yet' };
      return listBotFiles({
        cards: room.ownerCards(workspaceId, (c) => c.actor.kind === 'bot' && c.actor.botId === botId && (!!c.files || !!c.routineRun)),
        folder: deps.bot(botId)?.folder?.path ?? null,
        made: getBotFileRecords(deps.wmuxDir()).made(botId),
        copy: (ws, fileId) => getRoomFileStore()?.read(ws, fileId) ?? null,
      });
    },
    fileRead: async (e: Sender, req: unknown): Promise<BotFileReadResult> => {
      const asked = fileAsked(e, req);
      if ('error' in asked) return asked;
      return readBotFile(asked.ref, {
        card: (workspaceId, cardId) => {
          const c = deps.room?.()?.get(workspaceId, cardId);
          return c?.actor.kind === 'bot' && c.actor.botId === asked.botId ? c : null;
        },
        path: (rel) => madePath(asked.botId, rel),
      });
    },
    fileReveal: async (e: Sender, req: unknown): Promise<BotWorkFolderSimpleResult> => {
      const asked = fileAsked(e, req);
      if ('error' in asked) return asked;
      const abs = asked.ref.kind === 'folder' ? madePath(asked.botId, asked.ref.path) : null;
      if (!abs) return { ok: false, error: 'the file is no longer there' };
      deps.reveal?.(abs);
      return { ok: true };
    },
    preview: async (e: Sender, req: unknown): Promise<BotWorkPreview> => {
      if (!isMainWindowSender(e, getWindow())) return DENIED;
      const name = req && typeof req === 'object' ? (req as { name?: unknown }).name : undefined;
      if (typeof name !== 'string' || name.length > 200) return { ok: false, error: 'name must be a short text' };
      try {
        return { ok: true, path: homeShortPath(nextWorkFolder(name, botWorkRoot(undefined, undefined, deps.wmuxDir())), os.homedir()) };
      } catch {
        return { ok: false, error: 'The place of the bots\' files could not be read.' };
      }
    },
    root: async (e: Sender): Promise<BotWorkRootView> => (isMainWindowSender(e, getWindow()) ? rootView() : DENIED),
    chooseRoot: async (e: Sender): Promise<BotWorkRootView> => {
      if (!isMainWindowSender(e, getWindow())) return DENIED;
      const now = rootView();
      if (!now.ok) return now;
      const picked = await deps.pick();
      if (!picked) return now;
      const { workRoots: known, secrets } = guardedPlaces(deps.wmuxDir());
      const r = chooseRoot(deps.wmuxDir(), picked, secrets, known, dataSuffix());
      return r.ok ? rootView() : r;
    },
    resetRoot: async (e: Sender): Promise<BotWorkRootView> => {
      if (!isMainWindowSender(e, getWindow())) return DENIED;
      const r = resetRoot(deps.wmuxDir(), deps.held());
      return r.ok ? rootView() : r;
    },
    read: async (e: Sender, req: unknown): Promise<BotWorkFolderView> => {
      const n = named(e, req);
      if ('error' in n) return n;
      const folder = n.bot.folder?.path ?? null;
      return { ok: true, available: n.bot.engine.kind === 'claude-sdk', path: folder, ...(folder ? { shown: homeShortPath(folder, os.homedir()) } : {}), kept: keptVersions(deps.wmuxDir(), n.bot.id, folder) };
    },
    open: async (e: Sender, req: unknown): Promise<BotWorkFolderSimpleResult> => {
      const n = withFolder(e, req);
      if ('error' in n) return n;
      const failed = await deps.open(n.folder);
      return failed ? { ok: false, error: `The folder could not be opened: ${failed}` } : { ok: true };
    },
    put: async (e: Sender, req: unknown): Promise<BotWorkFolderPutResult> => {
      const n = withFolder(e, req);
      if ('error' in n) return n;
      const drop = (deps.dropped ?? takeDroppedPaths)(n.req.token, (e.sender as WebContents).id);
      if (!drop) return { ok: false, error: 'Drop the files again.' };
      return { ...(await putFiles(n.folder, drop.paths)), ...(drop.more > 0 ? { more: drop.more } : {}) };
    },
    putPhotos: async (e: Sender, req: unknown): Promise<BotWorkFolderPutResult> => {
      const n = withFolder(e, req);
      if ('error' in n) return n;
      const paths = n.req.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > ROOM_ATTACHMENT_LIMITS.PER_MESSAGE || !paths.every((p): p is string => typeof p === 'string')) return { ok: false, error: 'paths must be the message\'s photos' };
      return putPhotos(n.folder, paths, resolveAccessiblePath);
    },
    restore: async (e: Sender, req: unknown): Promise<BotWorkFolderSimpleResult> => {
      const n = withFolder(e, req);
      if ('error' in n) return n;
      return restoreVersion(deps.wmuxDir(), n.bot.id, n.folder, typeof n.req.id === 'string' ? n.req.id : '', getBotFileRecords(deps.wmuxDir()));
    },
  };
}

/** An isolated instance (WMUX_DATA_SUFFIX) started with WMUX_TEST_BOT_ROOT
 *  takes that folder instead of asking, so a live check can drive the picker. */
async function pickFolder(getWindow: () => BrowserWindow | null): Promise<string | null> {
  const test = process.env.WMUX_DATA_SUFFIX ? process.env.WMUX_TEST_BOT_ROOT : undefined;
  return test || askFolder(getWindow);
}

/** The system's own dialog. */
async function askFolder(getWindow: () => BrowserWindow | null): Promise<string | null> {
  const opts: OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] };
  const win = getWindow();
  const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? null : r.filePaths[0] ?? null;
}

/** The places nothing of a bot goes near, and where the bots' folders are. */
function guardedPlaces(wmuxDir: string): { secrets: string[]; workRoots: readonly string[] } {
  const workRoots = botWorkRoots(undefined, undefined, wmuxDir);
  return { workRoots, secrets: botSandboxDenyRead({ botDir: '', wmuxDir, env: process.env, accountConfigDirs: accountConfigDirsDefault() }).filter((p) => !workRoots.includes(p)) };
}

function registerConnectedIpc(getWindow: () => BrowserWindow | null, deps: ConnectedOwnerDeps): () => void {
  const h = connectedFolderHandlers(getWindow, deps);
  const off = (): void => { for (const c of Object.values(BOT_CONNECTED_IPC)) ipcMain.removeHandler(c); };
  off();
  ipcMain.handle(BOT_CONNECTED_IPC.list, h.list);
  ipcMain.handle(BOT_CONNECTED_IPC.connect, h.connect);
  ipcMain.handle(BOT_CONNECTED_IPC.set, h.set);
  ipcMain.handle(BOT_CONNECTED_IPC.disconnect, h.disconnect);
  ipcMain.handle(BOT_CONNECTED_IPC.pick, h.pick);
  ipcMain.handle(BOT_CONNECTED_IPC.attach, h.attach);
  return off;
}

function registerWorkFolderIpc(getWindow: () => BrowserWindow | null, deps: WorkFolderIpcDeps): () => void {
  const h = workFolderIpcHandlers(getWindow, deps);
  const off = (): void => { for (const c of Object.values(BOT_WORK_FOLDER_IPC)) ipcMain.removeHandler(c); };
  off();
  ipcMain.handle(BOT_WORK_FOLDER_IPC.read, h.read);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.open, h.open);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.put, h.put);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.putPhotos, h.putPhotos);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.restore, h.restore);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.preview, h.preview);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.root, h.root);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.chooseRoot, h.chooseRoot);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.resetRoot, h.resetRoot);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.files, h.files);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.fileRead, h.fileRead);
  ipcMain.handle(BOT_WORK_FOLDER_IPC.fileReveal, h.fileReveal);
  return off;
}

registerFactoryRpcModule('work-folder', (router: Pick<FactoryRouter, 'register'>, deps) => {
  let offIpc: (() => void) | null = null;
  let offConnected: (() => void) | null = null;
  const folderOf = (botId: string): WorkFolder => {
    const store = getBotStore();
    const bot = store?.get(botId);
    return store && bot ? ensureBotWorkFolder(bot, (folder) => store.setFolder(botId, folder).ok) : { ok: false, reason: 'the bots are not running yet' };
  };
  router.register(FOLDER_RPC.move, async (raw, ctx?: RpcContext) => handleFolderMove(raw, ctx, {
    wmuxDir: deps.wmuxDir,
    folder: folderOf,
    trash: trashItem,
  }));
  return {
    start() {
      offIpc = registerWorkFolderIpc(deps.getMainWindow, { wmuxDir: deps.wmuxDir, bot: (botId) => getBotStore()?.get(botId) ?? null, folder: folderOf, open: (abs) => shell.openPath(abs), room: getRoomWriter, reveal: (abs) => shell.showItemInFolder(abs), held: () => (getBotStore()?.list() ?? []).flatMap((b) => (b.folder ? [path.dirname(b.folder.path)] : [])), pick: () => pickFolder(deps.getMainWindow) });
      offConnected = registerConnectedIpc(deps.getMainWindow, {
        bot: (botId) => getBotStore()?.get(botId) ?? null,
        save: (botId, folders) => getBotStore()?.setConnected(botId, folders).ok === true,
        saved: async () => {
          const store = getBotStore();
          if (!store) throw new Error('the bots are not running');
          await store.flush();
        },
        pick: () => askFolder(deps.getMainWindow),
        places: () => guardedPlaces(deps.wmuxDir()),
        disconnected: (botId, folder) => {
          getLookAround()?.forgetFolder(botId, folder);
          folderClosed(botId);
        },
        readOnly: folderClosed,
      });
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
      offIpc?.();
      offIpc = null;
      offConnected?.();
      offConnected = null;
    },
  };
});
