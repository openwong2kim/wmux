// The owner's controls over a bot's work items: read them, move them (one or
// many, all or none, each at the revision the owner saw) and comment on one.
// Main window only; none of this is on the pipe RPC, MCP, the phone or any
// bot tool.
//
// A comment reaches the bot as the owner's message in its 1:1, through the
// same operator room.post the room dock uses. It carries the item's number
// and the owner's own words, never the item's text: a human message counts
// as the owner's words, so text the bot wrote must not ride inside one.
import { ipcMain, type BrowserWindow } from 'electron';
import { BOT_EVENT, BOT_ID_RE, type BotProfile } from '../../../shared/bot';
import { dmThreadId, ROOM_LIMITS, ROOM_RPC } from '../../../shared/room';
import {
  WORK_ITEM_LIMITS, WORK_ITEM_OWNER_IPC, WORK_ITEM_STATUSES,
  type OwnerWorkItemFailure, type OwnerWorkItemsResult, type WorkItemStatus, type WorkItemView,
} from '../../../shared/botWorkItem';
import { getBotWorkItemStore, onWorkItemsChanged, ownerComment, ownerStatus, reconcileAsks, type BotWorkItemStore } from '../../factory/botWorkItems';
import { askOpenOf, itemView, liveLinkPorts, type LinkPorts } from '../../factory/botWorkItemsModule';
import { getBotDirectory } from '../../factory/botStore';
import { getBotTaskSources, indexPrFacts, prOfBranch } from '../../factory/botTasks';
import { isMainWindowSender } from '../mainWindowSender';
import { wrapHandler } from '../wrapHandler';
import { unwrapRpc } from './room.handler';

type Sender = { sender?: unknown; senderFrame?: unknown };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fail = (code: OwnerWorkItemFailure['code']): OwnerWorkItemFailure => ({ ok: false, code });
const revision = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;

export interface WorkItemOwnerPorts {
  store: () => BotWorkItemStore | null;
  profile: (botId: string) => BotProfile | null;
  links: () => LinkPorts;
  /** The operator room.post (main/index.ts invokeRendererRpc). */
  invoke?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** Each linked task's pull request, from the repository facts main holds. */
  taskPrs?: (bot: BotProfile, taskIds: readonly string[]) => Promise<Map<string, { number: number; state: 'open' | 'merged' | 'closed' }>>;
  now?: () => number;
}

export async function liveTaskPrs(bot: BotProfile, taskIds: readonly string[]): Promise<Map<string, { number: number; state: 'open' | 'merged' | 'closed' }>> {
  const out = new Map<string, { number: number; state: 'open' | 'merged' | 'closed' }>();
  const sources = getBotTaskSources();
  if (!sources || taskIds.length === 0) return out;
  try {
    const want = new Set(taskIds);
    const rows = sources.rows().filter((r) => want.has(r.id));
    const branches = await sources.branches(rows);
    const index = indexPrFacts(sources.prFacts());
    for (const r of rows) {
      // The repository the task started in, whatever the bot's is now.
      const pr = prOfBranch(index, r.dispatch?.repoKey ?? bot.repo?.repoKey, branches.get(r.id));
      if (pr) out.set(r.id, pr);
    }
  } catch { /* no pull requests shown */ }
  return out;
}

/** The bot named, in the workspace named. */
function target(raw: unknown, ports: WorkItemOwnerPorts): { bot: BotProfile; store: BotWorkItemStore } | OwnerWorkItemFailure {
  if (!object(raw) || typeof raw.botId !== 'string' || !BOT_ID_RE.test(raw.botId)
    || typeof raw.workspaceId !== 'string' || !raw.workspaceId.trim() || raw.workspaceId.length > 200) return fail('invalid_request');
  const store = ports.store();
  if (!store) return fail('unavailable');
  const bot = ports.profile(raw.botId);
  if (!bot || bot.workspaceId !== raw.workspaceId) return fail('not_found');
  return { bot, store };
}

