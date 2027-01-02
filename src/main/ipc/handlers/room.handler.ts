// Agent factory rooms — the renderer's side (the room dock and the HQ room).
//
// The room RPC handlers (pipe/handlers/room.rpc.ts) are the gate; this file
// reaches them through the renderer's operator bridge into the RpcRouter
// (the same `invokeRendererRpc` rpc:invoke uses), so it adds no authority of
// its own. Only the main window's own webContents is served: any other
// sender is refused before anything is dispatched.
//
// Pushes: the rooms module already sends ROOM_EVENT (shared/room.ts) to the
// main window for every card it writes or changes; nothing here re-sends.
//
// ROOM_STATUS tells the renderer whether rooms run and whether the factory is
// on (the dock gate). The factory's settings belong to the bot runtime
// (factory/settings.json): `liveFactoryState` reads the runtime's live
// settings, and the file (leniently: missing or malformed = off) only until
// the runtime has started.
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow, OpenDialogOptions, SaveDialogOptions } from 'electron';
import { isMainWindowSender } from '../mainWindowSender';
import { dialog, ipcMain } from 'electron';
import { IPC } from '../../../shared/constants';
import { linkedCardId, messageLink, withoutMessageLinks } from '../../../shared/messageLink';
import type { BotProfile, BotRole, RemovedBot } from '../../../shared/bot';
import { getBotStore } from '../../factory/botStore';
import type { RoomCard } from '../../../shared/room';
import { wrapHandler } from '../wrapHandler';
import { getWmuxDir } from '../../../daemon/config';
import { GENERAL_THREAD, ROOM_LIMITS, ROOM_RPC, type ThreadId } from '../../../shared/room';
import { getRoomWriter, isRoomWorkspaceId, oneLine, searchTerms, type RoomWriter } from '../../factory/roomWriter';
import { getGroupStore } from '../../factory/groupStore';
import { loadWorkspaceDecisions, type WorkspaceDecision } from '../../deck/deckDecisionStore';
import { getFactorySettingsStore } from '../../factory/factorySettings';
import { getRoomAttachmentStore, type RoomAttachmentStore } from '../../factory/roomAttachments';
import { ROOM_ATTACHMENT_ID_RE, ROOM_ATTACHMENT_LIMITS, type RoomAttachment } from '../../../shared/roomAttachments';
import { resolveAccessiblePath } from './fs.handler';
import { getRoomFileStore, isRoomFileText, isWin32UnsafeName, namesWin32Stream, type RoomFileStore } from '../../factory/roomFiles';
import { ROOM_FILE_ID_RE, type RoomFile, type RoomFileReadResult, type RoomFileSaveResult } from '../../../shared/roomFiles';

/** What the dock needs to know about the factory. */
export interface RoomFactoryState {
  /** The factory is switched on (Settings › Factory). */
  enabled: boolean;
  /** Always null: no workspace is special any more (owner decision,
   *  2026-10-14). Kept so an older renderer reading it sees "no HQ". */
  hqWorkspaceId: string | null;
}

/** ROOM_STATUS answer. */
export interface RoomStatus extends RoomFactoryState {
  /** The rooms module has started (cards can be read and posted). */
  running: boolean;
}

