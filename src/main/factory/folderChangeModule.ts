// The proposed folder changes at work (folderChanges.ts), registered as the
// `folder-changes` factory module (factoryHost.ts):
//   - `folder.propose`, for a bot's tool: the bot comes from its token. It is
//     answered once the owner's card is there; a proposal without one is ended;
//   - the owner's card, one `folder_change` card per change in the bot's 1:1,
//     written by main in wmux's words only: its steps, their names and the bot's
//     reason come from the store (BOT_FOLDER_CHANGE_IPC.get), never from the
//     card. It is open while the change waits for the owner, or stopped;
//   - the owner's handlers. Only the main window approves; it names a change by
//     its id and sends back the hash of what it showed;
//   - the bot is told what became of it in the prompt of its next turn the owner
//     starts, not with a wake of its own.
//
// There is one store per process, read once before anything is answered.

import { ipcMain, shell, type BrowserWindow } from 'electron';
import { BOT_FOLDER_CHANGE_IPC, FOLDER_CHANGE_RPC, type FolderChangeAnswer, type FolderChangeOpen, type FolderChangeState, type FolderChangeView, type FolderProposeResult } from '../../shared/botFolderChange';
import { dmThreadId, type CardKind } from '../../shared/room';
import type { RpcContext } from '../../shared/rpc';
import { isMainWindowSender } from '../ipc/mainWindowSender';
import { trashItem } from '../systemTrash';
import { botCwd, onBotRemoved, setBotRuntimePorts } from './BotRuntime';
import { botCommandsEnabled } from './botCommandRules';
import { getBotFileRecords } from './botFileRecords';
import { noticeBot } from './botNotices';
import { getBotStore } from './botStore';
import { botWorkRoots, ensureBotWorkFolder } from './botWorkFolder';
import { conversationNoted } from './conversationMarks';
import { registerFactoryRpcModule } from './factoryHost';
import { getFactLog } from './factLog';
import { FolderChanges, onFolderClosed, setFolderChanges } from './folderChanges';
import { getRoomWriter, type RoomWriter } from './roomWriter';
import { getWakeQueue } from './wakeQueue';
import { guestGateProvenance, lookGate } from './wakeTaint';

const PRUNE_MS = 3_600_000;
const KIND: ReadonlySet<CardKind> = new Set<CardKind>(['folder_change']);
/** It waits for the owner. */
const waits = (s: FolderChangeState): boolean => s === 'pending' || s === 'stopped';

type Bot = { id: string; name: string; workspaceId: string };
type Rooms = Pick<RoomWriter, 'post' | 'touch' | 'ownerCards'>;

/** Write the change's card, or bring it to where the change stands. False: the
 *  owner has no card of it. */
export function showChange(writer: Rooms | null, bot: Bot | null, v: FolderChangeView): boolean {
  if (!writer || !bot) return false;
  const puts = v.steps.filter((s) => s.op === 'put').length;
  const trash = v.steps.filter((s) => s.op === 'trash').length;
  const moves = v.steps.length - puts - trash;
  const state = waits(v.state) ? 'open' as const : 'resolved' as const;
  const r = writer.post({
    workspaceId: bot.workspaceId,
    threadId: dmThreadId(bot.id),
    kind: 'folder_change',
    actor: { kind: 'system' },
    title: trash > 0 ? `${bot.name}, changes in your folders: ${trash} to the Trash${puts + moves > 0 ? `, ${puts + moves} other` : ''}` : `${bot.name}, changes in your folders: ${puts} new, ${moves} moved`,
    body: 'Nothing happens before you approve it. See every step and answer it on your computer.',
    refs: { folderChangeId: v.id },
    notice: trash > 0 ? { code: 'folder.changeTrash', args: { bot: bot.name, trash, others: puts + moves } } : { code: 'folder.change', args: { bot: bot.name, puts, moves } },
    state,
    clientPostId: `folder-change:${v.id}`,
  });
  if (!r.ok) return false;
  // A new changedSeq, so what shows it reads the change again.
  return !r.duplicate || writer.touch(bot.workspaceId, r.card.id, { state }) !== null;
}

/** After a start: each change that waits has its open card, and no other card
 *  is open. */
export function reconcileCards(writer: Rooms, bots: readonly Bot[], changes: readonly FolderChangeView[]): void {
  const waiting = new Map(changes.filter((c) => waits(c.state)).map((c) => [c.id, c]));
  for (const ws of new Set(bots.map((b) => b.workspaceId))) {
    for (const card of writer.ownerCards(ws, (c) => KIND.has(c.kind) && c.state === 'open').cards) {
      if (!waiting.has(card.refs?.folderChangeId ?? '')) writer.touch(ws, card.id, { state: 'resolved' });
    }
  }
  for (const c of waiting.values()) showChange(writer, bots.find((b) => b.id === c.botId) ?? null, c);
}