export function workItemOwnerHandlers(getWindow: () => BrowserWindow | null, ports: WorkItemOwnerPorts) {
  const now = ports.now ?? Date.now;
  const views = async (bot: BotProfile, store: BotWorkItemStore): Promise<OwnerWorkItemsResult> => {
    const links = ports.links();
    await store.mutate(bot.id, 'system', (file, at) => ({ ok: reconcileAsks(file, askOpenOf(links), at) }));
    const file = store.read(bot.id);
    if (!file) return fail('unavailable');
    const at = now();
    const items: WorkItemView[] = file.items.map((i) => itemView(i, bot, links, at));
    const taskIds = items.flatMap((i) => i.links.filter((l) => l.kind === 'task' && !l.gone).map((l) => l.id));
    const prs = await (ports.taskPrs ?? liveTaskPrs)(bot, taskIds);
    for (const item of items) for (const l of item.links) { const pr = l.kind === 'task' ? prs.get(l.id) : undefined; if (pr) l.pr = pr; }
    return { ok: true, items };
  };
  return {
    list: async (e: Sender, raw: unknown): Promise<OwnerWorkItemsResult> => {
      if (!isMainWindowSender(e, getWindow())) return fail('operator_only');
      const t = target(raw, ports);
      return 'ok' in t ? t : views(t.bot, t.store);
    },
    status: async (e: Sender, raw: unknown): Promise<OwnerWorkItemsResult> => {
      if (!isMainWindowSender(e, getWindow())) return fail('operator_only');
      const t = target(raw, ports);
      if ('ok' in t) return t;
      const r = raw as Record<string, unknown>;
      const status = r.status;
      if (typeof status !== 'string' || !(WORK_ITEM_STATUSES as readonly string[]).includes(status)) return fail('invalid_request');
      if (!Array.isArray(r.items) || r.items.length === 0 || r.items.length > WORK_ITEM_LIMITS.bulk
        || !r.items.every((i) => object(i) && revision(i.n) && revision(i.expectedRevision))) return fail('invalid_request');
      const items = (r.items as Array<{ n: number; expectedRevision: number }>).map((i) => ({ n: i.n, expectedRevision: i.expectedRevision }));
      if (new Set(items.map((i) => i.n)).size !== items.length) return fail('invalid_request');
      const result = await t.store.mutate(t.bot.id, 'owner', (file, at) => ownerStatus(file, items, status as WorkItemStatus, at));
      if (!result.ok) return fail(result.code === 'not_found' || result.code === 'revision_conflict' || result.code === 'invalid_request' || result.code === 'full' ? result.code : 'unavailable');
      return views(t.bot, t.store);
    },
    comment: async (e: Sender, raw: unknown): Promise<OwnerWorkItemsResult> => {
      if (!isMainWindowSender(e, getWindow())) return fail('operator_only');
      const t = target(raw, ports);
      if ('ok' in t) return t;
      const r = raw as Record<string, unknown>;
      const text = typeof r.text === 'string' ? r.text.trim() : '';
      if (!revision(r.n) || !revision(r.expectedRevision) || !text || text.length > WORK_ITEM_LIMITS.commentChars
        || typeof r.clientPostId !== 'string' || !r.clientPostId || r.clientPostId.length > ROOM_LIMITS.CLIENT_ID_MAX) return fail('invalid_request');
      if (!ports.invoke) return fail('unavailable');
      const n = r.n as number;
      const result = await t.store.mutate(t.bot.id, 'owner', (file, at) => ownerComment(file, n, r.expectedRevision as number, r.clientPostId as string, at));
      if (!result.ok) return fail(result.code === 'not_found' || result.code === 'revision_conflict' ? result.code : 'unavailable');
      // Only the number and the owner's words: never the item's own text.
      const title = `About work item #${n}`;
      const posted = unwrapRpc(await ports.invoke(ROOM_RPC.post, {
        workspaceId: t.bot.workspaceId, threadId: dmThreadId(t.bot.id), kind: 'human',
        title, body: `${title}\n\n${text}`, mentions: [t.bot.id], clientPostId: r.clientPostId,
      }));
      if (!object(posted) || posted.ok !== true) return fail('post_failed');
      return views(t.bot, t.store);
    },
  };
}

export function registerWorkItemHandlers(getWindow: () => BrowserWindow | null, invoke?: WorkItemOwnerPorts['invoke']): () => void {
  const handlers = workItemOwnerHandlers(getWindow, {
    store: getBotWorkItemStore, profile: (id) => getBotDirectory()?.get(id) ?? null, links: liveLinkPorts, ...(invoke ? { invoke } : {}),
  });
  ipcMain.handle(WORK_ITEM_OWNER_IPC.list, wrapHandler(WORK_ITEM_OWNER_IPC.list, handlers.list));
  ipcMain.handle(WORK_ITEM_OWNER_IPC.status, wrapHandler(WORK_ITEM_OWNER_IPC.status, handlers.status));
  ipcMain.handle(WORK_ITEM_OWNER_IPC.comment, wrapHandler(WORK_ITEM_OWNER_IPC.comment, handlers.comment));
  const offChanged = onWorkItemsChanged(() => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, { type: 'bots-changed' });
  });
  return () => {
    offChanged();
    for (const c of Object.values(WORK_ITEM_OWNER_IPC)) ipcMain.removeHandler(c);
  };
}