/** Dispatch one RPC as the renderer operator (main/index.ts invokeRendererRpc). */
export type RendererRpcInvoke = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export interface RoomIpcPorts {
  /** Absent: every room call answers `not_wired`. */
  invoke?: RendererRpcInvoke;
  factoryState?: () => RoomFactoryState;
  writer?: () => RoomWriter | null;
  wmuxDir?: () => string;
  /** The decision a question card is backed by. */
  decisions?: (workspaceId: string) => WorkspaceDecision[];
  /** Every bot profile (the bot store), for naming card authors. */
  bots?: () => readonly Pick<BotProfile, 'id' | 'role' | 'name'>[];
  /** The removed bots' tombstones (botStore.ts listRemoved). */
  removedBots?: () => readonly RemovedBot[];
  /** The room's photo store (roomAttachments.ts). */
  attachments?: () => RoomAttachmentStore | null;
  /** Turn a picked path into a readable real path, or null (fs.handler). */
  resolvePath?: (file: string) => Promise<string | null>;
  /** The composer's photo picker. */
  pickFiles?: () => Promise<string[] | null>;
  /** The room's file store (roomFiles.ts): files bots attached to cards. */
  files?: () => RoomFileStore | null;
  /** Where to save a copy of a bot's file (a save dialog); null when cancelled. */
  pickSavePath?: (defaultName: string) => Promise<string | null>;
  /** The rooms the Bots list's search reads (default: the bot and group stores'). */
  searchScope?: () => ConversationSearchScope;
}

/** A bot as a card author. A removed one (`removed`) keeps its name, its
 *  picture, its colour slot and its workspace (where its 1:1 lives), from
 *  its tombstone; `cleared`: the owner took its 1:1 out of the Archive. */
export interface RoomActor { role: BotRole; name: string; removed?: true; cleared?: true; avatar?: string; hue?: number; workspaceId?: string }

/** A refused room call (the handlers' typed refusal). */
export interface RoomRefusal { ok: false; code: string; message: string }

/** ROOM_POST answer: the card, and for a new human card the bot it was
 *  addressed to (null: no enabled bot to wake) and the wake it queued. */
export type RoomPostResponse =
  | {
      ok: true; card: RoomCard; duplicate?: true; addressee?: { botId: string; role: BotRole } | null; wakeId?: string;
      /** Every bot the message is for, and its wake (humanMessage.ts). */
      addressees?: Array<{ botId: string; role: BotRole; wakeId?: string }>;
    }
  | RoomRefusal;

const OFF: RoomFactoryState = { enabled: false, hqWorkspaceId: null };

/** `enabled` from `<wmuxDir>/factory/settings.json` (version 1); anything
 *  unreadable reads as off. The file's hqWorkspaceId is not used. */
export function readFactoryStateFile(wmuxDir: string): RoomFactoryState {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(wmuxDir, 'factory', 'settings.json'), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return OFF;
    const r = raw as Record<string, unknown>;
    if (r.version !== 1) return OFF;
    return { enabled: r.enabled === true, hqWorkspaceId: null };
  } catch {
    return OFF;
  }
}

/** The dock gate from the bot runtime's live settings; the file until the
 *  runtime has started. */
export function liveFactoryState(wmuxDir: () => string = getWmuxDir): RoomFactoryState {
  const store = getFactorySettingsStore();
  if (!store) return readFactoryStateFile(wmuxDir());
  const s = store.get();
  return { enabled: s.enabled, hqWorkspaceId: null };
}

function obj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export { isMainWindowSender };

const NOT_OPERATOR = { ok: false, code: 'operator_only', message: 'only the main window may act on rooms' } as const;

/** The handler's answer out of the router's envelope. */
export function unwrapRpc(resp: unknown): unknown {
  const r = obj(resp);
  if (r.ok === true && 'result' in r) return r.result;
  return { ok: false, code: 'rpc_error', message: typeof r.error === 'string' ? r.error : 'the room call failed' };
}