const TOLD: Partial<Record<FolderChangeState, string>> = {
  applied: 'The owner approved your proposed folder change and it was done',
  denied: 'The owner denied your proposed folder change; nothing was changed',
  refused: 'The owner approved your proposed folder change, but something there had changed since, so nothing was done; propose it again if it is still wanted',
  expired: 'Your proposed folder change ended without an answer; nothing was changed',
  undone: 'The owner took your folder change back',
};

/** What the bot reads of it: wmux's words, no name of a file. */
export function changeNotice(v: FolderChangeView): string | null {
  // Taken back in part, it is `applied` again.
  const words = v.state === 'applied' && v.message ? 'The owner took your folder change back in part' : TOLD[v.state];
  return words ? `${words} (${v.id}, ${v.steps.length} step${v.steps.length === 1 ? '' : 's'}).` : null;
}

export interface FolderChangeHandlerDeps {
  /** The store, once it is read. */
  changes: () => Promise<FolderChanges>;
  botName: (botId: string) => string | null;
  /** Whether its card is in the chat still. */
  hasCard: (v: FolderChangeView) => boolean;
  showInFolder: (abs: string) => void;
}

type Sender = Parameters<typeof isMainWindowSender>[0];
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** The bodies of the owner's handlers. */
export function folderChangeHandlers(getWindow: () => BrowserWindow | null, deps: FolderChangeHandlerDeps) {
  const with_ = <T>(run: (all: FolderChanges, id: string, req: Record<string, unknown>) => Promise<T> | T) => async (e: Sender, raw?: unknown): Promise<T | { ok: false; error: string }> => {
    if (!isMainWindowSender(e, getWindow())) return fail('only the wmux window may do this');
    const req = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    let all: FolderChanges;
    try {
      all = await deps.changes();
    } catch {
      return fail('The folder changes could not be read. Try again.');
    }
    return run(all, typeof req.id === 'string' ? req.id : '', req);
  };
  return {
    get: with_<FolderChangeAnswer>((all, id) => {
      const change = all.get(id);
      return change ? { ok: true, change } : { ok: false, error: 'This change is no longer kept.', gone: true };
    }),
    approve: with_<FolderChangeAnswer>((all, id, req) => all.approve(id, typeof req.hash === 'string' ? req.hash : '')),
    deny: with_<FolderChangeAnswer>((all, id) => all.deny(id)),
    finish: with_<FolderChangeAnswer>((all, id) => all.finish(id)),
    putBack: with_<FolderChangeAnswer>((all, id) => all.putBack(id)),
    release: with_<FolderChangeAnswer>((all, id) => all.release(id)),
    show: with_<{ ok: true } | { ok: false; error: string }>((all, id, req) => {
      const v = all.get(id);
      const s = typeof req.step === 'number' ? v?.steps[req.step] : undefined;
      const at = s && (s.op === 'trash' ? (s.done ? null : s.from) : s.done ? s.to : s.op === 'move' ? s.from : null);
      if (!at) return fail('That file is not there.');
      deps.showInFolder(at);
      return { ok: true };
    }),
    open: with_<FolderChangeOpen>((all) => ({
      ok: true,
      // A done one without a card (its bot was removed, or an older wmux let the
      // card go) has no other place to undo it in.
      changes: all.list().filter((c) => c.state === 'stopped' || (c.state === 'applied' && (!!c.message || !deps.hasCard(c)))).map((c) => ({ ...c, bot: deps.botName(c.botId) })),
      unreadable: all.unreadableRecords(),
    })),
    dismiss: with_<{ ok: true } | { ok: false; error: string }>(async (all, id) => (await all.dismissUnreadable(id) ? { ok: true } : fail('That did not work. Try again.'))),
  };
}

const refuse = (code: string, message: string): FolderProposeResult => ({ ok: false, code, message });