export function registerRoomIpcHandlers(getWindow: () => BrowserWindow | null, ports: RoomIpcPorts = {}): () => void {
  const writer = ports.writer ?? getRoomWriter;
  const wmuxDir = ports.wmuxDir ?? getWmuxDir;
  const factoryState = ports.factoryState ?? (() => readFactoryStateFile(wmuxDir()));
  const decisions = ports.decisions ?? ((ws: string) => loadWorkspaceDecisions(ws, wmuxDir()));
  const call = async (method: string, raw: unknown): Promise<unknown> => {
    if (!ports.invoke) return { ok: false, code: 'not_wired', message: 'the room bridge is not wired' };
    return unwrapRpc(await ports.invoke(method, obj(raw)));
  };
  const bots = ports.bots ?? (() => getBotStore()?.list() ?? []);
  const removedBots = ports.removedBots ?? (() => getBotStore()?.listRemoved() ?? []);
  const channels = [IPC.ROOM_STATUS, IPC.ROOM_READ, IPC.ROOM_THREADS, IPC.ROOM_SEARCH_CONVERSATIONS, IPC.ROOM_MESSAGE, IPC.ROOM_POST, IPC.ROOM_RESOLVE, IPC.ROOM_DECISION, IPC.ROOM_ACTORS, IPC.ROOM_ATTACHMENT, IPC.ROOM_PICK_ATTACHMENTS, IPC.ROOM_FILE_READ, IPC.ROOM_FILE_SAVE];
  for (const c of channels) ipcMain.removeHandler(c);

  // Every channel acts with the operator's authority, so every one checks
  // the sender first.
  const operatorOnly = <R>(fn: (raw: unknown) => R | Promise<R>) =>
    (e: Electron.IpcMainInvokeEvent, raw: unknown): R | Promise<R> | typeof NOT_OPERATOR =>
      isMainWindowSender(e, getWindow()) ? fn(raw) : NOT_OPERATOR;

  ipcMain.handle(IPC.ROOM_STATUS, wrapHandler(IPC.ROOM_STATUS, operatorOnly((): RoomStatus => ({
    running: writer() !== null,
    ...factoryState(),
  }))));
  ipcMain.handle(IPC.ROOM_READ, wrapHandler(IPC.ROOM_READ, operatorOnly((raw) => call(ROOM_RPC.read, raw))));
  ipcMain.handle(IPC.ROOM_THREADS, wrapHandler(IPC.ROOM_THREADS, operatorOnly((raw) => call(ROOM_RPC.threads, raw))));
  const searchScope = ports.searchScope ?? storeSearchScope;
  ipcMain.handle(IPC.ROOM_SEARCH_CONVERSATIONS, wrapHandler(IPC.ROOM_SEARCH_CONVERSATIONS, operatorOnly((raw) => searchConversations(raw, writer(), searchScope()))));
  // By IPC alone: no pipe method, so no bot, guest or phone reaches it.
  ipcMain.handle(IPC.ROOM_MESSAGE, wrapHandler(IPC.ROOM_MESSAGE, operatorOnly((raw) => linkedMessage(raw, writer(), searchScope()))));
  // The owner posts human cards only; the kind is fixed here.
  // Photos: the paths the owner picked are copied into the room's store
  // here, and only the stored records go on to room.post (postWithPhotos).
  const photos = ports.attachments ?? getRoomAttachmentStore;
  const resolvePath = ports.resolvePath ?? resolveAccessiblePath;
  const posting = new Map<string, Promise<unknown>>();
  ipcMain.handle(IPC.ROOM_POST, wrapHandler(IPC.ROOM_POST, operatorOnly((raw) => postWithPhotos(raw, {
    post: (params) => call(ROOM_RPC.post, { ...params, kind: 'human' }),
    writer, store: photos, resolvePath, posting,
  }))));
  ipcMain.handle(IPC.ROOM_ATTACHMENT, wrapHandler(IPC.ROOM_ATTACHMENT, operatorOnly((raw) => roomPhoto(raw, writer(), photos()))));
  // A bot's file on its card: read for the side panel, or saved elsewhere.
  const files = ports.files ?? getRoomFileStore;
  ipcMain.handle(IPC.ROOM_FILE_READ, wrapHandler(IPC.ROOM_FILE_READ, operatorOnly((raw) => roomFileRead(raw, writer(), files()))));
  ipcMain.handle(IPC.ROOM_FILE_SAVE, wrapHandler(IPC.ROOM_FILE_SAVE, operatorOnly((raw) => roomFileSave(raw, writer(), files(), ports.pickSavePath ?? ((name) => pickSavePath(getWindow, name))))));
  ipcMain.handle(IPC.ROOM_PICK_ATTACHMENTS, wrapHandler(IPC.ROOM_PICK_ATTACHMENTS, operatorOnly(async () => (await (ports.pickFiles ?? (() => pickPhotos(getWindow)))()) ?? [])));
  ipcMain.handle(IPC.ROOM_RESOLVE, wrapHandler(IPC.ROOM_RESOLVE, operatorOnly((raw) => call(ROOM_RPC.resolve, raw))));
  // The decision behind a question card (its options), for answering it.
  ipcMain.handle(IPC.ROOM_DECISION, wrapHandler(IPC.ROOM_DECISION, operatorOnly((raw): { decision: WorkspaceDecision | null } => {
    const p = obj(raw);
    if (!isRoomWorkspaceId(p.workspaceId) || typeof p.cardId !== 'string') return { decision: null };
    const card = writer()?.get(p.workspaceId, p.cardId) ?? null;
    const id = card?.kind === 'question' ? card.refs?.decisionId : undefined;
    if (!id) return { decision: null };
    return { decision: decisions(p.workspaceId).find((d) => d.id === id) ?? null };
  })));

  // Who the bot authors of cards are (role and name only), so a card can
  // name its author before the bot runtime's own bridge lists the bots.
  ipcMain.handle(IPC.ROOM_ACTORS, wrapHandler(IPC.ROOM_ACTORS, operatorOnly((): { actors: Record<string, RoomActor> } => {
    const actors: Record<string, RoomActor> = {};
    for (const r of removedBots()) {
      actors[r.id] = { role: r.role, name: r.name, removed: true, workspaceId: r.workspaceId, ...(r.clearedAt !== undefined ? { cleared: true } : {}), ...(r.avatar ? { avatar: r.avatar } : {}), ...(r.hue !== undefined ? { hue: r.hue } : {}) };
    }
    for (const b of bots()) actors[b.id] = { role: b.role, name: b.name };
    return { actors };
  })));

  return () => {
    for (const c of channels) ipcMain.removeHandler(c);
  };
}