registerFactoryRpcModule('folder-changes', (router, deps) => {
  let store: FolderChanges | null = null;
  let reading: Promise<FolderChanges> | null = null;
  const off: Array<() => void> = [];
  const bot = (botId: string): Bot | null => getBotStore()?.get(botId) ?? null;
  const connected = (botId: string) => {
    const b = getBotStore()?.get(botId);
    return b?.engine.kind === 'claude-sdk' ? b.connected ?? [] : [];
  };
  const hasCard = (v: FolderChangeView): boolean => {
    const b = bot(v.botId);
    return !!b && (getRoomWriter()?.ownerCards(b.workspaceId, (c) => KIND.has(c.kind) && c.refs?.folderChangeId === v.id).cards.length ?? 0) > 0;
  };
  let read = false;
  const changed = (v: FolderChangeView): void => {
    const b = bot(v.botId);
    showChange(getRoomWriter(), b, v);
    const title = changeNotice(v);
    if (b && title) {
      noticeBot({ factLog: getFactLog, wakes: getWakeQueue }, {
        quiet: true, botId: b.id, workspaceId: b.workspaceId, key: `folder-change:${v.id}:${v.state}:${v.message ? 'part' : ''}`, topic: 'folder.decided', title, threadId: dmThreadId(b.id), tainted: v.outside,
      });
    }
  };
  const changes = (): Promise<FolderChanges> => {
    store ??= new FolderChanges({
      wmuxDir: deps.wmuxDir(),
      records: getBotFileRecords(deps.wmuxDir()),
      connected,
      closed: () => botWorkRoots(undefined, undefined, deps.wmuxDir()),
      workFolder: (botId) => getBotStore()?.get(botId)?.folder?.path ?? null,
      enabled: (botId) => botCommandsEnabled(botId),
      noted: (botId) => conversationNoted(botId, 'noSearch'),
      trash: (abs) => trashItem(abs),
      changed,
    });
    const all = store;
    reading ??= all.load().then(() => {
      read = true;
      setFolderChanges(all);
      const writer = getRoomWriter();
      if (writer) reconcileCards(writer, getBotStore()?.list() ?? [], all.list());
      return all;
    }).catch((err) => {
      // Asked again, it is read again.
      reading = null;
      throw err;
    });
    return reading;
  };

  router.register(FOLDER_CHANGE_RPC.propose, async (raw: unknown, ctx?: RpcContext): Promise<FolderProposeResult> => {
    const botId = ctx?.bot?.botId;
    if (!botId) return refuse('not_authorized', 'only a bot proposes a folder change');
    // RpcRouter refused these already; a second lock.
    if (guestGateProvenance(botId) !== false || lookGate(botId)) return refuse('not_authorized', 'this turn proposes no folder change');
    const bots = getBotStore();
    const profile = bots?.get(botId);
    if (!bots || !profile) return refuse('not_started', 'the bots are not running yet');
    if (!connected(botId).some((f) => f.access !== 'read')) return refuse('not_authorized', 'the owner connected no folder where you may propose changes');
    const folder = ensureBotWorkFolder(profile, (f) => bots.setFolder(botId, f).ok);
    if (!folder.ok) return refuse('not_started', folder.reason);
    const all = await changes().catch(() => null);
    if (!all) return refuse('not_started', 'the folder changes could not be read; try again later');
    const r = await all.propose(raw, { botId, wmuxDir: deps.wmuxDir(), folder: folder.path, hidden: botCwd(deps.wmuxDir(), botId), records: getBotFileRecords(deps.wmuxDir()) });
    if (!r.ok) return refuse('invalid', r.error);
    if (!showChange(getRoomWriter(), bot(botId), r.change)) {
      await all.withdraw(r.change.id, 'its card could not be shown to you').catch(() => undefined);
      return refuse('not_started', 'the owner\'s card could not be written, so nothing waits; try again later');
    }
    return { ok: true, id: r.change.id, steps: r.change.steps.length, message: 'It waits for the owner on a card in your chat. Nothing is done yet.' };
  });

  return {
    start() {
      const h = folderChangeHandlers(deps.getMainWindow, { changes, botName: (id) => bot(id)?.name ?? null, hasCard, showInFolder: (abs) => shell.showItemInFolder(abs) });
      for (const name of Object.keys(h) as Array<keyof typeof h>) {
        ipcMain.removeHandler(BOT_FOLDER_CHANGE_IPC[name]);
        ipcMain.handle(BOT_FOLDER_CHANGE_IPC[name], h[name]);
        off.push(() => ipcMain.removeHandler(BOT_FOLDER_CHANGE_IPC[name]));
      }
      setBotRuntimePorts({ folderOutcomes: (botId, wakeId) => (read && store ? store.outcomes(botId, wakeId).flatMap((v) => changeNotice(v) ?? []) : []) });
      const log = (err: unknown): void => console.warn(`[factory] folder changes: ${String(err)}`);
      off.push(onBotRemoved((botId) => { void changes().then((all) => all.forget(botId)).catch(log); }));
      off.push(onFolderClosed((botId) => { void changes().then((all) => all.folderClosed(botId)).catch(log); }));
      const timer = setInterval(() => { void changes().then((all) => all.prune()).catch(log); }, PRUNE_MS);
      timer.unref?.();
      off.push(() => clearInterval(timer));
      void changes().catch(log);
    },
    dispose() {
      setFolderChanges(null);
      for (const f of off.splice(0)) f();
    },
  };
});