// ── Conversation search ────────────────────────────────────────────────────

/** A matching conversation's row snippet, at most this many characters. */
export const CONVERSATION_SNIPPET_MAX = 160;
/** Pages of room.search hits read per room (newest first). */
const SEARCH_PAGES = 4;

/** Which rooms the owner's conversation search reads, and how a room's
 *  General maps to a conversation. */
export interface ConversationSearchScope {
  /** Every room a bot or group chat lives in. */
  workspaceIds: readonly string[];
  /** The live group chat living in the room's General, or null. */
  generalGroup: (workspaceId: string) => string | null;
  /** The room's only bot (live or deleted), whose 1:1 holds its General. */
  soleBot: (workspaceId: string) => string | null;
}

/** One matching conversation: a bot's 1:1 or a group chat, with a one-line
 *  excerpt of its newest matching message, and which one that is. */
export interface ConversationMatch { kind: 'bot' | 'group'; id: string; snippet: string; workspaceId: string; cardId: string }

export type ConversationSearchResult = { ok: true; matches: ConversationMatch[] } | RoomRefusal;

function storeSearchScope(): ConversationSearchScope {
  const bots = getBotStore();
  const groups = getGroupStore();
  const botsOf = new Map<string, Set<string>>();
  for (const b of [...(bots?.list() ?? []), ...(bots?.listRemoved() ?? [])]) {
    const set = botsOf.get(b.workspaceId) ?? new Set<string>();
    set.add(b.id);
    botsOf.set(b.workspaceId, set);
  }
  const groupList = groups?.list() ?? [];
  return {
    workspaceIds: [...new Set([...botsOf.keys(), ...groupList.map((g) => g.workspaceId)])],
    generalGroup: (ws) => groups?.byThread(ws, GENERAL_THREAD)?.id ?? null,
    soleBot: (ws) => {
      const set = botsOf.get(ws);
      return set && set.size === 1 ? [...set][0] : null;
    },
  };
}

type ConversationRef = Pick<ConversationMatch, 'kind' | 'id'>;

/** Which conversation a thread of a room belongs to; null: none. Each thread is
 *  looked up once. */
function chatsOf(ws: string, writer: RoomWriter, scope: ConversationSearchScope): (threadId: ThreadId) => ConversationRef | null {
  const owners = new Map<ThreadId, ConversationRef | null>();
  const ownerOf = (threadId: ThreadId) => {
    if (owners.has(threadId)) return owners.get(threadId) ?? null;
    const s = writer.summary(ws, threadId);
    let owner: ConversationRef | null = null;
    if (s.dmBotId) owner = { kind: 'bot', id: s.dmBotId };
    else if (s.groupId) owner = { kind: 'group', id: s.groupId };
    else {
      const group = scope.generalGroup(ws);
      const bot = group ? null : scope.soleBot(ws);
      owner = group ? { kind: 'group', id: group } : bot ? { kind: 'bot', id: bot } : null;
    }
    owners.set(threadId, owner);
    return owner;
  };
  return ownerOf;
}

/** ROOM_SEARCH_CONVERSATIONS: the conversations whose messages hold every
 *  word of `query`, newest match first, one per conversation. Owner's view
 *  (guests and owner-only cards included); an empty query matches nothing. */
export function searchConversations(raw: unknown, writer: RoomWriter | null, scope: ConversationSearchScope): ConversationSearchResult {
  const query = obj(raw).query;
  if (typeof query !== 'string' || query.length > ROOM_LIMITS.SEARCH_QUERY_MAX) {
    return { ok: false, code: 'invalid', message: `query must be text of at most ${ROOM_LIMITS.SEARCH_QUERY_MAX} characters` };
  }
  const terms = searchTerms(query.trim());
  if (terms.length === 0) return { ok: true, matches: [] };
  if (terms.length > ROOM_LIMITS.SEARCH_TERMS_MAX) {
    return { ok: false, code: 'invalid', message: `query has more than ${ROOM_LIMITS.SEARCH_TERMS_MAX} distinct words` };
  }
  if (!writer) return { ok: true, matches: [] };
  const found = new Map<string, ConversationMatch & { at: number }>();
  for (const ws of scope.workspaceIds) {
    if (!isRoomWorkspaceId(ws)) continue;
    const ownerOf = chatsOf(ws, writer, scope);
    let before: number | undefined;
    for (let page = 0; page < SEARCH_PAGES; page += 1) {
      const r = writer.search(ws, terms, { limit: ROOM_LIMITS.SEARCH_MAX, guests: true, owner: true, ...(before !== undefined ? { before } : {}) });
      for (const hit of r.hits) {
        const owner = ownerOf(hit.threadId);
        if (!owner) continue;
        const key = `${owner.kind}:${owner.id}`;
        const prev = found.get(key);
        if (prev && prev.at >= hit.at) continue;
        found.set(key, { ...owner, snippet: oneLine(withoutMessageLinks(hit.snippet), CONVERSATION_SNIPPET_MAX), workspaceId: ws, cardId: hit.cardId, at: hit.at });
      }
      if (!r.hasMore) break;
      before = r.nextBefore;
    }
  }
  const matches = [...found.values()].sort((a, b) => b.at - a.at).map(({ at: _at, ...match }) => match);
  return { ok: true, matches };
}

// ── One message ─────────────────────────────────────────────────────────────

/** Messages shown before and after the one a link leads to. */
const LINKED_MESSAGE_AROUND = 5;

/** ROOM_MESSAGE answer: the message a link names (shared/messageLink.ts) among
 *  those around it in its thread, and the conversation it belongs to (null:
 *  none). `gone`: no longer kept. */
export type LinkedMessageResult =
  | { ok: true; conversation: ConversationRef | null; threadId: ThreadId; cardId: string; cards: RoomCard[]; earlier: boolean; later: boolean }
  | RoomRefusal;

export function linkedMessage(raw: unknown, writer: RoomWriter | null, scope: ConversationSearchScope): LinkedMessageResult {
  const { workspaceId, cardId } = obj(raw);
  if (!isRoomWorkspaceId(workspaceId) || typeof cardId !== 'string' || linkedCardId(messageLink(cardId)) === null) return { ok: false, code: 'invalid', message: 'a message is named by its workspace and its id' };
  if (!writer) return { ok: false, code: 'not_started', message: 'the rooms have not started yet' };
  const found = writer.around(workspaceId, cardId, LINKED_MESSAGE_AROUND);
  if (found === 'unreadable') return { ok: false, code: 'unreadable', message: 'the saved chat could not be read' };
  const card = found?.cards.find((c) => c.id === cardId);
  if (!found || !card) return { ok: false, code: 'gone', message: 'this message is no longer kept' };
  // With several bots and no group chat in the room, what was said in it stands
  // in the 1:1 of the bot that said it, or that it was for (botsModel.ts).
  const botId = scope.generalGroup(workspaceId) ? undefined : card.actor.kind === 'bot' ? card.actor.botId : card.refs?.botId;
  const conversation = chatsOf(workspaceId, writer, scope)(card.threadId) ?? (botId ? { kind: 'bot' as const, id: botId } : null);
  return { ok: true, conversation, threadId: card.threadId, cardId, ...found };
}

// ── Photos ─────────────────────────────────────────────────────────────────

/** A photo the room did not take: the reason, for the composer's line. */
export interface RoomPhotoRefusal { ok: false; code: 'attachment'; reason: 'missing' | 'type' | 'size' | 'changed' | 'full' | 'count' | 'unavailable'; message: string; index?: number }

export interface PostWithPhotosDeps {
  post: (params: Record<string, unknown>) => Promise<unknown>;
  writer: () => RoomWriter | null;
  store: () => RoomAttachmentStore | null;
  resolvePath: (file: string) => Promise<string | null>;
  /** In-flight posts by room and clientPostId: one at a time per key. */
  posting: Map<string, Promise<unknown>>;
}

const PHOTO_MESSAGES: Record<RoomPhotoRefusal['reason'], string> = {
  missing: 'A photo could not be read.',
  type: 'Only PNG and JPEG photos can be sent.',
  size: 'A photo is too large.',
  changed: 'A photo changed while it was being sent.',
  full: "This room's photo storage is full.",
  count: `At most ${ROOM_ATTACHMENT_LIMITS.PER_MESSAGE} photos can be sent with one message.`,
  unavailable: 'Photos cannot be sent until the bots have started.',
};

function photoRefusal(reason: RoomPhotoRefusal['reason'], index?: number): RoomPhotoRefusal {
  return { ok: false, code: 'attachment', reason, message: PHOTO_MESSAGES[reason], ...(index !== undefined ? { index } : {}) };
}

/**
 * ROOM_POST with `attachmentPaths` (absolute paths the owner picked, pasted
 * or dropped). One post per (room, clientPostId) at a time; inside it: a card
 * that already has the id keeps its photos and nothing is copied; else each
 * path is copied into the room's store, then room.post runs with the stored
 * records. Copies are removed only when no card took them. A renderer's own
 * `attachments` field is never forwarded.
 */
export async function postWithPhotos(raw: unknown, deps: PostWithPhotosDeps): Promise<unknown> {
  const { attachmentPaths, attachments: _ignored, ...params } = obj(raw);
  void _ignored;
  if (attachmentPaths === undefined) return deps.post(params);
  if (!Array.isArray(attachmentPaths) || attachmentPaths.length === 0 || attachmentPaths.some((p) => typeof p !== 'string')) return photoRefusal('missing');
  if (attachmentPaths.length > ROOM_ATTACHMENT_LIMITS.PER_MESSAGE) return photoRefusal('count');
  const workspaceId = params.workspaceId;
  if (!isRoomWorkspaceId(workspaceId)) return deps.post(params);
  const clientPostId = typeof params.clientPostId === 'string' ? params.clientPostId : null;
  const key = clientPostId ? `${workspaceId}\u0000${clientPostId}` : null;
  const run = async (): Promise<unknown> => {
    const store = deps.store();
    if (!store) return photoRefusal('unavailable');
    const prior = clientPostId ? deps.writer()?.find(workspaceId, (c) => c.clientPostId === clientPostId) ?? null : null;
    let records: RoomAttachment[] = prior?.attachments ?? [];
    const imported: string[] = [];
    if (!prior) {
      // Only a new post reads the files: a retry whose card is up needs none
      // (the owner may have moved them since).
      const resolved: string[] = [];
      for (const [index, file] of (attachmentPaths as string[]).entries()) {
        const real = await deps.resolvePath(file).catch(() => null);
        if (!real) return photoRefusal('missing', index);
        resolved.push(real);
      }
      for (const [index, file] of resolved.entries()) {
        const r = store.importFile(workspaceId, file);
        if (!r.ok) {
          store.remove(workspaceId, imported);
          return photoRefusal(r.reason, index);
        }
        imported.push(r.attachment.id);
        records = [...records, r.attachment];
      }
    }
    // A throw leaves the copies: whether a card was written is unknown, and
    // a retry with the same id finds it (the age sweep takes any leftover).
    const answer = await deps.post({ ...params, ...(records.length > 0 ? { attachments: records } : {}) });
    const card = obj(answer).card as RoomCard | undefined;
    const kept = new Set((card?.attachments ?? []).map((a) => a.id));
    const orphans = imported.filter((id) => !kept.has(id));
    if (orphans.length > 0) store.remove(workspaceId, orphans);
    return answer;
  };
  if (!key) return run();
  // Serialised per key: a double send waits for the first, then finds its card.
  const before = deps.posting.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(run);
  deps.posting.set(key, mine);
  try {
    return await mine;
  } finally {
    if (deps.posting.get(key) === mine) deps.posting.delete(key);
  }
}

/** ROOM_ATTACHMENT: a photo of a kept owner card of that room, as a data URL. */
export function roomPhoto(raw: unknown, writer: RoomWriter | null, store: RoomAttachmentStore | null): { ok: true; dataUrl: string; width?: number; height?: number } | { ok: false } {
  const p = obj(raw);
  const { workspaceId, attachmentId } = p;
  if (!isRoomWorkspaceId(workspaceId) || typeof attachmentId !== 'string' || !ROOM_ATTACHMENT_ID_RE.test(attachmentId) || !writer || !store) return { ok: false };
  const card = writer.find(workspaceId, (c) => c.kind === 'human' && !!c.attachments?.some((a) => a.id === attachmentId));
  const meta = card?.attachments?.find((a) => a.id === attachmentId);
  if (!meta) return { ok: false };
  const data = store.read(workspaceId, attachmentId);
  if (!data) return { ok: false };
  return {
    ok: true, dataUrl: `data:${meta.mediaType};base64,${data.toString('base64')}`,
    ...(meta.width ? { width: meta.width } : {}), ...(meta.height ? { height: meta.height } : {}),
  };
}

/** The composer's picker: PNG and JPEG, several at once. An isolated
 *  instance (WMUX_DATA_SUFFIX) started with WMUX_TEST_ROOM_ATTACH_FILE takes
 *  that file instead of asking, so a live check can drive it. */
async function pickPhotos(getWindow: () => BrowserWindow | null): Promise<string[] | null> {
  const testFile = process.env.WMUX_DATA_SUFFIX ? process.env.WMUX_TEST_ROOM_ATTACH_FILE : undefined;
  if (testFile) return [testFile];
  const opts: OpenDialogOptions = {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }],
  };
  const win = getWindow();
  const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? null : r.filePaths.slice(0, ROOM_ATTACHMENT_LIMITS.PER_MESSAGE);
}

// ── Bot files ──────────────────────────────────────────────────────────────

/** A file of a kept bot card of that room, and where its copy is. */
function cardFile(raw: unknown, writer: RoomWriter | null, store: RoomFileStore | null): { workspaceId: string; meta: RoomFile } | null {
  const { workspaceId, fileId } = obj(raw);
  if (!isRoomWorkspaceId(workspaceId) || typeof fileId !== 'string' || !ROOM_FILE_ID_RE.test(fileId) || !writer || !store) return null;
  // The owner's view: a guest-sourced bot card's files open too.
  const card = writer.find(workspaceId, (c) => c.actor.kind === 'bot' && !!c.files?.some((f) => f.id === fileId), { guests: true });
  const meta = card?.files?.find((f) => f.id === fileId);
  return meta ? { workspaceId, meta } : null;
}

/** ROOM_FILE_READ: a text file as UTF-8 text, anything else as a data URL. */
export function roomFileRead(raw: unknown, writer: RoomWriter | null, store: RoomFileStore | null): RoomFileReadResult {
  const found = cardFile(raw, writer, store);
  if (!found || !store) return { ok: false, error: 'no such file in this room' };
  const data = store.read(found.workspaceId, found.meta.id);
  if (!data) return { ok: false, error: 'the file is no longer stored' };
  return isRoomFileText(found.meta.mediaType)
    ? { ok: true, file: found.meta, text: data.toString('utf8') }
    : { ok: true, file: found.meta, dataUrl: `data:${found.meta.mediaType};base64,${data.toString('base64')}` };
}

/** ROOM_FILE_SAVE: copy the stored file where the owner picks. On Windows a
 *  target that names a data stream or a device is refused, so a copy only
 *  ever lands in a file of its own. */
export async function roomFileSave(
  raw: unknown,
  writer: RoomWriter | null,
  store: RoomFileStore | null,
  pick: (defaultName: string) => Promise<string | null>,
  platform: NodeJS.Platform = process.platform,
): Promise<RoomFileSaveResult> {
  const found = cardFile(raw, writer, store);
  if (!found || !store) return { ok: false, error: 'no such file in this room' };
  const target = await pick(found.meta.name);
  if (!target) return { ok: false, canceled: true };
  if (platform === 'win32' && (namesWin32Stream(target) || isWin32UnsafeName(path.win32.basename(target)))) {
    return { ok: false, error: 'the file could not be saved: Windows cannot use that file name' };
  }
  const data = store.read(found.workspaceId, found.meta.id);
  if (!data) return { ok: false, error: 'the file is no longer stored' };
  try {
    await fs.promises.writeFile(target, data);
  } catch (err) {
    return { ok: false, error: `the file could not be saved: ${(err as NodeJS.ErrnoException)?.code ?? String(err)}` };
  }
  return { ok: true, savedTo: target };
}

/** The save dialog, named after the file. An isolated instance
 *  (WMUX_DATA_SUFFIX) started with WMUX_TEST_ROOM_FILE_SAVE_DIR saves into
 *  that folder instead of asking, so a live check can drive it. */
async function pickSavePath(getWindow: () => BrowserWindow | null, defaultName: string): Promise<string | null> {
  const testDir = process.env.WMUX_DATA_SUFFIX ? process.env.WMUX_TEST_ROOM_FILE_SAVE_DIR : undefined;
  if (testDir) return path.join(testDir, defaultName);
  const opts: SaveDialogOptions = { defaultPath: defaultName };
  const win = getWindow();
  const r = win && !win.isDestroyed() ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  return r.canceled || !r.filePath ? null : r.filePath;
}
